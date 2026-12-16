import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withProxyEnv } from "./support/proxy-env.js";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import { getGlobalDispatcher, ProxyAgent, type Dispatcher } from "undici";
import {
  createAmbientNodeProxyAgent,
  hasAmbientNodeProxyConfigured,
  installGlobalProxy,
  installProxyline,
  isProxylineDispatcher,
  openProxyConnectTunnel,
  ProxylineError,
  redactProxyUrl,
  resolveProxyTlsCa,
  type ProxylineEvent,
} from "../src/index.js";
import { ConnectResponseReader } from "../src/connect-response.js";
import { formatConnectAuthority, isSuccessfulConnectStatus } from "../src/connect.js";
import { decodeProxyUserinfoComponent } from "../src/shared.js";
import { bindNodeHttpMethod, CALLER_AGENT_TLS_OPTION_KEYS } from "../src/node-http.js";

const dispatchOptions = {
  method: "GET",
  origin: "http://api.example.com",
  path: "/",
} satisfies Dispatcher.DispatchOptions;

function closedDispatchHandler(onError?: (error: Error) => void): Dispatcher.DispatchHandler {
  return {
    onRequestStart() {},
    onResponseData() {},
    onResponseEnd() {},
    ...(onError !== undefined ? { onResponseError: (_controller, error) => onError(error) } : {}),
    onResponseStart() {},
  };
}

function undiciAgentOptions(dispatcher: Dispatcher): Record<string, unknown> {
  const optionsSymbol = Object.getOwnPropertySymbols(dispatcher)
    .find((symbol) => symbol.description === "options");
  assert.ok(optionsSymbol);
  return (dispatcher as unknown as Record<symbol, unknown>)[optionsSymbol] as Record<string, unknown>;
}

test("managed mode requires an explicit proxy URL", () => {
  assert.throws(
    () => installProxyline({ mode: "managed" }),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "MANAGED_PROXY_URL_REQUIRED",
  );
});

test("managed mode explains proxied decisions without leaking credentials", () => {
  const events: ProxylineEvent[] = [];
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://user:secret@proxy.example:8443",
    onEvent: (event) => events.push(event),
  });

  try {
    const decision = proxy.explain("https://api.example.com/v1", { surface: "undici" });

    assert.equal(decision.kind, "proxied");
    assert.equal(decision.reason, "managed-proxy-active");
    assert.equal(decision.proxyUrl, "https://proxy.example:8443/");
    assert.deepEqual(events[0], {
      type: "runtime.installed",
      mode: "managed",
      active: true,
      proxyUrl: "https://proxy.example:8443/",
    });
  } finally {
    proxy.stop();
  }
});

test("managed mode explains unsupported URL schemes as direct", () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });

  try {
    const decision = proxy.explain("ftp://api.example.com/resource", { surface: "unknown" });

    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "managed-proxy-unsupported-url-scheme");
    assert.equal(decision.proxyUrl, undefined);
  } finally {
    proxy.stop();
  }
});

test("managed mode explains bypass policy matches as direct", () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
    bypassPolicy: ({ url }) => new URL(url).hostname === "gateway.localhost",
  });

  try {
    const decision = proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" });

    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "managed-proxy-bypass-policy");
    assert.equal(decision.proxyUrl, undefined);
  } finally {
    proxy.stop();
  }
});

test("managed mode supports dynamic scoped bypass registrations", () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });

  try {
    assert.equal(proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }).kind, "proxied");

    const result = proxy.withBypass(
      { url: "ws://gateway.localhost:18789/" },
      () => proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }),
    );

    assert.equal(result.kind, "direct");
    assert.equal(result.reason, "managed-proxy-bypass-policy");
    assert.equal(proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }).kind, "proxied");
  } finally {
    proxy.stop();
  }
});

test("managed mode keeps dynamic bypass active for async callbacks", async () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });

  try {
    const result = await proxy.withBypass(
      { url: "ws://gateway.localhost:18789/" },
      async () => {
        await Promise.resolve();
        return proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" });
      },
    );

    assert.equal(result.kind, "direct");
    assert.equal(result.reason, "managed-proxy-bypass-policy");
    assert.equal(proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }).kind, "proxied");
  } finally {
    proxy.stop();
  }
});

test("managed mode withBypass does not leak to concurrent callers", async () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    const resultPromise = proxy.withBypass(
      { url: "ws://gateway.localhost:18789/" },
      async () => {
        await pending;
        return proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" });
      },
    );

    assert.equal(proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }).kind, "proxied");
    release();
    const result = await resultPromise;
    assert.equal(result.kind, "direct");
    assert.equal(result.reason, "managed-proxy-bypass-policy");
  } finally {
    proxy.stop();
  }
});

test("managed mode withBypass preserves promise-like callback results", async () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });

  try {
    let callbackPromise: Promise<ReturnType<typeof proxy.explain>> | undefined;
    const result = proxy.withBypass(
      { url: "ws://gateway.localhost:18789/" },
      () => {
        callbackPromise = Promise.resolve()
          .then(() => proxy.explain("ws://gateway.localhost:18789/", { surface: "websocket" }));
        return callbackPromise;
      },
    );

    assert.equal(result, callbackPromise);
    assert.equal((await result).kind, "direct");
  } finally {
    proxy.stop();
  }
});

test("synchronous request construction failures release the per-request agent", () => {
  const error = new Error("request construction failed");
  const agent = new http.Agent();
  let destroyed = false;
  agent.destroy = () => { destroyed = true; };
  const method = bindNodeHttpMethod((() => { throw error; }) as typeof http.request, () => agent);
  assert.throws(() => method("http://example.test"), e => e === error);
  assert.equal(destroyed, true);
});

test("retained Node methods reject requests stopped during option preparation", () => {
  for (const transport of [http, https]) {
    for (const method of ["request", "get"] as const) {
      const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.example" });
      const captured = transport[method];
      let reads = 0;
      const options = {
        get method() {
          reads++;
          handle.stop();
          return "invalid method";
        },
      };
      try {
        assert.throws(() => captured(options), { code: "RUNTIME_STOPPED" });
        assert.equal(reads, 1);
        assert.throws(() => captured(options), { code: "RUNTIME_STOPPED" });
        assert.equal(reads, 1);
      } finally {
        handle.stop();
      }
    }
  }
});

test("retained Node methods check ownership after native header preparation", (t) => {
  // Keep this check independent of local socket and DNS configuration.
  const unexpectedConnection = () => assert.fail("retired request reached connection setup");
  t.mock.method(http.Agent.prototype, "createConnection", unexpectedConnection);
  t.mock.method(https.Agent.prototype, "createConnection", unexpectedConnection);
  for (const transport of [http, https]) {
    for (const method of ["request", "get"] as const) {
      for (const ipc of [false, true]) {
        let routes = 0;
        const handle = installProxyline({
          mode: "managed", proxyUrl: "http://proxy.example",
          bypassPolicy: () => { routes++; return true; },
        });
        const captured = transport[method];
        let reads = 0;
        try {
          assert.throws(() => captured({
            hostname: "origin.example",
            ...(ipc ? { socketPath: "unused.sock" } : {}),
            headers: { get accept() { reads++; handle.stop(); return "text/plain"; } },
          }), { code: "RUNTIME_STOPPED" });
          assert.equal(reads, 1);
          assert.equal(routes, 0);
        } finally {
          handle.stop();
        }
      }
    }
  }
});

test("retirement during child selection or forwarding keeps requests out of the native agent", (t) => {
  const nativeAgent = http.Agent.prototype as http.Agent & { addRequest: () => void };
  const handoff = t.mock.method(nativeAgent, "addRequest", () => assert.fail("retired child handoff"));
  for (const stopOnRead of [1, 2]) {
    let routed = false;
    let reads = 0;
    const handle = installProxyline({
      mode: "managed", proxyUrl: "http://proxy.example",
      bypassPolicy: () => { routed = true; return false; },
    });
    const upgrade = ["fixture"];
    Object.defineProperty(upgrade, 0, {
      get() {
        if (routed && ++reads === stopOnRead) handle.stop();
        return "fixture";
      },
    });
    try {
      assert.throws(() => http.request({ hostname: "origin.example", headers: { Upgrade: upgrade } }),
        { code: "RUNTIME_STOPPED" });
      assert.equal(reads, stopOnRead);
      assert.equal(handoff.mock.callCount(), 0);
    } finally {
      handle.stop();
    }
  }
});

test("retiring a Node request owner during agent creation releases the new agent", () => {
  const owner = { agents: new Set<http.Agent>(), closed: false };
  const agent = new http.Agent();
  let releases = 0;
  agent.destroy = () => { releases++; };
  const method = bindNodeHttpMethod(
    (() => assert.fail("request constructed after retirement")) as typeof http.request,
    () => {
      owner.closed = true;
      return agent;
    },
    owner,
  );
  assert.throws(() => method({}), { code: "RUNTIME_STOPPED" });
  assert.equal(releases, 1);
  assert.equal(owner.agents.size, 0);
});

test("node HTTPS method patch uses option host overrides for destination SNI", () => {
  let captured: Record<string, unknown> | undefined;
  const request = {
    once() {
      return request;
    },
  } as unknown as http.ClientRequest;
  const method = bindNodeHttpMethod(
    (() => request) as typeof http.request,
    (options) => {
      captured = { ...options };
      return new http.Agent();
    },
  );

  method(new URL("https://url-host.example/"), { hostname: "option-host.example" });

  assert.equal(captured?.servername, "option-host.example");
});

test("node HTTPS method patch keeps URL host SNI when URL options use host", () => {
  let captured: Record<string, unknown> | undefined;
  const request = {
    once() {
      return request;
    },
  } as unknown as http.ClientRequest;
  const method = bindNodeHttpMethod(
    (() => request) as typeof http.request,
    (options) => {
      captured = { ...options };
      return new http.Agent();
    },
  );

  method(new URL("https://url-host.example/"), { host: "[::1]:443" });

  assert.equal(captured?.servername, "url-host.example");
});

test("node HTTPS method patch avoids destination SNI for bracketed IP host requests", () => {
  let captured: Record<string, unknown> | undefined;
  const request = {
    once() {
      return request;
    },
  } as unknown as http.ClientRequest;
  const method = bindNodeHttpMethod(
    (() => request) as typeof http.request,
    (options) => {
      captured = { ...options };
      return new http.Agent();
    },
  );

  method({ protocol: "https:", host: "[::1]:443" });

  assert.equal(captured?.servername, undefined);
});

test("managed mode reuses compatible active runtime and replaces on request", () => {
  const bypassPolicy = ({ url }: { url: string }) => new URL(url).hostname === "gateway.localhost";
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
    bypassPolicy,
    undici: { allowH2: false, bodyTimeout: 1_000 },
  });

  try {
    const reused = installGlobalProxy({
      mode: "managed",
      proxyUrl: "https://proxy.example:8443",
      bypassPolicy,
      ifActive: "reuse-compatible",
      undici: { allowH2: false, bodyTimeout: 1_000 },
    });

    assert.equal(reused, proxy);
    assert.throws(
      () =>
        installGlobalProxy({
          mode: "managed",
          proxyUrl: "https://other-proxy.example:8443",
          ifActive: "reuse-compatible",
        }),
      (error: unknown) =>
        error instanceof ProxylineError && error.code === "RUNTIME_ALREADY_ACTIVE",
    );

    const replacement = installGlobalProxy({
      mode: "managed",
      proxyUrl: "https://replacement.example:8443",
      ifActive: "replace",
    });
    assert.notEqual(replacement, proxy);
    assert.equal(replacement.proxyUrl, "https://replacement.example:8443/");
    replacement.stop();
  } finally {
    proxy.stop();
  }
});

test("reuse compares effective dispatcher settings against an install-time snapshot", () => {
  const undici = { bodyTimeout: 10, headersTimeout: 20, connect: { autoSelectFamily: false } };
  const config = { mode: "managed", proxyUrl: "http://proxy.test", undici } as const;
  const handle = installGlobalProxy(config);
  try {
    undici.connect.autoSelectFamily = true;
    assert.throws(() => installGlobalProxy({ ...config, ifActive: "reuse-compatible" }), { code: "RUNTIME_ALREADY_ACTIVE" });
    assert.equal(installGlobalProxy({
      ...config, ifActive: "reuse-compatible",
      undici: { headersTimeout: 20, connect: { autoSelectFamily: false }, bodyTimeout: 10 },
    }), handle);
  } finally {
    handle.stop();
  }
});

test("an unreadable replacement CA leaves the active handle installed", () => {
  const config = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const handle = installGlobalProxy(config);
  const installedRequest = http.request;
  try {
    assert.throws(() => installGlobalProxy({ ...config, ifActive: "replace",
      proxyTls: { caFile: "missing-proxyline-test-ca.pem" } }), { code: "ENOENT" });
    assert.throws(() => installGlobalProxy({ ...config, proxyUrl: "http://other.test", ifActive: "reuse-compatible",
      proxyTls: { caFile: "missing-proxyline-test-ca.pem" } }), { code: "RUNTIME_ALREADY_ACTIVE" });
    assert.equal(http.request, installedRequest);
    assert.equal(installGlobalProxy({ ...config, ifActive: "reuse-compatible" }), handle);
  } finally {
    handle.stop();
  }
});

test("throwing onEvent still yields a stoppable handle and allows replace", () => {
  const handle = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
    onEvent: (event) => {
      if (event.type === "runtime.installed") {
        throw new Error("observer failed");
      }
    },
  });

  try {
    assert.equal(handle.active, true);
    assert.equal(typeof handle.stop, "function");

    const replacement = installGlobalProxy({
      mode: "managed",
      proxyUrl: "https://replacement.example:8443",
      ifActive: "replace",
    });
    assert.notEqual(replacement, handle);
    assert.equal(replacement.proxyUrl, "https://replacement.example:8443/");
    replacement.stop();
  } finally {
    handle.stop();
  }
});

test("rejected observer promises preserve synchronous lifecycle delivery", async () => {
  const events: string[] = [];
  let thenReads = 0;
  const handle = installProxyline({
    mode: "managed",
    proxyUrl: "http://proxy.example:8080",
    onEvent: (event) => {
      events.push(event.type);
      if (event.type === "runtime.installed") {
        return Promise.resolve().then(() => { throw new Error("deferred observer failure"); });
      }
      if (event.type === "runtime.stopped") return Promise.reject(new Error("stop observer failed"));
      return { get then() { thenReads++; return undefined; } };
    },
  });
  try {
    assert.equal(handle.explain("http://example.org/").kind, "proxied");
  } finally {
    handle.stop();
  }
  assert.deepEqual(events, ["runtime.installed", "decision", "runtime.stopped"]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(thenReads, 0);
});

test("observing one promise across events leaves its fulfillment value untouched", async () => {
  let attachments = 0;
  class ObserverPromise<T> extends Promise<T> {
    static override get [Symbol.species](): PromiseConstructor {
      attachments++;
      return Promise;
    }
  }
  let thenReads = 0;
  const value = { get then(): undefined { thenReads++; return undefined; } };
  let fulfill!: (outcome: typeof value) => void;
  const completion = new ObserverPromise<typeof value>(resolve => { fulfill = resolve; });
  const handle = installProxyline({
    mode: "managed",
    proxyUrl: "http://proxy.example:8080",
    onEvent: () => completion,
  });
  try {
    for (let i = 0; i < 4; i++) handle.explain("http://example.org/");
  } finally {
    handle.stop();
    fulfill(value);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(attachments, 1);
  assert.equal(thenReads, 1);
});

test("an observer promise that rejects chaining leaves the handle stoppable", () => {
  let attempts = 0;
  class NonChainable<T> extends Promise<T> {
    static override get [Symbol.species](): PromiseConstructor {
      attempts++;
      throw new Error("promise does not support chaining");
    }
  }
  const completion = NonChainable.resolve();
  const handle = installProxyline({
    mode: "managed",
    proxyUrl: "http://proxy.example:8080",
    onEvent: () => completion,
  });
  handle.stop();
  assert.equal(attempts, 1);
});

test("ambient mode rejects compatible reuse when env snapshot changes", () => {
  withProxyEnv({ HTTP_PROXY: "http://old-proxy.example:8080" }, () => {
    const proxy = installGlobalProxy({ mode: "ambient" });
    try {
      process.env.HTTP_PROXY = "http://new-proxy.example:8080";

      assert.throws(
        () => installGlobalProxy({ mode: "ambient", ifActive: "reuse-compatible" }),
        (error: unknown) =>
          error instanceof ProxylineError && error.code === "RUNTIME_ALREADY_ACTIVE",
      );
    } finally {
      proxy.stop();
    }
  });
});

test("managed dispatcher helpers retain their brand after stop", (t) => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
  });
  t.after(() => proxy.stop());

  const managed = proxy.createUndiciDispatcher();
  t.after(() => managed.close());
  assert.equal(isProxylineDispatcher(managed), true);

  proxy.stop();
  assert.equal(isProxylineDispatcher(managed), true);
  const direct = proxy.createUndiciDispatcher();
  t.after(() => direct.close());
  assert.equal(isProxylineDispatcher(direct), false);
});

test("stopped helper undici dispatchers preserve zero timeout options", async () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "https://proxy.example:8443",
    undici: { bodyTimeout: 0, headersTimeout: 0 },
  });
  proxy.stop();

  const dispatcher = proxy.createUndiciDispatcher();
  try {
    const options = undiciAgentOptions(dispatcher);

    assert.equal(options.bodyTimeout, 0);
    assert.equal(options.headersTimeout, 0);
  } finally {
    await dispatcher.close();
  }
});

test("managed undici helper close and destroy callbacks mark dispatchers closed", async () => {
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: "http://127.0.0.1:9",
  });
  try {
    const closedDispatcher = proxy.createUndiciDispatcher();
    await new Promise<void>((resolve) => {
      closedDispatcher.close(resolve);
    });

    assert.throws(() => closedDispatcher.dispatch(dispatchOptions, closedDispatchHandler()));
    let closedError: Error | undefined;
    assert.equal(
      closedDispatcher.dispatch(
        dispatchOptions,
        closedDispatchHandler((error) => {
          closedError = error;
        }),
      ),
      false,
    );
    assert.ok(closedError);

    const destroyedDispatcher = proxy.createUndiciDispatcher();
    const destroyedCause = new Error("destroyed by test");
    await new Promise<void>((resolve) => {
      destroyedDispatcher.destroy(destroyedCause, resolve);
    });

    let destroyedError: Error | undefined;
    assert.equal(
      destroyedDispatcher.dispatch(
        dispatchOptions,
        closedDispatchHandler((error) => {
          destroyedError = error;
        }),
      ),
      false,
    );
    assert.equal(destroyedError, destroyedCause);
  } finally {
    proxy.stop();
  }
});

test("a request error handler can join destruction while other origins are pending", async () => {
  const handle = installProxyline({ mode: "managed", proxyUrl: "http://127.0.0.1:9" });
  try {
    for (const protocol of ["http", "https"]) {
      for (const graceful of [false, true]) {
        const dispatcher = handle.createUndiciDispatcher();
        const first = new Error("owner stopped");
        const errors: Error[] = [];
        let nested: Promise<void> | undefined;
        for (const host of ["one.test", "two.test"]) {
          dispatcher.dispatch({ ...dispatchOptions, origin: `${protocol}://${host}` }, closedDispatchHandler(error => {
            errors.push(error);
            if (errors.length === 1) nested = dispatcher.destroy(new Error("nested stop"));
          }));
        }
        const closing = graceful ? dispatcher.close() : undefined;
        const destroying = dispatcher.destroy(first);
        await Promise.all([closing, destroying, nested]);
        assert.equal(nested, destroying);
        assert.equal(errors.length, 2);
        assert.equal(errors[0], first);
        assert.equal(errors[1], first);
      }
    }
  } finally {
    handle.stop();
  }
});

test("dispatch stops when the bypass callback destroys its dispatcher", async () => {
  const cause = new Error("policy stopped dispatcher");
  const handle = installProxyline({
    mode: "managed",
    proxyUrl: "http://127.0.0.1:9",
    bypassPolicy: () => { void dispatcher.destroy(cause); return false; },
  });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    let observed: Error | undefined;
    assert.equal(dispatcher.dispatch(dispatchOptions, closedDispatchHandler(error => { observed = error; })), false);
    assert.equal(observed, cause);
    await dispatcher.destroy();
  } finally {
    handle.stop();
  }
});

test("ambient mode can be inactive and explain direct routing", () => {
  const proxy = installProxyline({ mode: "ambient" });

  const decision = proxy.explain("https://api.example.com/");

  assert.equal(proxy.active, false);
  assert.equal(decision.kind, "direct");
  assert.equal(decision.reason, "ambient-proxy-not-configured");
});

test("ambient undici helper close and destroy callbacks mark dispatchers closed", async () => {
  const proxy = withProxyEnv({ HTTP_PROXY: "http://127.0.0.1:9" }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const closedDispatcher = proxy.createUndiciDispatcher();
    await new Promise<void>((resolve) => {
      closedDispatcher.close(resolve);
    });

    assert.throws(() => closedDispatcher.dispatch(dispatchOptions, closedDispatchHandler()));
    let closedError: Error | undefined;
    assert.equal(
      closedDispatcher.dispatch(
        dispatchOptions,
        closedDispatchHandler((error) => {
          closedError = error;
        }),
      ),
      false,
    );
    assert.ok(closedError);

    const destroyedDispatcher = proxy.createUndiciDispatcher();
    const destroyedCause = new Error("destroyed by test");
    await new Promise<void>((resolve) => {
      destroyedDispatcher.destroy(destroyedCause, resolve);
    });

    let destroyedError: Error | undefined;
    assert.equal(
      destroyedDispatcher.dispatch(
        dispatchOptions,
        closedDispatchHandler((error) => {
          destroyedError = error;
        }),
      ),
      false,
    );
    assert.equal(destroyedError, destroyedCause);
  } finally {
    proxy.stop();
  }
});

test("ambient mode ignores explicit proxyUrl", () => {
  const proxy = installProxyline({
    mode: "ambient",
    proxyUrl: "https://proxy.example:8443",
  });

  const decision = proxy.explain("https://api.example.com/");

  assert.equal(proxy.active, false);
  assert.equal(decision.kind, "direct");
  assert.equal(decision.reason, "ambient-proxy-not-configured");
});

test("ambient mode treats lower-case proxy env as higher precedence", () => {
  const proxy = withProxyEnv(
    {
      HTTP_PROXY: "http://upper.example:8080",
      http_proxy: "http://lower.example:8080",
    },
    () => installProxyline({ mode: "ambient" }),
  );
  try {
    const decision = proxy.explain("http://api.example.com/");

    assert.equal(decision.kind, "proxied");
    assert.equal(decision.proxyUrl, "http://lower.example:8080/");
  } finally {
    proxy.stop();
  }
});

test("ambient mode ignores unsupported proxy schemes", () => {
  const proxy = withProxyEnv(
    { ALL_PROXY: "socks-not-supported://proxy.example:1080" },
    () => installProxyline({ mode: "ambient" }),
  );
  try {
    assert.equal(proxy.active, false);
  } finally {
    proxy.stop();
  }
});

test("ambient mode falls back to ALL_PROXY when protocol proxy scheme is unsupported", () => {
  const proxy = withProxyEnv(
    {
      HTTP_PROXY: "socks-not-supported://specific.example:1080",
      ALL_PROXY: "http://fallback.example:8080",
    },
    () => installProxyline({ mode: "ambient" }),
  );
  try {
    const decision = proxy.explain("http://api.example.com/");

    assert.equal(proxy.active, true);
    assert.equal(proxy.proxyUrl, "http://fallback.example:8080/");
    assert.equal(decision.kind, "proxied");
    assert.equal(decision.proxyUrl, "http://fallback.example:8080/");
  } finally {
    proxy.stop();
  }
});

test("ambient Node proxy helper only creates an agent when env proxy applies", () => {
  const inactiveAgent = withProxyEnv({}, () => createAmbientNodeProxyAgent());
  assert.equal(inactiveAgent, undefined);

  const httpOnlyHttps = withProxyEnv({ HTTP_PROXY: "http://proxy.example:8080" }, () =>
    createAmbientNodeProxyAgent({ protocol: "https" }),
  );
  assert.equal(httpOnlyHttps, undefined);

  const httpsAgent = withProxyEnv({ HTTPS_PROXY: "http://proxy.example:8080" }, () =>
    createAmbientNodeProxyAgent({ protocol: "https" }),
  );
  try {
    assert.ok(httpsAgent);
  } finally {
    httpsAgent?.destroy();
  }

  const allProxyAgent = withProxyEnv({ ALL_PROXY: "http://proxy.example:8080" }, () =>
    createAmbientNodeProxyAgent({ protocol: "https" }),
  );
  try {
    assert.ok(allProxyAgent);
  } finally {
    allProxyAgent?.destroy();
  }
});

test("ambient Node proxy configured helper honors protocol and no-proxy", () => {
  const hasHttp = withProxyEnv({ HTTP_PROXY: "http://proxy.example:8080" }, () =>
    hasAmbientNodeProxyConfigured({ protocol: "http" }),
  );
  const hasHttps = withProxyEnv({ HTTP_PROXY: "http://proxy.example:8080" }, () =>
    hasAmbientNodeProxyConfigured({ protocol: "https" }),
  );
  for (const exemption of ["proxyline.invalid", ".invalid", "proxyline.invalid:443"]) {
    withProxyEnv({ HTTPS_PROXY: "http://proxy.example:8080", NO_PROXY: exemption }, () => {
      assert.equal(hasAmbientNodeProxyConfigured({ protocol: "https" }), true);
      const agent = createAmbientNodeProxyAgent({ protocol: "https" });
      assert.ok(agent);
      try {
        assert.equal(agent.getProxyForUrl("https://proxyline.invalid"), "");
        assert.equal(agent.getProxyForUrl("https://other.test"), "http://proxy.example:8080/");
      } finally {
        agent.destroy();
      }
    });
  }

  assert.equal(hasHttp, true);
  assert.equal(hasHttps, false);
});

test("ambient Node proxy configured helper honors wildcard no-proxy", () => {
  const bypassed = withProxyEnv(
    { HTTPS_PROXY: "http://proxy.example:8080", NO_PROXY: "*" },
    () => hasAmbientNodeProxyConfigured({ protocol: "https" }),
  );

  assert.equal(bypassed, false);
});

test("ambient Node proxy helper uses the provided env snapshot for routing", () => {
  const agent = withProxyEnv({}, () =>
    createAmbientNodeProxyAgent({
      env: {
        HTTP_PROXY: undefined,
        HTTPS_PROXY: "http://snapshot.example:8080",
        ALL_PROXY: undefined,
        NO_PROXY: undefined,
        http_proxy: undefined,
        https_proxy: undefined,
        all_proxy: undefined,
        no_proxy: undefined,
      },
    }),
  );
  try {
    assert.ok(agent);
    assert.equal(
      agent.getProxyForUrl("https://api.example.com/", undefined as never),
      "http://snapshot.example:8080/",
    );
  } finally {
    agent?.destroy();
  }
});

test("ambient mode explains unsupported URL schemes as not configured", () => {
  const proxy = withProxyEnv(
    { HTTP_PROXY: "http://proxy.example:8080", NO_PROXY: "corp.example" },
    () => installProxyline({ mode: "ambient" }),
  );
  try {
    const decision = proxy.explain("ftp://corp.example/resource");

    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "ambient-proxy-not-configured");
  } finally {
    proxy.stop();
  }
});

test("port-qualified NO_PROXY entries match only the effective destination port", () => {
  for (const [scheme, defaultPort] of [["http", 80], ["https", 443], ["ws", 80], ["wss", 443]] as const) {
    for (const host of ["example.test", "[::1]"]) {
      for (const exempt of [0, defaultPort, 8080]) {
        withProxyEnv({ ALL_PROXY: "http://proxy.test", NO_PROXY: `${host}:${exempt}` }, () => {
          const handle = installProxyline({ mode: "ambient" });
          try {
            for (const port of ["", ":0", ":" + defaultPort, ":8080"]) {
              const matches = (port ? Number(port.slice(1)) : defaultPort) === exempt;
              assert.equal(handle.explain(`${scheme}://${host}${port}`).kind, matches ? "direct" : "proxied");
            }
          } finally {
            handle.stop();
          }
        });
      }
    }
  }
});

test("ambient mode suffix no-proxy entries also match the root host", () => {
  for (const noProxy of [".corp.example", "*.corp.example"]) {
    const proxy = withProxyEnv(
      { HTTP_PROXY: "http://proxy.example:8080", NO_PROXY: noProxy },
      () => installProxyline({ mode: "ambient" }),
    );
    try {
      const decision = proxy.explain("http://corp.example/");

      assert.equal(decision.kind, "direct");
      assert.equal(decision.reason, "no-proxy-match");
    } finally {
      proxy.stop();
    }
  }
});

test("ambient mode handles dot-heavy nonmatching no-proxy entries", () => {
  const proxy = withProxyEnv(
    {
      HTTP_PROXY: "http://proxy.example:8080",
      NO_PROXY: `${".".repeat(4_096)}not-a-host`,
    },
    () => installProxyline({ mode: "ambient" }),
  );
  try {
    const decision = proxy.explain("http://corp.example/");

    assert.equal(decision.kind, "proxied");
    assert.equal(decision.proxyUrl, "http://proxy.example:8080/");
  } finally {
    proxy.stop();
  }
});

test("redactProxyUrl removes credentials, search, and hash", () => {
  assert.equal(
    redactProxyUrl("https://user:secret@proxy.example:8443/path?q=1#frag"),
    "https://proxy.example:8443/path",
  );
});

test("documented TLS preservation keys match runtime list", () => {
  const surfacesDoc = fs.readFileSync("docs/surfaces.md", "utf8").replace(/\r\n/g, "\n");
  const match = surfacesDoc.match(
    /TLS identity preservation[\s\S]*?\n\n(`[^`\n]+`(?:, `[^`\n]+`)*)\./,
  );
  assert.ok(match);
  const documentedKeys = match[1]?.split(", ").map((key) => key.replace(/`/g, ""));

  assert.deepEqual(documentedKeys, [...CALLER_AGENT_TLS_OPTION_KEYS]);
});

test("CONNECT authority formatting rejects unsafe hosts and brackets IPv6", () => {
  assert.equal(formatConnectAuthority("::1", 443), "[::1]:443");
  assert.equal(formatConnectAuthority("[::1]", 443), "[::1]:443");
  assert.throws(
    () => formatConnectAuthority("", 443),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
  );
  assert.throws(
    () => formatConnectAuthority("api.example.com\r\nProxy-Authorization: injected", 443),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
  );
  assert.throws(
    () => formatConnectAuthority("api.example.com", 0),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
  );
  assert.throws(
    () => formatConnectAuthority("api.example.com", 65_536),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
  );
  for (const unsafeHost of [
    "[api.example.com",
    "api.example.com]",
    "api.example.com:443",
    "api.example.com/path",
    "user@api.example.com",
    "api.example.com?debug=true",
    "api.example.com#fragment",
  ]) {
    assert.throws(
      () => formatConnectAuthority(unsafeHost, 443),
      (error: unknown) =>
        error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
    );
  }
});

test("decodeProxyUserinfoComponent accepts valid encoding", () => {
  assert.equal(decodeProxyUserinfoComponent("alice%40example.com"), "alice@example.com");
  assert.equal(decodeProxyUserinfoComponent("s3cr3t"), "s3cr3t");
});

test("decodeProxyUserinfoComponent fails closed on invalid percent-encoding", () => {
  assert.throws(
    () => decodeProxyUserinfoComponent("user%ZZ"),
    (error) =>
      error instanceof ProxylineError && error.code === "INVALID_PROXY_USERINFO",
  );
  assert.throws(
    () => decodeProxyUserinfoComponent("%E0%A4%A"),
    (error) =>
      error instanceof ProxylineError && error.code === "INVALID_PROXY_USERINFO",
  );
});

test("CONNECT helper rejects unsupported proxy schemes with the documented code", async () => {
  await assert.rejects(
    openProxyConnectTunnel({
      proxyUrl: "socks://proxy.example:1080",
      targetHost: "api.example.com",
      targetPort: 443,
    }),
    (error: unknown) =>
      error instanceof ProxylineError && error.code === "UNSUPPORTED_PROXY_PROTOCOL",
  );
});

test("a rejected runtime cleanup is reported to the original installation", { timeout: 5000 }, async () => {
  const events: ProxylineEvent[] = [];
  const nextEvents: ProxylineEvent[] = [];
  let observed!: () => void;
  const warning = new Promise<void>(resolve => { observed = resolve; });
  let rejectCleanup!: (error: Error) => void;
  const cleanup = new Promise<void>((_, reject) => { rejectCleanup = reject; });
  const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const handle = installProxyline({ ...options, onEvent: event => {
    events.push(event);
    if (event.type === "warning") observed();
  } });
  const owned = getGlobalDispatcher();
  const destroy = owned.destroy.bind(owned);
  Object.defineProperty(owned, "destroy", {
    configurable: true,
    value: () => Promise.all([destroy(), cleanup]).then(() => {}),
  });
  let next: ReturnType<typeof installProxyline> | undefined;
  try {
    handle.stop();
    next = installProxyline({ ...options, onEvent: event => nextEvents.push(event) });
    rejectCleanup(new Error("fixture cleanup detail"));
    await warning;
    assert.deepEqual(events.map(event => event.type), ["runtime.installed", "runtime.stopped", "warning"]);
    assert.deepEqual(events.at(-1), {
      type: "warning", code: "RUNTIME_CLEANUP_FAILED", message: "An owned runtime resource failed to finish shutting down.",
    });
    assert.deepEqual(nextEvents.map(event => event.type), ["runtime.installed"]);
  } finally {
    handle.stop();
    next?.stop();
  }
});

test("Undici preparation failures release the request signal and notify the handler once", async () => {
  const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    const signal = new AbortController().signal;
    await assert.rejects(dispatcher.request({ ...dispatchOptions, origin: "", signal }), { code: "ERR_INVALID_URL" });
    assert.equal(getEventListeners(signal, "abort").length, 0);
    const failure = new Error("invalid request fixture");
    const options = {
      ...dispatchOptions,
      get origin(): string { throw failure; },
    };
    let calls = 0;
    assert.equal(dispatcher.dispatch(options, {
      onResponseError(controller, error) {
        assert.equal(controller, null);
        assert.equal(error, failure);
        calls++;
      },
    }), false);
    assert.equal(calls, 1);
    let getterReads = 0;
    const legacy = {
      get onResponseError() { getterReads++; return null; },
      onError(error: Error) { assert.equal(this, legacy); assert.equal(error, failure); calls++; },
    };
    assert.equal(dispatcher.dispatch(options, legacy as unknown as Dispatcher.DispatchHandler), false);
    assert.equal(calls, 2);
    assert.equal(getterReads, 1);
    const invalid = { onResponseError: false, onError: 0 } as unknown as Dispatcher.DispatchHandler;
    assert.throws(() => dispatcher.dispatch(options, invalid), error => error === failure);
    assert.throws(() => dispatcher.dispatch(options, {}), error => error === failure);
    const callbackError = new Error("handler fixture");
    assert.throws(() => dispatcher.dispatch(options, {
      onResponseError() { calls++; throw callbackError; },
    }), error => error === callbackError);
    assert.equal(calls, 3);
  } finally {
    await dispatcher.destroy();
    handle.stop();
  }
});

test("proxy preparation failures settle uploads and leave downstream handler failures alone", async () => {
  const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
  const dispatcher = handle.createUndiciDispatcher();
  const failure = new Error("header fixture");
  try {
    for (const origin of ["http://origin.test", "https://origin.test"]) {
      const signal = new AbortController().signal;
      const body = new Readable({ read() {} });
      const uploadError = new Promise(resolve => body.once("error", resolve));
      const options = { origin, method: "POST", path: "/", body, signal, get headers(): never { throw failure; } } as const;
      await assert.rejects(dispatcher.request(options), error => error === failure);
      assert.equal(getEventListeners(signal, "abort").length, 0);
      assert.equal(await uploadError, failure);
      assert.equal(body.destroyed, true);
      let calls = 0;
      const handler = Object.freeze({
        onResponseError(controller: unknown, error: unknown) {
          assert.equal(this, handler);
          assert.equal(controller, null);
          assert.equal(error, failure);
          calls++;
        },
      });
      assert.equal(dispatcher.dispatch(options, handler), false);
      assert.equal(calls, 1);
    }
    const own = ProxyAgent.prototype.dispatch;
    const after = new Error("downstream fixture");
    let calls = 0;
    const handler = Object.freeze({
      onResponseError(_controller: unknown, error: Error) {
        assert.equal(this, handler);
        assert.equal(error, failure);
        calls++;
      },
    });
    try {
      ProxyAgent.prototype.dispatch = function (_opts, downstream) {
        Reflect.apply(downstream.onResponseError!, downstream, [null, failure]);
        throw after;
      };
      assert.throws(() => dispatcher.dispatch(dispatchOptions, handler), error => error === after);
      assert.equal(calls, 1);
    } finally {
      ProxyAgent.prototype.dispatch = own;
    }
  } finally {
    await dispatcher.destroy();
    handle.stop();
  }
});

test("Undici preparation failures preserve callback ownership when options cannot be copied", async () => {
  const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    const error = new Error("option keys fixture");
    const signal = new AbortController().signal;
    const body = new Readable({ read() {} });
    const uploadError = new Promise(resolve => body.once("error", resolve));
    const opaque = {};
    const options = new Proxy({ ...dispatchOptions, method: "POST", body, signal, opaque } as const, {
      ownKeys() { throw error; },
    });
    let calls = 0;
    await new Promise<void>((resolve, reject) => {
      dispatcher.request(options, (failure, data) => {
        try {
          calls++;
          assert.equal(failure, error);
          assert.equal(data.opaque, opaque);
          resolve();
        } catch (e) { reject(e); }
      });
    });
    assert.equal(await uploadError, error);
    assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.equal(calls, 1);
  } finally {
    await dispatcher.destroy();
    handle.stop();
  }
});

test("a host setter cannot reuse the handle while stop restores globals", () => {
  const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const descriptor = Object.getOwnPropertyDescriptor(http, "request")!;
  const previous = http.request;
  let current = previous;
  let restoring = false;
  let restores = 0;
  let handle: ReturnType<typeof installProxyline> | undefined;
  try {
    Object.defineProperty(http, "request", {
      configurable: true,
      enumerable: descriptor.enumerable ?? false,
      get: () => current,
      set(value: typeof http.request) {
        current = value;
        if (restoring && value === previous) {
          restores++;
          assert.throws(() => installProxyline({ ...options, ifActive: "reuse-compatible" }), {
            code: "RUNTIME_ALREADY_ACTIVE",
          });
        }
      },
    });
    handle = installProxyline(options);
    assert.equal(installProxyline({ ...options, ifActive: "reuse-compatible" }), handle);
    restoring = true;
    handle.stop();
    assert.equal(restores, 1);
    assert.equal(http.request, previous);
    restoring = false;
    const next = installProxyline(options);
    try { assert.notEqual(next, handle); } finally { next.stop(); }
  } finally {
    restoring = false;
    try { handle?.stop(); } finally { Object.defineProperty(http, "request", descriptor); }
  }
});

test("failed agent cleanup keeps the handle unavailable and retries only unfinished resources", () => {
  const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const original = http.request;
  const handle = installProxyline(options);
  const plain = http.globalAgent;
  const secure = https.globalAgent;
  const destroyPlain = plain.destroy.bind(plain);
  const destroySecure = secure.destroy.bind(secure);
  const failure = new Error("failed to destroy HTTP agent");
  let fail = true;
  let plainCalls = 0;
  let secureCalls = 0;
  try {
    plain.destroy = () => {
      plainCalls++;
      if (fail) {
        assert.throws(() => installProxyline({ ...options, ifActive: "reuse-compatible" }), { code: "RUNTIME_ALREADY_ACTIVE" });
        throw failure;
      }
      destroyPlain();
    };
    secure.destroy = () => { secureCalls++; destroySecure(); };
    assert.throws(() => handle.stop(), error => error === failure);
    assert.equal(http.request, original);
    assert.deepEqual([plainCalls, secureCalls], [1, 1]);
    assert.throws(() => installProxyline({ ...options, ifActive: "reuse-compatible" }), { code: "RUNTIME_ALREADY_ACTIVE" });
    fail = false;
    handle.stop();
    handle.stop();
    assert.deepEqual([plainCalls, secureCalls], [2, 1]);
    installProxyline(options).stop();
  } finally {
    fail = false;
    plain.destroy = destroyPlain;
    secure.destroy = destroySecure;
    handle.stop();
  }
});

test("partial installation rolls back a read-only global and permits a retry", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Headers")!;
  const original = http.request;
  try {
    Object.defineProperty(globalThis, "Headers", { configurable: true, value: class {}, writable: false });
    assert.throws(() => installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" }), TypeError);
    assert.equal(http.request, original);
  } finally {
    Object.defineProperty(globalThis, "Headers", descriptor);
  }
  const next = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
  next.stop();
  assert.equal(http.request, original);
});

test("stop restores missing and inherited Fetch globals", () => {
  const formData = Object.getOwnPropertyDescriptor(globalThis, "FormData")!;
  const headers = Object.getOwnPropertyDescriptor(globalThis, "Headers")!;
  const originalPrototype = Object.getPrototypeOf(globalThis);
  const inherited = Object.create(originalPrototype);
  inherited.Headers = globalThis.Headers;
  const replacement = class {};
  try {
    Object.setPrototypeOf(globalThis, inherited);
    assert(Reflect.deleteProperty(globalThis, "FormData"));
    assert(Reflect.deleteProperty(globalThis, "Headers"));
    const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
    try {
      assert(Object.hasOwn(globalThis, "FormData"));
      assert(Object.hasOwn(globalThis, "Headers"));
      inherited.Headers = replacement;
    } finally {
      handle.stop();
    }
    assert.equal(Object.hasOwn(globalThis, "FormData"), false);
    assert.equal(Object.hasOwn(globalThis, "Headers"), false);
    assert.equal(globalThis.Headers, replacement);
  } finally {
    Object.setPrototypeOf(globalThis, originalPrototype);
    Object.defineProperty(globalThis, "Headers", headers);
    Object.defineProperty(globalThis, "FormData", formData);
  }
});

test("restore the backing value and shadow of an inherited setter after stop or rollback", () => {
  const headers = Object.getOwnPropertyDescriptor(globalThis, "Headers")!;
  const previous = globalThis.Headers;
  const originalPrototype = Object.getPrototypeOf(globalThis);
  const failure = new Error("setter failed after assignment");
  for (const scenario of ["stop", "rollback", "deleted", "retry", "replaced"]) {
    let backing = previous;
    const readError = new Error("temporary restore getter failure");
    const writes: typeof Headers[] = [];
    const inherited = Object.create(originalPrototype, {
      Headers: {
        get: () => backing,
        set(value: typeof Headers) {
          writes.push(value);
          if ((scenario === "retry" || scenario === "replaced") && writes.length === 2) {
            let firstRead = true;
            Object.defineProperty(globalThis, "Headers", {
              configurable: true,
              get() {
                if (firstRead) { firstRead = false; throw readError; }
                return backing;
              },
            });
            throw failure;
          }
          backing = value;
          Object.defineProperty(globalThis, "Headers", { configurable: true, writable: true, value });
          if (scenario === "rollback" && value !== previous) throw failure;
        },
      },
    });
    try {
      Object.setPrototypeOf(globalThis, inherited);
      assert(Reflect.deleteProperty(globalThis, "Headers"));
      const install = () => installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
      if (scenario === "rollback") assert.throws(install, error => error === failure);
      else {
        const handle = install();
        if (scenario === "deleted") assert(Reflect.deleteProperty(globalThis, "Headers"));
        if (scenario === "retry" || scenario === "replaced") {
          assert.throws(() => handle.stop(), error =>
            error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === readError);
        }
        if (scenario === "replaced") {
          const get = () => backing;
          Object.defineProperty(globalThis, "Headers", { configurable: true, get });
          handle.stop();
          assert.equal(Object.getOwnPropertyDescriptor(globalThis, "Headers")?.get, get);
          continue;
        }
        handle.stop();
      }
      assert.equal(Object.hasOwn(globalThis, "Headers"), false);
      assert.equal(globalThis.Headers, previous);
      assert.equal(backing, previous);
      assert.equal(writes.length, scenario === "retry" ? 3 : 2);
      assert.notEqual(writes[0], previous);
      assert.equal(writes[1], previous);
    } finally {
      Object.setPrototypeOf(globalThis, originalPrototype);
      Object.defineProperty(globalThis, "Headers", headers);
    }
  }
});

test("stop preserves replacement descriptors before and during a shadow read", () => {
  const headers = Object.getOwnPropertyDescriptor(globalThis, "Headers")!;
  const previous = globalThis.Headers;
  const parent = Object.getPrototypeOf(globalThis);
  const replacement = class {};
  for (const scenario of ["before", "forwarding", "during", "lazy", "foreign-lazy", "inherited-lazy", "restore-lazy", "retry"]) {
    let armed = false;
    let backed = previous;
    let failed = false;
    const temporary = new Error("cleanup getter unavailable");
    const replaceOnRead = () => {
      if (armed) Object.defineProperty(globalThis, "Headers", {
        configurable: true, writable: true, value: scenario.includes("lazy") ? backed : replacement,
      });
      return backed;
    };
    const proto = Object.create(parent, {
      Headers: {
        get: () => scenario === "inherited-lazy" && armed ? replaceOnRead() : backed,
        set(value: typeof Headers) {
          if (scenario === "restore-lazy" && value === previous) {
            Object.defineProperty(globalThis, "Headers", { configurable: true, get: replaceOnRead });
            return;
          }
          if (scenario === "retry" && value === previous) {
            Object.defineProperty(globalThis, "Headers", {
              configurable: true,
              get() {
                if (!failed) { failed = true; throw temporary; }
                return replaceOnRead();
              },
            });
            return;
          }
          backed = value;
          if (scenario !== "forwarding" && scenario !== "inherited-lazy" && scenario !== "restore-lazy") {
            Object.defineProperty(globalThis, "Headers", { configurable: true, get: replaceOnRead });
          }
        },
      },
    });
    try {
      Object.setPrototypeOf(globalThis, proto);
      assert(Reflect.deleteProperty(globalThis, "Headers"));
      const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
      if (scenario === "before" || scenario === "forwarding") {
        assert.equal(Object.hasOwn(globalThis, "Headers"), scenario === "before");
        let external = backed;
        const get = () => scenario === "forwarding" ? backed : external;
        const set = (value: typeof Headers) => {
          if (scenario === "forwarding") backed = value;
          external = value;
        };
        Object.defineProperty(globalThis, "Headers", { configurable: true, get, set });
        handle.stop();
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Headers");
        assert.equal(descriptor?.get, get);
        assert.equal(descriptor?.set, set);
        assert.equal(external, previous);
      } else {
        if (scenario === "foreign-lazy") {
          Object.defineProperty(globalThis, "Headers", { configurable: true, get: () => replaceOnRead() });
        }
        if (scenario === "retry") {
          assert.throws(() => handle.stop(), error =>
            error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === temporary);
        }
        armed = true;
        handle.stop();
        assert.equal(Object.getOwnPropertyDescriptor(globalThis, "Headers")?.value, scenario.includes("lazy") ? previous : replacement);
      }
    } finally {
      Object.setPrototypeOf(globalThis, parent);
      Object.defineProperty(globalThis, "Headers", headers);
    }
  }
});

test("stop restores the value of a permanent writable shadow", () => {
  const fixture = fileURLToPath(new URL("./support/permanent-global.ts", import.meta.url));
  execFileSync(process.execPath, ["--import", "tsx", fixture]);
});

test("failed installation retries pending agent destruction before installing again", () => {
  const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const original = Object.getOwnPropertyDescriptor(http, "request")!;
  let current: typeof http.request = http.request;
  let captured = false;
  let blocked = true;
  let calls = 0;
  const cleanupFailure = new Error("owned agent cleanup failed");
  try {
    Object.defineProperty(http, "request", {
      configurable: true,
      enumerable: original.enumerable ?? false,
      get: () => current,
      set(value: typeof http.request) {
        current = value;
        if (captured || value === original.value) return;
        captured = true;
        const agent = http.globalAgent;
        const destroy = agent.destroy.bind(agent);
        agent.destroy = () => {
          calls++;
          // Other v1 package instances consult this field before retrying an unpublished handle.
          const shared = Reflect.get(globalThis, Symbol.for("@openclaw/proxyline.runtime.v1")) as {
            runtime: { destroying?: boolean };
          };
          assert.equal(shared.runtime.destroying, true);
          if (calls === 1) assert.throws(() => installProxyline(options), { code: "RUNTIME_ALREADY_ACTIVE" });
          if (blocked) throw cleanupFailure;
          destroy();
        };
        throw new Error("host setter failed after patching");
      },
    });
    assert.throws(() => installProxyline(options), error => error === cleanupFailure);
    assert.equal(http.request, original.value);
    assert.throws(() => installProxyline(options), error => error === cleanupFailure);
    assert.equal(calls, 2);
    blocked = false;
    installProxyline(options).stop();
    assert.equal(calls, 3);
  } finally {
    const retry = blocked && captured;
    blocked = false;
    Object.defineProperty(http, "request", original);
    if (retry) installProxyline({ ...options, ifActive: "replace" }).stop();
  }
});

test("stop retries a locked method before yielding ownership", () => {
  const config = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const descriptor = Object.getOwnPropertyDescriptor(http, "request")!;
  const first = installGlobalProxy(config);
  try {
    Object.defineProperty(http, "request", { writable: false });
    assert.throws(() => first.stop(), AggregateError);
    assert.throws(() => installGlobalProxy({ ...config, ifActive: "reuse-compatible" }), { code: "RUNTIME_ALREADY_ACTIVE" });
    Object.defineProperty(http, "request", { writable: true });
    first.stop();
    const next = installGlobalProxy(config);
    next.stop();
    assert.equal(http.request, descriptor.value);
  } finally {
    Object.defineProperty(http, "request", descriptor);
    first.stop();
  }
});

test("stop preserves a newer HTTP method installed by another owner", () => {
  const previous = http.request;
  const handle = installProxyline({ mode: "managed", proxyUrl: "http://proxy.test" });
  const external = previous.bind(http);
  try {
    http.request = external;
    handle.stop();
    assert.equal(http.request, external);
  } finally {
    handle.stop();
    http.request = previous;
  }
});

test("CONNECT response reader preserves exact header limits and delimiter splits", () => {
  const head = Buffer.from("HTTP/1.1 200 OK\r\nX: ".padEnd(16_384 - 4, "x") + "\r\n\r\n");
  const tail = Buffer.from([0, 255, 13, 10]);
  for (const cut of [0, 1, head.length - 4, head.length - 3, head.length - 2, head.length - 1]) {
    const reader = new ConnectResponseReader();
    assert.equal(reader.read(head.subarray(0, cut)), undefined);
    assert.deepEqual(reader.read(Buffer.concat([head.subarray(cut), tail])), { statusLine: "HTTP/1.1 200 OK", tail });
  }
  const reader = new ConnectResponseReader();
  assert.equal(reader.read(head.subarray(0, -1)), undefined);
  assert.throws(() => reader.read(Buffer.from("x")), /exceeded/);
});

test("CONNECT framing preserves tunnel bytes for every pair of chunk boundaries", () => {
  const statusLine = "HTTP/1.1 204 Connected";
  const head = Buffer.from(statusLine + "\r\nX-Proxy: value\r\n\r\n");
  const payload = Buffer.from([0, 255, 13, 10, 13, 10, 1]);
  const wire = Buffer.concat([head, payload]);
  for (let first = 0; first <= wire.length; first++) {
    for (let second = first; second <= wire.length; second++) {
      const reader = new ConnectResponseReader();
      const tunnel: Buffer[] = [];
      let established = false;
      for (const chunk of [wire.subarray(0, first), wire.subarray(first, second), wire.subarray(second)]) {
        if (established) {
          tunnel.push(chunk);
        } else {
          const result = reader.read(chunk);
          if (result === undefined) continue;
          assert.equal(result.statusLine, statusLine);
          established = true;
          tunnel.push(result.tail);
        }
      }
      assert.equal(established, true);
      assert.deepEqual(Buffer.concat(tunnel), payload);
    }
  }
});

test("CONNECT accepts complete HTTP/1.x success codes", () => {
  for (const version of ["HTTP/1.0", "HTTP/1.1", "HTTP/2.0"]) {
    for (let code = 100; code < 1000; code++) {
      const status = version + " " + code;
      const success = version !== "HTTP/2.0" && code >= 200 && code < 300;
      assert.equal(isSuccessfulConnectStatus(status), success);
      assert.equal(isSuccessfulConnectStatus(status + " Connected"), success);
      assert.equal(isSuccessfulConnectStatus(status + "0"), false);
    }
  }
});

test("unreadable replacement callbacks preserve the existing installation", () => {
  const config = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  const h = installGlobalProxy(config);
  try {
    for (const key of ["onEvent", "bypassPolicy"]) {
      const options = Object.defineProperty({ ...config, ifActive: "replace" as const }, key, {
        get() { throw new Error("unreadable callback"); },
      });
      assert.throws(() => installGlobalProxy(options), /unreadable callback/);
      assert.equal(installGlobalProxy({ ...config, ifActive: "reuse-compatible" }), h);
    }
  } finally { h.stop(); }
});

test("compatible reuse sees the original Undici transport option values", () => {
  const config = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  let connectReads = 0, h2Reads = 0;
  const handle = installProxyline({
    ...config,
    undici: {
      get connect() {
        return { autoSelectFamily: ++connectReads === 1, autoSelectFamilyAttemptTimeout: 250 };
      },
      get allowH2() { return ++h2Reads === 1; },
    },
  });
  try {
    assert.equal(installProxyline({
      ...config, ifActive: "reuse-compatible",
      undici: { connect: { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 }, allowH2: true },
    }), handle);
    assert.deepEqual([connectReads, h2Reads], [1, 1]);
  } finally { handle.stop(); }
});

test("proxy trust is read once from the selected source", () => {
  let reads = 0;
  assert.equal(resolveProxyTlsCa({
    get ca() { return ++reads === 1 ? "first CA" : "changed CA"; },
    get caFile(): never { throw new Error("unused file path"); },
  }), "first CA");
  assert.equal(reads, 1);
  reads = 0;
  assert.equal(resolveProxyTlsCa({
    get caFile() { return ++reads === 1 ? "package.json" : "missing-proxyline-test-ca.pem"; },
  }), fs.readFileSync("package.json", "utf8"));
  assert.equal(reads, 1);
});

test("compatible reuse rejects an installation changed while reading options", () => {
  const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
  for (const replace of [false, true]) {
    const first = installProxyline(options);
    let next: ReturnType<typeof installProxyline> | undefined;
    try {
      assert.throws(() => installProxyline({
        ...options,
        ifActive: "reuse-compatible",
        get undici() {
          first.stop();
          if (replace) next = installProxyline({ ...options, proxyUrl: "http://other.test" });
          return {};
        },
      }), { code: "RUNTIME_ALREADY_ACTIVE" });
      if (next) assert.equal(installProxyline({
        ...options, proxyUrl: "http://other.test", ifActive: "reuse-compatible",
      }), next);
    } finally {
      next?.stop();
      first.stop();
    }
  }
});

test("nested proxy environments restore the outer value after a failure", () => {
  withProxyEnv({ HTTP_PROXY: "http://outer.test" }, () => {
    assert.throws(() => withProxyEnv({ http_proxy: "http://inner.test" }, () => {
      throw new Error("fixture failure");
    }), /fixture failure/);
    assert.equal(process.env.HTTP_PROXY, "http://outer.test");
  });
});

test("ambient installs ignore the managed bypass callback", () => {
  const config = {
    mode: "ambient" as const,
    get bypassPolicy(): never { throw new Error("managed policy read"); },
  };
  for (const env of [{}, { HTTP_PROXY: "http://proxy.test" }]) {
    withProxyEnv(env, () => {
      const handle = installGlobalProxy(config);
      try {
        const reused = installGlobalProxy(Object.assign(Object.create(config), { ifActive: "reuse-compatible" }));
        if (handle.active) assert.equal(reused, handle);
        else reused.stop();
      } finally { handle.stop(); }
    });
  }
});

test("installation reads routing and observer callbacks once", () => {
  let reads = 0;
  const h = installGlobalProxy({
    mode: "managed", proxyUrl: "http://proxy.test",
    get bypassPolicy() { reads++; return () => false; },
    get onEvent() { reads++; return () => {}; },
  });
  try { h.explain("https://origin.test"); } finally { h.stop(); }
  assert.equal(reads, 2);
});
