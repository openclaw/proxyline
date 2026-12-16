import assert from "node:assert/strict";
import { withProxyEnv } from "./support/proxy-env.js";
import { EventEmitter, getEventListeners, once } from "node:events";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { URL } from "node:url";
import test from "node:test";
import { Agent as UndiciAgent, Dispatcher, errors as undiciErrors, Pool as UndiciPool, fetch, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import WebSocket from "ws";
import { createWebSocketServer } from "./support/ws-server.js";
import {
  createAmbientNodeProxyAgent,
  installGlobalProxy,
  openProxyConnectTunnel,
  ProxylineError,
  ProxylineNodeProxyAgent,
} from "../src/index.js";
import { createNodeProxyAgent } from "../src/node-http.js";
import type { ProxyResolver } from "../src/types.js";
import { startProxyLab } from "./support/proxy-lab.js";
import { createProxyTestCertificate } from "./support/proxy-cert.js";

async function readHttp(url: string, agent?: http.Agent): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = http.get(url, agent ? { agent } : {}, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
  });
}

async function readHttpOptions(
  options: http.RequestOptions,
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = http.get(options, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
  });
}

async function readHttps(
  url: string,
  options: https.RequestOptions = {},
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = https.get(url, { ...options, timeout: options.timeout ?? 2_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request timed out for ${url}`));
    });
    req.on("error", reject);
  });
}

async function readHttpsOptions(
  options: https.RequestOptions,
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = https.get({ ...options, timeout: options.timeout ?? 2_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request timed out for ${String(options.host ?? options.hostname)}`));
    });
    req.on("error", reject);
  });
}

function pinnedProxyLookup(expectedHostname: string): net.LookupFunction {
  return (hostname, options, callback) => {
    assert.equal(hostname, expectedHostname);
    callback(null, options.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4);
  };
}

async function readProxyTunnel(socket: net.Socket, target: URL): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(2_000, () => socket.destroy(new Error("tunneled response timed out")));
    socket.on("data", (chunk: string) => { response += chunk; });
    socket.once("error", reject);
    socket.once("end", () => resolve(response));
    socket.write(`GET /allowed HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
  });
}

async function withConnectRecorder<T>(
  run: (proxyUrl: string, authorities: string[]) => Promise<T>,
  statusLine = "HTTP/1.1 403 Forbidden",
): Promise<T> {
  const authorities: string[] = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => {
    authorities.push(req.url ?? "");
    socket.end(statusLine + "\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${address.port}`, authorities);
  } finally {
    await new Promise<void>((resolve, reject) => {
      proxy.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

async function withStalledConnectProxy<T>(
  run: (proxyUrl: string, activeSockets: Set<Duplex>) => Promise<T>,
): Promise<T> {
  const proxyServer = http.createServer();
  const activeSockets = new Set<Duplex>();
  const allSockets = new Set<Duplex>();
  proxyServer.on("connect", (_req, socket) => {
    activeSockets.add(socket);
    allSockets.add(socket);
    socket.once("end", () => {
      activeSockets.delete(socket);
    });
    socket.once("close", () => {
      activeSockets.delete(socket);
      allSockets.delete(socket);
    });
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  const address = proxyServer.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${address.port}`, activeSockets);
  } finally {
    for (const socket of allSockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      proxyServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

async function withStalledTlsProxy<T>(
  run: (proxyUrl: string, activeSockets: Set<net.Socket>) => Promise<T>,
): Promise<T> {
  const activeSockets = new Set<net.Socket>();
  const proxyServer = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
    socket.resume();
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  const address = proxyServer.address() as AddressInfo;
  try {
    return await run(`https://127.0.0.1:${address.port}`, activeSockets);
  } finally {
    for (const socket of activeSockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      proxyServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

class FakeProxySocket extends Duplex {
  public override _read(): void {}

  public override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (chunk.toString("latin1").startsWith("CONNECT ")) {
      queueMicrotask(() => {
        this.emit("data", Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
      });
    }
    callback();
  }

  public setNoDelay(): this {
    return this;
  }

  public setKeepAlive(): this {
    return this;
  }

  public setTimeout(): this {
    return this;
  }
}

for (const transport of ["forward", "connect"] as const) {
  test(`already-aborted ${transport} requests preserve the caller's reason before routing`, async () => {
    const reason = new Error("caller cancelled");
    let resolutions = 0;
    const agent = createNodeProxyAgent({
      active: true,
      describeProxy: () => undefined,
      explain: () => { throw new Error("unused"); },
      getProxyForUrl: () => { resolutions++; return "http://127.0.0.1:1"; },
    }, undefined, transport === "forward" ? "http" : "https");
    try {
      const client = transport === "forward" ? http : https;
      const req = client.get(`${transport === "forward" ? "http" : "https"}://origin.test/`, {
        agent, signal: AbortSignal.abort(reason),
      });
      const errors: Error[] = [];
      req.on("error", error => errors.push(error));
      await new Promise<void>(resolve => req.once("close", resolve));
      assert.equal(errors.length, 1);
      assert.equal((errors[0] as NodeJS.ErrnoException).code, "ABORT_ERR");
      assert.equal(errors[0]?.cause, reason);
      assert.equal(resolutions, 0);
    } finally { agent.destroy(); }
  });

  test(`pending ${transport} requests preserve caller destruction errors`, { timeout: 10_000 }, async () => {
    const lab = await startProxyLab(
      transport === "forward" ? { secureProxy: true } : { secureTarget: true },
    );
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => lab.proxyUrl,
      getProxyForUrl: () => lab.proxyUrl,
      explain: () => { throw new Error("not used"); },
    };
    const agent = createNodeProxyAgent(resolver, lab.proxyCa, transport === "forward" ? "http" : "https");
    let request: http.ClientRequest | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const reason = Object.assign(new Error("synthetic caller cancellation"), { code: "SYNTHETIC_CANCEL" });
      const errors: Error[] = [];
      request = (transport === "forward" ? http : https).request(lab.targetUrl, {
        agent,
        ...(lab.targetCa ? { ca: lab.targetCa } : {}),
      });
      const activeRequest = request;
      const closed = new Promise<void>((resolve) => activeRequest.once("close", resolve));
      request.on("error", (error) => errors.push(error));
      request.destroy(reason);
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error("owned request did not close")), 5_000);
        }),
      ]);
      assert.equal(errors.length, 1);
      assert.equal(errors[0], reason);
      assert.equal(lab.events.length, 0);
    } finally {
      clearTimeout(watchdog);
      request?.destroy();
      agent.destroy();
      await lab.close();
    }
  });
}

test("ambient mode routes node:http through HTTP_PROXY", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const denied = await readHttp(`${lab.targetUrl}/denied`);

    assert.equal(denied.status, 403);
    assert.match(denied.body, /blocked by proxy lab/);
    assert.ok(
      lab.events.some(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode evaluates node:http proxy policy against the socket destination", async () => {
  const lab = await startProxyLab();
  const targetUrl = new URL(lab.targetUrl);
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    bypassPolicy: ({ url }) => new URL(url).hostname === "localhost",
  });
  try {
    const denied = await readHttpOptions({
      headers: { host: "localhost" },
      hostname: targetUrl.hostname,
      path: "/denied",
      port: targetUrl.port,
      protocol: "http:",
    });

    assert.equal(denied.status, 403);
    assert.match(denied.body, /blocked by proxy lab/);
    assert.ok(lab.events.some((event) => event.type === "deny" && event.url.endsWith("/denied")));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode preserves origin-form paths that start with double slash", async () => {
  const lab = await startProxyLab();
  const targetUrl = new URL(lab.targetUrl);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const response = await readHttpOptions({
      hostname: targetUrl.hostname,
      path: "//double",
      port: targetUrl.port,
      protocol: "http:",
    });

    assert.equal(response.status, 200);
    assert.ok(
      lab.events.some(
        (event) => event.type === "request" && event.url === `${lab.targetUrl}//double`,
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode preserves absolute-form HTTPS request paths on proxied node:http", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const response = await readHttpOptions({
      protocol: "http:",
      hostname: "api.example.test",
      path: "https://api.example.test/graphql",
    });

    assert.equal(response.status, 418);
    assert.equal(response.body, "observed absolute https proxy request\n");
    assert.ok(
      lab.events.some(
        (event) => event.type === "request" && event.url === "https://api.example.test/graphql",
      ),
    );
    assert.ok(
      !lab.events.some(
        (event) => event.type === "request" && event.url.includes("http://api.example.testhttps://"),
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode evaluates absolute-form node:http proxy policy against the socket destination", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    bypassPolicy: ({ url }) => new URL(url).hostname === "localhost",
  });
  try {
    const response = await readHttpOptions({
      hostname: "evil.example",
      path: "http://localhost/denied",
      protocol: "http:",
    });

    assert.equal(response.status, 403);
    assert.ok(lab.events.some((event) => event.type === "deny" && event.url === "http://localhost/denied"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode routes node:https through HTTPS_PROXY", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const proxy = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const allowed = await readHttps(`${lab.targetUrl}/allowed`, {
      ca: lab.targetCa,
    });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode uses port 443 for default-port node:https CONNECT targets", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const proxy = installGlobalProxy({ mode: "managed", proxyUrl });
    try {
      await assert.rejects(readHttps("https://example.test/allowed", { timeout: 1_000 }));
      assert.deepEqual(authorities, ["example.test:443"]);
    } finally {
      proxy.stop();
    }
  });
});

test("node helper agents route object-form HTTPS requests as secure endpoints", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          hostname: "example.test",
          path: "/allowed",
          timeout: 1_000,
        }),
      );
      assert.deepEqual(authorities, ["example.test:443"]);
    } finally {
      agent.destroy();
    }
  });
});

test("node CONNECT agents reject unsafe object-form HTTPS hosts before proxying", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          headers: { host: "safe.example" },
          hostname: "evil.example\r\nProxy-Authorization: injected",
          path: "/allowed",
          timeout: 1_000,
        }),
        (error: unknown) =>
          error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
      );
      assert.deepEqual(authorities, []);
    } finally {
      agent.destroy();
    }
  });
});

test("node CONNECT agents reject delimiter-truncated object-form HTTPS hosts", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          hostname: "evil.example/path",
          path: "/allowed",
          timeout: 1_000,
        }),
        (error: unknown) =>
          error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
      );
      assert.deepEqual(authorities, []);
    } finally {
      agent.destroy();
    }
  });
});

test("node CONNECT agents reject control-truncated object-form HTTPS hosts", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          hostname: "evil\thost.example",
          path: "/allowed",
          timeout: 1_000,
        }),
        (error: unknown) =>
          error instanceof ProxylineError && error.code === "INVALID_CONNECT_TARGET",
      );
      assert.deepEqual(authorities, []);
    } finally {
      agent.destroy();
    }
  });
});

test("node CONNECT agents encode object-form HTTPS Unicode hosts", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          hostname: "bücher.example",
          path: "/allowed",
          timeout: 1_000,
        }),
      );
      assert.deepEqual(authorities, ["xn--bcher-kva.example:443"]);
    } finally {
      agent.destroy();
    }
  });
});

test("node CONNECT agents ignore absolute-form paths for secure proxy decisions", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const seenUrls: string[] = [];
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: (url) => {
        seenUrls.push(url);
        return new URL(url).hostname === "bypass.example" ? "" : proxyUrl;
      },
    };
    const agent = createNodeProxyAgent(resolver, undefined, "https");
    try {
      await assert.rejects(
        readHttpsOptions({
          agent,
          hostname: "real.example",
          path: "https://bypass.example/secret",
          timeout: 1_000,
        }),
      );
      assert.equal(new URL(seenUrls[0] ?? "").hostname, "real.example");
      assert.deepEqual(authorities, ["real.example:443"]);
    } finally {
      agent.destroy();
    }
  });
});

test("node helper agents infer default HTTPS ports with a read-only zero stack trace limit", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    const descriptor = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")!;
    Object.defineProperty(Error, "stackTraceLimit", { ...descriptor, value: 0, writable: false });
    try {
      await assert.rejects(readHttps("https://example.test/allowed", { agent, timeout: 1_000 }));
      assert.deepEqual(authorities, ["example.test:443"]);
    } finally {
      Object.defineProperty(Error, "stackTraceLimit", descriptor);
      agent.destroy();
    }
  });
});

test("node helper agents infer default HTTPS ports with non-number stack trace limits", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    const errorConstructor = Error as unknown as { stackTraceLimit: unknown };
    const originalStackTraceLimit = errorConstructor.stackTraceLimit;
    errorConstructor.stackTraceLimit = undefined;
    try {
      await assert.rejects(readHttps("https://example.test/allowed", { agent, timeout: 1_000 }));
      assert.deepEqual(authorities, ["example.test:443"]);
    } finally {
      errorConstructor.stackTraceLimit = originalStackTraceLimit;
      agent.destroy();
    }
  });
});

test("node helper agents infer default HTTPS ports with custom stack formatters", async () => {
  await withConnectRecorder(async (proxyUrl, authorities) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined);
    const originalPrepareStackTrace = Error.prepareStackTrace;
    Error.prepareStackTrace = () => [];
    try {
      await assert.rejects(readHttps("https://example.test/allowed", { agent, timeout: 1_000 }));
      assert.deepEqual(authorities, ["example.test:443"]);
    } finally {
      Error.prepareStackTrace = originalPrepareStackTrace;
      agent.destroy();
    }
  });
});

test("managed mode times out stalled node:https CONNECT handshakes", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const proxy = installGlobalProxy({
      mode: "managed",
      proxyUrl,
    });
    try {
      await assert.rejects(readHttps("https://example.test/allowed", { timeout: 50 }), /timed out/);
      for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
    } finally {
      proxy.stop();
    }
  });
});

test("node CONNECT agent defaults omitted timeout to 30 seconds", async (t) => {
  const originalSetTimeout = globalThis.setTimeout;
  const observedTimeouts: number[] = [];
  t.mock.method(
    globalThis,
    "setTimeout",
    ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      observedTimeouts.push(delay ?? 0);
      return originalSetTimeout(callback, delay === 30_000 ? 20 : delay, ...args);
    }) as typeof setTimeout,
  );

  await withStalledConnectProxy(async (proxyUrl) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "https");
    try {
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const req = https.get("https://example.test/allowed", { agent }, () => {
            resolve();
          });
          req.on("error", reject);
        }),
        /timed out/,
      );
    } finally {
      agent.destroy();
    }
  });
  assert.ok(
    observedTimeouts.includes(30_000),
    `expected a 30s CONNECT timeout, got ${JSON.stringify(observedTimeouts)}`,
  );
});

test("managed mode honors req.setTimeout during stalled node:https CONNECT handshakes", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const proxy = installGlobalProxy({
      mode: "managed",
      proxyUrl,
    });
    try {
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const req = https.get("https://example.test/allowed", () => {
            resolve();
          });
          req.setTimeout(50, () => {
            req.destroy(new Error("late request timeout"));
          });
          req.on("error", reject);
        }),
        /timeout|timed out/,
      );
      for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
    } finally {
      proxy.stop();
    }
  });
});

test("node CONNECT agent clears pending timeouts when req.setTimeout disables them", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "https");
    const req = https.get("https://example.test/allowed", { agent, timeout: 50 }, () => {});
    let requestError: Error | undefined;
    req.on("error", (error) => {
      requestError = error;
    });
    try {
      req.setTimeout(0);
      for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 1);

      await new Promise((resolve) => setTimeout(resolve, 120));

      assert.equal(requestError, undefined);
      assert.equal(activeSockets.size, 1);
    } finally {
      req.destroy();
      agent.destroy();
    }
  });
});

test("a captured request wrapper refuses traffic after replacement", async () => {
  const lab = await startProxyLab();
  const original = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const get = http.get;
  const callerAgent = new http.Agent();
  const replacement = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl, ifActive: "replace" });
  try {
    assert.throws(() => get(lab.targetUrl + "/denied", { agent: callerAgent }), { code: "RUNTIME_STOPPED" });
    assert.equal(lab.events.length, 0);
    assert.equal((await readHttp(lab.targetUrl + "/denied", callerAgent)).status, 403);
  } finally { callerAgent.destroy(); replacement.stop(); original.stop(); await lab.close(); }
});

test("stopping an installation closes a stalled CONNECT from a patched HTTPS request", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const handle = installGlobalProxy({ mode: "managed", proxyUrl });
    const req = https.get("https://example.test/allowed");
    req.on("error", () => {});
    try {
      for (let attempt = 0; attempt < 50 && activeSockets.size === 0; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(activeSockets.size, 1);
      handle.stop();
      for (let attempt = 0; attempt < 50 && activeSockets.size > 0; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(activeSockets.size, 0);
    } finally { req.destroy(); handle.stop(); }
  });
});

test("node CONNECT agent destroys pending proxy sockets when the agent is destroyed", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "https");
    const req = https.get("https://example.test/allowed", { agent }, () => {});
    const requestClosed = new Promise<void>((resolve) => {
      req.once("error", () => resolve());
      req.once("close", () => resolve());
    });
    try {
      for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 1);

      agent.destroy();

      for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
      await requestClosed;
    } finally {
      req.destroy();
      agent.destroy();
    }
  });
});

test("node HTTP-forward agent destroys pending proxy sockets when the agent is destroyed", async () => {
  await withStalledTlsProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "http");
    const req = http.get("http://example.test/allowed", { agent }, () => {});
    const requestError = once(req, "error").then(([error]) => error as Error);
    try {
      for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 1);

      agent.destroy();

      const error = await Promise.race([
        requestError,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("request remained pending after agent destroy")), 500);
        }),
      ]);
      assert.match(error.message, /agent was destroyed/);
      for (let attempt = 0; attempt < 80 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
    } finally {
      req.destroy();
      agent.destroy();
    }
  });
});

test("node HTTP-forward agent defaults omitted timeout to 30 seconds", async (t) => {
  const originalSetTimeout = globalThis.setTimeout;
  const observedTimeouts: number[] = [];
  t.mock.method(
    globalThis,
    "setTimeout",
    ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      observedTimeouts.push(delay ?? 0);
      return originalSetTimeout(callback, delay === 30_000 ? 20 : delay, ...args);
    }) as typeof setTimeout,
  );

  await withStalledTlsProxy(async (proxyUrl) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "http");
    try {
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const req = http.get("http://example.test/allowed", { agent }, () => {
            resolve();
          });
          req.on("error", reject);
        }),
        /timed out/,
      );
    } finally {
      agent.destroy();
    }
  });
  assert.ok(
    observedTimeouts.includes(30_000),
    `expected a 30s HTTP-forward connect timeout, got ${JSON.stringify(observedTimeouts)}`,
  );
});

test("node HTTP-forward agent times out stalled proxy handshakes", async () => {
  await withStalledTlsProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "http");
    try {
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const req = http.get("http://example.test/allowed", { agent, timeout: 50 }, () => {
            resolve();
          });
          req.on("error", reject);
        }),
        /timed out/,
      );
      for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
    } finally {
      agent.destroy();
    }
  });
});

test("node HTTP-forward agent honors req.setTimeout during stalled proxy handshakes", async () => {
  await withStalledTlsProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "http");
    try {
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const req = http.get("http://example.test/allowed", { agent }, () => {
            resolve();
          });
          req.setTimeout(50, () => {
            req.destroy(new Error("late request timeout"));
          });
          req.on("error", reject);
        }),
        /timeout|timed out/,
      );
      for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 0);
    } finally {
      agent.destroy();
    }
  });
});

test("node HTTP-forward agent clears pending timeouts when req.setTimeout disables them", async () => {
  await withStalledTlsProxy(async (proxyUrl, activeSockets) => {
    const resolver: ProxyResolver = {
      active: true,
      describeProxy: () => proxyUrl,
      explain: () => {
        throw new Error("not used");
      },
      getProxyForUrl: () => proxyUrl,
    };
    const agent = createNodeProxyAgent(resolver, undefined, "http");
    const req = http.get("http://example.test/allowed", { agent, timeout: 50 }, () => {});
    let requestError: Error | undefined;
    req.on("error", (error) => {
      requestError = error;
    });
    try {
      req.setTimeout(0);
      for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(activeSockets.size, 1);

      await new Promise((resolve) => setTimeout(resolve, 120));

      assert.equal(requestError, undefined);
      assert.equal(activeSockets.size, 1);
    } finally {
      req.destroy();
      agent.destroy();
    }
  });
});

test("node HTTP-forward helper agents cancel pending sockets when the request is aborted", async () => {
  await withStalledTlsProxy(async (proxyUrl, activeSockets) => {
    const originalHttpGet = http.get;
    const handle = installGlobalProxy({ mode: "managed", proxyUrl });
    const helperAgent = handle.createNodeAgent();
    const ambientAgent = withProxyEnv({ HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl }, () =>
      createAmbientNodeProxyAgent({ protocol: "http" }),
    );
    assert.ok(ambientAgent);

    const assertAbortCancelsPendingSocket = async (agent: http.Agent): Promise<void> => {
      const req = originalHttpGet("http://example.test/allowed", { agent }, () => {});
      const requestClosed = new Promise<void>((resolve) => {
        req.once("error", () => resolve());
        req.once("close", () => resolve());
      });
      try {
        for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(activeSockets.size, 1);

        req.destroy();

        await Promise.race([
          requestClosed,
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error("request remained pending after abort")), 500);
          }),
        ]);
        for (let attempt = 0; attempt < 80 && activeSockets.size > 0; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(activeSockets.size, 0);
      } finally {
        req.destroy();
      }
    };

    try {
      await assertAbortCancelsPendingSocket(helperAgent);
      await assertAbortCancelsPendingSocket(ambientAgent);
    } finally {
      helperAgent.destroy();
      ambientAgent.destroy();
      handle.stop();
    }
  });
});

for (const [protocol, action] of [["http", "timeout"], ["https", "timeout"], ["http", "destroy"], ["https", "destroy"]] as const) {
  test(`node ${protocol} proxy ${action} follows the request selected from the pool`, { timeout: 10_000 }, async () => {
    const certificate = await createProxyTestCertificate({ dnsNames: ["a.test", "b.test"] });
    const secureContext = tls.createSecureContext({ key: certificate.privateKey, cert: certificate.certificate });
    const sockets = new Set<net.Socket>();
    let connections = 0;
    let firstTls: tls.TLSSocket | undefined;
    const proxy = net.createServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      if (connections !== 1) {
        socket.resume();
        return;
      }
      const acceptTls = (): void => {
        firstTls = new tls.TLSSocket(socket, { isServer: true, secureContext });
        firstTls.on("error", () => {});
        firstTls.on("data", () => {});
      };
      if (protocol === "https") {
        socket.once("data", () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          acceptTls();
        });
      } else {
        acceptTls();
      }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyUrl = `${protocol === "http" ? "https" : "http"}://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const agent = withProxyEnv({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl }, () =>
      createAmbientNodeProxyAgent({ protocol, proxyTls: { ca: certificate.certificate } }),
    );
    assert.ok(agent);
    Object.assign(agent.options, { maxSockets: 1, maxTotalSockets: 1, keepAlive: false });
    const requests: http.ClientRequest[] = [];
    const send = (host: string) => {
      const req = (protocol === "http" ? http : https).get(`${protocol}://${host}/allowed`, {
        agent, timeout: 0, ca: certificate.certificate,
      });
      const result = { req, error: undefined as Error | undefined, timeouts: 0 };
      req.on("error", (error) => { result.error = error; });
      req.on("timeout", () => { result.timeouts += 1; });
      requests.push(req);
      return result;
    };
    try {
      const first = send("a.test");
      await once(first.req, "socket");
      const older = send("b.test");
      const selected = send("a.test");
      const selectedError = (): Error | undefined => selected.error;
      // Releasing A's socket selects A2 ahead of the older B request.
      assert.ok(firstTls);
      firstTls.destroy();
      for (let attempt = 0; attempt < 100 && connections < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(connections, 2);
      if (action === "destroy") older.req.destroy();
      else older.req.setTimeout(50);
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(older.timeouts, 0);
      assert.equal(selected.error, undefined);
      assert.equal(sockets.size, 1);

      if (action === "destroy") selected.req.destroy();
      else selected.req.setTimeout(50);
      for (let attempt = 0; attempt < 100 && selectedError() === undefined; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.match(selectedError()?.message ?? "", action === "timeout" ? /timed out/ : /request closed/);
      assert.equal(selected.timeouts, action === "timeout" ? 1 : 0);
      assert.equal(older.timeouts, 0);
    } finally {
      for (const req of requests) req.destroy();
      agent.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await certificate.cleanup();
    }
  });
}

test("node CONNECT agent separates pooled sockets by destination TLS policy", { timeout: 10_000 }, async () => {
  const lab = await startProxyLab({ secureTarget: true });
  const agent = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    createAmbientNodeProxyAgent({ protocol: "https" }),
  );
  assert.ok(agent);
  Object.assign(agent.options, { keepAlive: true, maxSockets: 1 });
  Object.assign(agent, { keepAlive: true });
  try {
    const url = `${lab.targetUrl}/allowed`;
    const trusted = { agent, ca: lab.targetCa };
    assert.equal((await readHttps(url, trusted)).status, 200);
    assert.equal((await readHttps(url, trusted)).status, 200);
    assert.equal(lab.events.filter((event) => event.type === "connect").length, 1);

    await assert.rejects(readHttps(url, { agent }), /self-signed certificate/);
    assert.equal(lab.events.filter((event) => event.type === "connect").length, 2);

    assert.equal((await readHttps(url, trusted)).status, 200);
    assert.equal(lab.events.filter((event) => event.type === "connect").length, 2);
  } finally {
    agent.destroy();
    await lab.close();
  }
});

test("node CONNECT agent fails requests when destination TLS closes during handshake", async () => {
  const netMutable = net as unknown as { connect: (...args: unknown[]) => net.Socket };
  const tlsMutable = tls as unknown as { connect: (...args: unknown[]) => tls.TLSSocket };
  const originalNetConnect = netMutable.connect;
  const originalTlsConnect = tlsMutable.connect;
  let tlsSocket: FakeProxySocket | undefined;
  const resolver: ProxyResolver = {
    active: true,
    describeProxy: () => "http://proxy.example:8080/",
    explain: () => {
      throw new Error("not used");
    },
    getProxyForUrl: () => "http://proxy.example:8080/",
  };
  const agent = createNodeProxyAgent(resolver, undefined, "https");
  try {
    netMutable.connect = () => {
      const proxySocket = new FakeProxySocket();
      queueMicrotask(() => proxySocket.emit("connect"));
      return proxySocket as unknown as net.Socket;
    };
    tlsMutable.connect = () => {
      tlsSocket = new FakeProxySocket();
      return tlsSocket as unknown as tls.TLSSocket;
    };

    const requestError = new Promise<Error>((resolve) => {
      const req = https.get("https://example.test/", { agent }, () => {});
      req.once("error", resolve);
    });
    for (let attempt = 0; attempt < 20 && tlsSocket === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(tlsSocket);

    agent.destroy();

    await assert.rejects(
      Promise.race([
        requestError.then((error) => {
          throw error;
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]),
      /destination TLS socket closed/,
    );
  } finally {
    netMutable.connect = originalNetConnect;
    tlsMutable.connect = originalTlsConnect;
    agent.destroy();
  }
});

test("node CONNECT agent reports invalid destination TLS options as a request error", { timeout: 5_000 }, async () => {
  const lab = await startProxyLab({ secureTarget: true });
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    await assert.rejects(
      readHttps(lab.targetUrl, { ciphers: "not-a-real-cipher" }),
      { code: "ERR_SSL_NO_CIPHER_MATCH" },
    );
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("node CONNECT agent detaches its parser before destination TLS", async () => {
  const netMutable = net as unknown as { connect: (...args: unknown[]) => net.Socket };
  const tlsMutable = tls as unknown as { connect: (...args: unknown[]) => tls.TLSSocket };
  const originalNetConnect = netMutable.connect;
  const originalTlsConnect = tlsMutable.connect;
  let proxySocket: FakeProxySocket | undefined;
  let tlsConnects = 0;
  const resolver: ProxyResolver = {
    active: true,
    describeProxy: () => "http://proxy.example:8080/",
    explain: () => {
      throw new Error("not used");
    },
    getProxyForUrl: () => "http://proxy.example:8080/",
  };
  const agent = createNodeProxyAgent(resolver, undefined, "https");
  try {
    netMutable.connect = () => {
      proxySocket = new FakeProxySocket();
      queueMicrotask(() => proxySocket?.emit("connect"));
      return proxySocket as unknown as net.Socket;
    };
    tlsMutable.connect = (...args: unknown[]) => {
      tlsConnects += 1;
      const callback = args.find((arg): arg is () => void => typeof arg === "function");
      const socket = new FakeProxySocket() as unknown as tls.TLSSocket;
      queueMicrotask(() => {
        socket.emit("secureConnect");
        callback?.();
      });
      return socket;
    };

    await new Promise<void>((resolve, reject) => {
      const req = https.get("https://example.test/", { agent, timeout: 1_000 }, () => {});
      req.on("error", reject);
      req.on("socket", () => {
        proxySocket?.emit("data", Buffer.from("encrypted target bytes"));
        setImmediate(() => {
          try {
            assert.equal(tlsConnects, 1);
            req.destroy();
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    });
  } finally {
    netMutable.connect = originalNetConnect;
    tlsMutable.connect = originalTlsConnect;
    agent.destroy();
  }
});

for (const surface of ["raw", "node-https"] as const) {
  test(`a TLS proxy half-close during ${surface} CONNECT stays a request error`, async () => {
    const peer = net.createServer((socket) => {
      socket.resume();
      socket.end();
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const proxyUrl = `https://127.0.0.1:${(peer.address() as AddressInfo).port}`;
    const agent = withProxyEnv({ HTTPS_PROXY: proxyUrl }, () => createAmbientNodeProxyAgent());
    try {
      assert.ok(agent);
      const connect = surface === "raw"
        ? openProxyConnectTunnel({ proxyUrl, targetHost: "example.test", targetPort: 443 })
        : readHttps("https://example.test/", { agent });
      await assert.rejects(connect);
      // Allow the TLS socket's queued pre-handshake reset to be delivered.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      agent?.destroy();
      await new Promise<void>((resolve) => peer.close(() => resolve()));
    }
  });
}

test("ambient Node proxy helper trusts HTTPS proxy endpoints with scoped proxy TLS", async () => {
  const lab = await startProxyLab({ secureProxy: true, secureTarget: true });
  const proxyCa = lab.proxyCa;
  const targetCa = lab.targetCa;
  assert.ok(proxyCa);
  assert.ok(targetCa);
  const agent = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    createAmbientNodeProxyAgent({
      protocol: "https",
      proxyTls: { ca: proxyCa },
    }),
  );
  try {
    assert.ok(agent);
    const allowed = await readHttps(`${lab.targetUrl}/allowed`, {
      agent,
      ca: targetCa,
    });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    agent?.destroy();
    await lab.close();
  }
});

for (const protocol of ["http", "https"] as const) {
  test(`proxy connection controls pin proxy DNS and retain cached ${protocol} options`, { timeout: 15_000 }, async () => {
    const lab = await startProxyLab({ secureTarget: protocol === "https" });
    const proxyUrl = new URL(lab.proxyUrl);
    proxyUrl.hostname = "pinned-proxy.invalid";
    const controls = { lookup: pinnedProxyLookup(proxyUrl.hostname) };
    const resolvedProxies: string[] = [];
    const agent = withProxyEnv({ HTTP_PROXY: proxyUrl.href, HTTPS_PROXY: proxyUrl.href }, () =>
      createAmbientNodeProxyAgent({
        protocol,
        resolveProxyConnectOptions: (selectedProxy: string) => {
          resolvedProxies.push(selectedProxy);
          return controls;
        },
      }),
    );
    try {
      assert.ok(agent);
      const read = () => protocol === "https"
        ? readHttps(`${lab.targetUrl}/allowed`, { agent, ca: lab.targetCa })
        : readHttp(`${lab.targetUrl}/allowed`, agent);
      assert.deepEqual(await read(), { status: 200, body: "allowed via target\n" });
      controls.lookup = () => { throw new Error("returned proxy options were mutated"); };
      assert.deepEqual(await read(), { status: 200, body: "allowed via target\n" });
      assert.deepEqual(resolvedProxies, [proxyUrl.href]);
      assert.equal(lab.events.filter((event) => event.type === (protocol === "https" ? "connect" : "request")).length, 2);
    } finally {
      agent?.destroy();
      await lab.close();
    }
  });
}

for (const secureProxy of [false, true]) {
  test(`ambient helper reads only applicable controls for a ${secureProxy ? "TLS" : "plain"} proxy`, async () => {
    const lab = await startProxyLab({ secureProxy });
    let caReads = 0;
    const controls = {
      get ca() {
        assert.ok(secureProxy, "a plain proxy read the TLS trust control");
        caReads++;
        return lab.proxyCa;
      },
      get path(): never { throw new Error("read an unsupported proxy control"); },
    };
    const agent = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
      createAmbientNodeProxyAgent({ protocol: "http", resolveProxyConnectOptions: () => controls }),
    );
    try {
      assert.ok(agent);
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await readHttp(`${lab.targetUrl}/allowed`, agent), { status: 200, body: "allowed via target\n" });
      }
      assert.equal(caReads, secureProxy ? 1 : 0);
      assert.equal(lab.events.filter(event => event.type === "request").length, 2);
    } finally {
      agent?.destroy();
      await lab.close();
    }
  });
}

test("proxy connection controls keep two proxy policies separate in one cached agent", { timeout: 15_000 }, async () => {
  const forward = await startProxyLab({
    secureProxy: true,
    proxyHost: "127.0.0.1",
    proxyCertificateNames: { dnsNames: ["forward-proxy.invalid"], ipAddresses: [] },
  });
  try {
    const tunnel = await startProxyLab({
      secureProxy: true,
      proxyHost: "127.0.0.1",
      proxyCertificateNames: { dnsNames: ["tunnel-proxy.invalid"], ipAddresses: [] },
      secureTarget: true,
    });
    const forwardUrl = new URL(forward.proxyUrl);
    forwardUrl.hostname = "forward-proxy.invalid";
    const tunnelUrl = new URL(tunnel.proxyUrl);
    tunnelUrl.hostname = "tunnel-proxy.invalid";
    const forwardControls = { lookup: pinnedProxyLookup(forwardUrl.hostname), ca: forward.proxyCa, rejectUnauthorized: true };
    const tunnelControls = { lookup: pinnedProxyLookup(tunnelUrl.hostname), ca: tunnel.proxyCa, rejectUnauthorized: true };
    const resolvedProxies: string[] = [];
    const agent = withProxyEnv({ HTTP_PROXY: forwardUrl.href, HTTPS_PROXY: tunnelUrl.href }, () =>
      createAmbientNodeProxyAgent({
        resolveProxyConnectOptions: (selectedProxy: string) => {
          resolvedProxies.push(selectedProxy);
          if (selectedProxy === forwardUrl.href) return forwardControls;
          assert.equal(selectedProxy, tunnelUrl.href);
          return tunnelControls;
        },
      }),
    );
    try {
      assert.ok(agent);
      const expected = { status: 200, body: "allowed via target\n" };
      assert.deepEqual(await readHttp(`${forward.targetUrl}/allowed`, agent), expected);
      assert.deepEqual(await readHttps(`${tunnel.targetUrl}/allowed`, { agent, ca: tunnel.targetCa }), expected);
      forwardControls.ca = tunnel.proxyCa;
      tunnelControls.ca = forward.proxyCa;
      assert.deepEqual(await readHttps(`${tunnel.targetUrl}/allowed`, { agent, ca: tunnel.targetCa }), expected);
      assert.deepEqual(await readHttp(`${forward.targetUrl}/allowed`, agent), expected);
      assert.deepEqual(resolvedProxies, [forwardUrl.href, tunnelUrl.href]);
      assert.equal(forward.events.filter((event) => event.type === "request").length, 2);
      assert.equal(tunnel.events.filter((event) => event.type === "connect").length, 2);
    } finally {
      agent?.destroy();
      await tunnel.close();
    }
  } finally {
    await forward.close();
  }
});

test("proxy lab releases its target when the proxy cannot bind", async (t) => {
  const failure = new Error("proxy bind failed");
  const targets: net.Server[] = [];
  const listen = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, "listen", function (this: net.Server, ...args: unknown[]) {
    if (args[1] === "::1") {
      queueMicrotask(() => this.emit("error", failure));
      return this;
    }
    targets.push(this);
    return Reflect.apply(listen, this, args);
  });
  try {
    await assert.rejects(startProxyLab({ proxyHost: "::1" }), error => error === failure);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.listening, false);
  } finally {
    for (const target of targets) {
      if (target.listening) await new Promise<void>(resolve => target.close(() => resolve()));
    }
  }
});

for (const proxyHost of ["127.0.0.1", "::1"] as const) {
  test(`raw CONNECT uses literal proxy address ${proxyHost} without invoking lookup`, { timeout: 20_000 }, async (t) => {
    for (const secureProxy of [false, true]) {
      let lab: Awaited<ReturnType<typeof startProxyLab>>;
      try {
        lab = await startProxyLab({ proxyHost, secureProxy });
      } catch (error) {
        if (proxyHost === "::1" && error instanceof Error && "address" in error && error.address === proxyHost &&
            "code" in error && (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")) {
          t.skip("IPv6 loopback unavailable");
          return;
        }
        throw error;
      }
      try {
        const target = new URL(lab.targetUrl);
        const lookups: string[] = [];
        const socket = await openProxyConnectTunnel({
          proxyUrl: lab.proxyUrl,
          proxyConnect: {
            ...(lab.proxyCa === undefined ? {} : { ca: lab.proxyCa }),
            lookup(hostname) {
              lookups.push(hostname);
              throw new Error("unexpected lookup for a literal proxy address");
            },
          },
          targetHost: target.hostname,
          targetPort: Number(target.port),
          timeoutMs: 2_000,
        });
        try {
          assert.deepEqual(lookups, []);
          assert.equal(socket.remoteAddress, proxyHost);
          assert.deepEqual(lab.events.filter(event => event.type === "connect").map(event => event.authority), [target.host]);
        } finally {
          socket.destroy();
        }
      } finally {
        await lab.close();
      }
    }
  });
}

test("proxy connection controls pin raw tunnel DNS without accepting routing overrides", { timeout: 15_000 }, async () => {
  const lab = await startProxyLab();
  const proxyUrl = new URL(lab.proxyUrl);
  proxyUrl.hostname = "pinned-proxy.invalid";
  const target = new URL(lab.targetUrl);
  const controls = {
    lookup: pinnedProxyLookup(proxyUrl.hostname),
    host: "wrong-proxy.invalid",
    hostname: "wrong-proxy.invalid",
    port: 1,
    path: "/not-a-proxy-socket",
  };
  try {
    const socket = await openProxyConnectTunnel({
      proxyUrl,
      proxyConnect: controls,
      targetHost: target.hostname,
      targetPort: Number(target.port),
      timeoutMs: 2_000,
    });
    try {
      const response = await readProxyTunnel(socket, target);
      assert.match(response, /^HTTP\/1\.1 200 OK/m);
      assert.match(response, /allowed via target/);
      assert.ok(lab.events.some((event) => event.type === "connect" && event.authority === target.host));
    } finally {
      socket.destroy();
    }
  } finally {
    await lab.close();
  }
});

for (const scenario of [
  { name: "preserve the disabled Node default when verification is omitted", env: "0", rejectUnauthorized: undefined, allowed: true },
  { name: "honor explicit verification over the disabled Node default", env: "0", rejectUnauthorized: true, allowed: false },
  { name: "honor explicitly disabled verification over the Node default", env: undefined, rejectUnauthorized: false, allowed: true },
  { name: "preserve the secure Node default when verification is omitted", env: undefined, rejectUnauthorized: undefined, allowed: false },
] as const) {
  test(`proxy connection controls ${scenario.name}`, { timeout: 15_000 }, async () => {
    const lab = await startProxyLab({ secureProxy: true });
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    const agent = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
      createAmbientNodeProxyAgent({
        protocol: "http",
        resolveProxyConnectOptions: () => scenario.rejectUnauthorized === undefined
          ? {}
          : { rejectUnauthorized: scenario.rejectUnauthorized },
      }),
    );
    try {
      if (scenario.env === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = scenario.env;
      assert.ok(agent);
      const response = readHttp(`${lab.targetUrl}/allowed`, agent);
      if (scenario.allowed) {
        assert.deepEqual(await response, { status: 200, body: "allowed via target\n" });
      } else {
        await assert.rejects(response, /self.signed certificate|unable to verify/i);
      }
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      agent?.destroy();
      await lab.close();
    }
  });
}

for (const transport of ["http", "https", "raw"] as const) {
  test(`proxy connection controls preserve proxy mTLS, SNI, and URL routing for ${transport}`, { timeout: 15_000 }, async () => {
    const passphrase = "proxyline synthetic client key";
    const client = await createProxyTestCertificate({ extendedKeyUsage: "clientAuth", passphrase });
    try {
      const lab = await startProxyLab({
        secureProxy: true,
        proxyHost: "127.0.0.1",
        proxyClientCa: client.certificate,
        proxyCertificateNames: { dnsNames: ["proxy-identity.example"], ipAddresses: [] },
        secureTarget: transport === "https",
      });
      const proxyUrl = new URL(lab.proxyUrl);
      proxyUrl.hostname = "pinned-proxy.invalid";
      assert.ok(lab.proxyCa);
      const controls = {
        lookup: pinnedProxyLookup(proxyUrl.hostname),
        ca: lab.proxyCa,
        cert: client.certificate,
        key: client.privateKey,
        passphrase,
        servername: "proxy-identity.example",
        host: "wrong-proxy.invalid",
        hostname: "wrong-proxy.invalid",
        port: 1,
        path: "/not-a-proxy-socket",
        ALPNProtocols: ["h2"],
      };
      let agent: ReturnType<typeof createAmbientNodeProxyAgent>;
      try {
        if (transport === "raw") {
          const target = new URL(lab.targetUrl);
          const socket = await openProxyConnectTunnel({
            proxyUrl,
            proxyConnect: controls,
            targetHost: target.hostname,
            targetPort: Number(target.port),
            timeoutMs: 2_000,
          });
          try {
            assert.ok(socket instanceof tls.TLSSocket);
            assert.equal(socket.authorized, true);
            assert.equal(socket.alpnProtocol, "http/1.1");
            assert.match(await readProxyTunnel(socket, target), /allowed via target/);
          } finally {
            socket.destroy();
          }
        } else {
          agent = withProxyEnv({ HTTP_PROXY: proxyUrl.href, HTTPS_PROXY: proxyUrl.href }, () =>
            createAmbientNodeProxyAgent({
              protocol: transport,
              resolveProxyConnectOptions: (selectedProxy: string) => {
                assert.equal(selectedProxy, proxyUrl.href);
                return controls;
              },
            }),
          );
          assert.ok(agent);
          const response = transport === "https"
            ? await readHttps(`${lab.targetUrl}/allowed`, { agent, ca: lab.targetCa })
            : await readHttp(`${lab.targetUrl}/allowed`, agent);
          assert.deepEqual(response, { status: 200, body: "allowed via target\n" });
        }
        assert.ok(lab.events.some((event) => event.type === "proxy_sni" && event.servername === "proxy-identity.example"));
      } finally {
        agent?.destroy();
        await lab.close();
      }
    } finally {
      await client.cleanup();
    }
  });
}

test("ambient Node proxy helper routes HTTP callers even when probing HTTPS by default", async () => {
  const lab = await startProxyLab();
  const agent = withProxyEnv(
    {
      HTTP_PROXY: lab.proxyUrl,
      HTTPS_PROXY: "http://127.0.0.1:9",
    },
    () => createAmbientNodeProxyAgent(),
  );
  try {
    assert.ok(agent);
    const denied = await readHttp(`${lab.targetUrl}/denied`, agent);

    assert.equal(denied.status, 403);
    assert.match(denied.body, /blocked by proxy lab/);
    assert.ok(lab.events.some((event) => event.type === "deny"));
  } finally {
    agent?.destroy();
    await lab.close();
  }
});

test("ambient mode defaults bare HTTPS_PROXY endpoints to HTTP proxy URLs", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const bareProxyEndpoint = new URL(lab.proxyUrl).host;
  const proxy = withProxyEnv({ HTTPS_PROXY: bareProxyEndpoint }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const allowed = await readHttps(`${lab.targetUrl}/allowed`, {
      ca: lab.targetCa,
    });
    const decision = proxy.explain(`${lab.targetUrl}/allowed`, { surface: "node-https" });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.equal(decision.kind, "proxied");
    assert.equal(decision.proxyUrl, lab.proxyUrl + "/");
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode parses host-header ports for node:https CONNECT targets", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const target = new URL(lab.targetUrl);
  const proxy = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const allowed = await readHttpsOptions({
      protocol: "https:",
      host: target.host,
      path: "/allowed",
      ca: lab.targetCa,
    });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(lab.events.some((event) => event.type === "connect" && event.authority === target.host));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode validates HTTPS destination TLS against the target host behind a localhost proxy", async () => {
  const lab = await startProxyLab({
    proxyHost: "127.0.0.1",
    secureTarget: true,
    targetHost: "localhost",
    targetCertificateNames: { dnsNames: ["localhost"], ipAddresses: [] },
  });
  assert.ok(lab.targetCa);
  const proxy = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const allowed = await readHttps(`${lab.targetUrl}/allowed`, {
      ca: lab.targetCa,
    });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode honors lower-case proxy env variables", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ http_proxy: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const denied = await readHttp(`${lab.targetUrl}/denied`);

    assert.equal(denied.status, 403);
    assert.ok(lab.events.some((event) => event.type === "deny"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("forwarded Undici requests inherit pool timeouts and honor per-request overrides", async () => {
  const peer = http.createServer((req, res) => {
    const body = new URL(req.url!).pathname === "/body";
    if (body) {
      res.writeHead(200, { "content-length": "2" });
      res.write("a");
    }
    const timer = setTimeout(() => res.end(body ? "b" : "ok"), 2100);
    res.once("close", () => clearTimeout(timer));
  });
  peer.on("connect", (_req, socket) => {
    const timer = setTimeout(() => socket.end("HTTP/1.1 503 Busy\r\nContent-Length: 0\r\n\r\n"), 2100);
    socket.once("close", () => clearTimeout(timer));
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: `http://127.0.0.1:${(peer.address() as AddressInfo).port}`,
    undici: { headersTimeout: 100, bodyTimeout: 100 },
  });
  const owned = proxy.createUndiciDispatcher();
  const read = async (dispatcher: Dispatcher, path: string, overrides: Partial<Dispatcher.RequestOptions> = {}) => {
    const reply = await dispatcher.request({ origin: "http://destination.test", method: "GET", path, ...overrides });
    return reply.body.text();
  };
  try {
    await Promise.all([
      assert.rejects(read(owned, "/headers"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
      assert.rejects(read(getGlobalDispatcher(), "/body"), { code: "UND_ERR_BODY_TIMEOUT" }),
      read(owned, "/headers", { headersTimeout: 0 }).then(text => assert.equal(text, "ok")),
      read(owned, "/body", { bodyTimeout: 0 }).then(text => assert.equal(text, "ab")),
      assert.rejects(read(owned, "/secure", { origin: "https://destination.test", headersTimeout: 0 }), /503/),
    ]);
  } finally {
    await owned.destroy();
    proxy.stop();
    peer.closeAllConnections();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("Undici uses the configured address family options when dialing a proxy", async (t) => {
  const plain = t.mock.method(net, "connect");
  const secure = t.mock.method(tls, "connect");
  for (const secureProxy of [false, true]) {
    const lab = await startProxyLab({ secureProxy });
    const proxy = installGlobalProxy({
      mode: "managed",
      proxyUrl: lab.proxyUrl,
      ...(lab.proxyCa !== undefined ? { proxyTls: { ca: lab.proxyCa } } : {}),
      undici: { connect: { autoSelectFamily: false, autoSelectFamilyAttemptTimeout: 137 } },
    });
    const dispatcher = proxy.createUndiciDispatcher();
    try {
      const url = new URL("/allowed", lab.targetUrl);
      const dial = secureProxy ? secure : plain;
      const callsBefore = dial.mock.callCount();
      const globalResponse = await globalThis.fetch(url);
      assert.equal(await globalResponse.text(), "allowed via target\n");
      const response = await dispatcher.request({ origin: url.origin, method: "GET", path: url.pathname });
      assert.equal(await response.body.text(), "allowed via target\n");
      const port = Number(new URL(lab.proxyUrl).port);
      const connections = dial.mock.calls.slice(callsBefore)
        .map((call): unknown => call.arguments[0])
        .filter((options): options is net.TcpNetConnectOpts =>
          typeof options === "object" && options !== null && "port" in options && Number(options.port) === port);
      assert.ok(connections.length >= 2);
      for (const options of connections) {
        assert.equal(options.autoSelectFamily, false);
        assert.equal(options.autoSelectFamilyAttemptTimeout, 137);
      }
    } finally {
      await dispatcher.destroy();
      proxy.stop();
      await lab.close();
    }
  }
});

test("ambient mode routes undici fetch and helper-created agents through the same env proxy", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  const helperAgent = proxy.createNodeAgent();
  try {
    const fetchResponse = await fetch(`${lab.targetUrl}/denied`);
    const helperResponse = await readHttp(`${lab.targetUrl}/denied`, helperAgent);

    assert.equal(fetchResponse.status, 403);
    assert.match(await fetchResponse.text(), /blocked by proxy lab/);
    assert.equal(helperResponse.status, 403);
    assert.ok(
      lab.events.filter(
        (event) =>
          event.type === "deny" ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ).length >= 2,
    );
  } finally {
    helperAgent.destroy();
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode routes global fetch through the same env proxy", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const fetchResponse = await globalThis.fetch(`${lab.targetUrl}/denied`);

    assert.equal(fetchResponse.status, 403);
    assert.match(await fetchResponse.text(), /blocked by proxy lab/);
    assert.ok(
      lab.events.some(
        (event) =>
          event.type === "deny" ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("destroy closes every child created by a reentrant proxy-options resolver", async () => {
  const paths: string[] = [];
  const peer = http.createServer((req) => {
    paths.push(new URL(req.url!).pathname);
    if (paths.length === 3) peer.emit("all-routed");
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const proxy = `http://proxy.test:${(peer.address() as AddressInfo).port}`;
  const lookups: number[] = [];
  const requests: http.ClientRequest[] = [];
  let resolutions = 0;
  let agent: ProxylineNodeProxyAgent;
  const submit = (path: string) => {
    const req = http.get(`http://origin.example/${path}`, { agent });
    req.on("error", () => {});
    requests.push(req);
  };
  agent = new ProxylineNodeProxyAgent({
    getProxyForUrl: () => proxy,
    resolveProxyConnectOptions() {
      const generation = ++resolutions;
      if (generation === 1) submit("nested");
      return {
        lookup(hostname, options, callback) {
          lookups.push(generation);
          pinnedProxyLookup("proxy.test")(hostname, options, callback);
        },
      };
    },
  });
  try {
    submit("outer");
    submit("cached");
    await once(peer, "all-routed", { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(paths.sort(), ["/cached", "/nested", "/outer"]);
    assert.deepEqual(lookups.sort(), [1, 1, 2]);
    agent.destroy();
    assert.deepEqual(requests.map(req => req.socket?.destroyed), [true, true, true]);
  } finally {
    for (const req of requests) req.destroy();
    agent.destroy();
    peer.closeAllConnections();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("ambient mode does not reuse a destroyed helper undici dispatcher", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  const dispatcher = proxy.createUndiciDispatcher();
  try {
    await dispatcher.destroy();

    await assert.rejects(fetch(`${lab.targetUrl}/denied`, { dispatcher }));
    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode routes undici HTTPS fetch through HTTPS_PROXY", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    await assert.rejects(fetch("https://127.0.0.1:65000/denied"));

    assert.ok(
      lab.events.some(
        (event) => event.type === "deny_connect" && event.authority === "127.0.0.1:65000",
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode routes undici HTTPS fetch through ALL_PROXY fallback", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ ALL_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    await assert.rejects(fetch("https://127.0.0.1:65000/denied"));

    assert.ok(
      lab.events.some(
        (event) => event.type === "deny_connect" && event.authority === "127.0.0.1:65000",
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode resolves low-level undici absolute-form paths from origin", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv(
    { HTTP_PROXY: lab.proxyUrl, NO_PROXY: "no-proxy.example" },
    () => installGlobalProxy({ mode: "ambient" }),
  );
  const dispatcher = proxy.createUndiciDispatcher();
  try {
    const result = await new Promise<{ body: string; statusCode: number }>((resolve, reject) => {
      let body = "";
      let responseStatusCode = 0;
      dispatcher.dispatch(
        {
          method: "GET",
          origin: lab.targetUrl,
          path: "http://no-proxy.example/denied",
        },
        {
          onResponseData(_controller, chunk): void {
            body += chunk.toString("utf8");
          },
          onResponseEnd() {
            resolve({ body, statusCode: responseStatusCode });
          },
          onRequestStart() {},
          onResponseError: (_controller, error) => reject(error),
          onResponseStart(_controller, statusCode) {
            responseStatusCode = statusCode;
          },
        } satisfies Dispatcher.DispatchHandler,
      );
    });

    assert.equal(result.statusCode, 403);
    assert.match(result.body, /blocked by proxy lab/);
    assert.notEqual(lab.events.length, 0);
  } finally {
    await dispatcher.close();
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode lets undici HTTPS NO_PROXY matches go direct", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTPS_PROXY: lab.proxyUrl, NO_PROXY: "127.0.0.1" }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    await assert.rejects(fetch("https://127.0.0.1:65000/denied"));

    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode does not use HTTP_PROXY for undici HTTPS fetch", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    await assert.rejects(fetch("https://127.0.0.1:65000/denied"));

    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode uses ALL_PROXY and redacts credentials in explain output", async () => {
  const lab = await startProxyLab();
  const proxyUrl = new URL(lab.proxyUrl);
  proxyUrl.username = "user";
  proxyUrl.password = "secret";
  const proxy = withProxyEnv({ ALL_PROXY: proxyUrl.href }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const denied = await readHttp(`${lab.targetUrl}/denied`);
    const decision = proxy.explain(`${lab.targetUrl}/denied`, { surface: "node-http" });

    assert.equal(denied.status, 403);
    assert.equal(decision.kind, "proxied");
    assert.equal(decision.reason, "ambient-proxy-active");
    assert.equal(decision.proxyUrl, lab.proxyUrl + "/");
    assert.doesNotMatch(JSON.stringify(decision), /user|secret/);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode falls back to ALL_PROXY when HTTP_PROXY scheme is unsupported", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv(
    { HTTP_PROXY: "socks-not-supported://specific.example:1080", ALL_PROXY: lab.proxyUrl },
    () => installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const nodeResponse = await readHttp(`${lab.targetUrl}/denied`);
    const fetchResponse = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(nodeResponse.status, 403);
    assert.equal(fetchResponse.status, 403);
    assert.ok(
      lab.events.filter(
        (event) =>
          event.type === "deny" ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ).length >= 2,
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("Node HTTP preserves an explicit string port zero on forward and bypass paths", async () => {
  const lab = await startProxyLab();
  try {
    for (const exempt of ["", "127.0.0.1:0"]) {
      lab.events.length = 0;
      const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl, NO_PROXY: exempt },
        () => installGlobalProxy({ mode: "ambient" }));
      try {
        const request = readHttpOptions({ hostname: "127.0.0.1", port: "0", path: "/probe" });
        if (exempt) {
          await assert.rejects(request);
          assert.equal(lab.events.length, 0);
        } else {
          await request;
          assert.ok(lab.events.some(event => event.type === "request" && event.url === "http://127.0.0.1:0/probe"));
        }
      } finally {
        proxy.stop();
      }
    }
  } finally {
    await lab.close();
  }
});

test("ambient mode forwards standard proxy authorization from env proxy URL credentials", async () => {
  const requiredProxyAuthorization = `Basic ${Buffer.from("user:secret").toString("base64")}`;
  const lab = await startProxyLab({ requiredProxyAuthorization });
  const proxyUrl = new URL(lab.proxyUrl);
  proxyUrl.username = "user";
  proxyUrl.password = "secret";
  const proxy = withProxyEnv({ HTTP_PROXY: proxyUrl.href }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const denied = await readHttp(`${lab.targetUrl}/denied`);

    assert.equal(denied.status, 403);
    assert.ok(lab.events.some((event) => event.type === "deny"));
    assert.ok(
      !lab.events.some(
        (event) =>
          event.type === "error" &&
          event.message === "missing or invalid proxy authorization",
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("fetch and Node send the same password-only proxy authorization", async () => {
  const lab = await startProxyLab({ requiredProxyAuthorization: "Basic " + Buffer.from(":p@ss").toString("base64") });
  const endpoint = new URL(lab.proxyUrl);
  endpoint.password = "p%40ss";
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: endpoint });
  try {
    assert.equal((await readHttp(lab.targetUrl + "/allowed")).status, 200);
    const response = await fetch(lab.targetUrl + "/allowed");
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(lab.events.filter((event) => event.type === "request").length, 2);
  } finally {
    handle.stop();
    await lab.close();
  }
});

test("ambient mode without proxy env goes direct with a diagnostic reason", async () => {
  const lab = await startProxyLab();
  const proxy = withProxyEnv({}, () => installGlobalProxy({ mode: "ambient" }));
  try {
    const deniedDirect = await readHttp(`${lab.targetUrl}/denied`);
    const decision = proxy.explain(`${lab.targetUrl}/denied`, { surface: "node-http" });

    assert.equal(proxy.active, false);
    assert.equal(deniedDirect.status, 200);
    assert.equal(deniedDirect.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "ambient-proxy-not-configured");
    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode lets NO_PROXY matches go direct with a diagnostic reason", async () => {
  const lab = await startProxyLab();
  const targetHost = new URL(lab.targetUrl).hostname;
  const proxy = withProxyEnv({ HTTP_PROXY: lab.proxyUrl, NO_PROXY: targetHost }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const deniedDirect = await readHttp(`${lab.targetUrl}/denied`);
    const decision = proxy.explain(`${lab.targetUrl}/denied`, { surface: "node-http" });

    assert.equal(deniedDirect.status, 200);
    assert.equal(deniedDirect.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "no-proxy-match");
    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("ambient mode lets bare IPv6 NO_PROXY entries go direct", () => {
  const proxy = withProxyEnv({ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "::1" }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const decision = proxy.explain("http://[::1]:8080/allowed", { surface: "node-http" });

    assert.equal(decision.kind, "direct");
    assert.equal(decision.reason, "no-proxy-match");
  } finally {
    proxy.stop();
  }
});

test("ambient mode lets bare IPv6 NO_PROXY entries go direct for undici fetch", async (t) => {
  const server = http.createServer((_req, res) => {
    res.end("ipv6 direct\n");
  });
  try {
    server.listen(0, "::1");
    await once(server, "listening");
  } catch (error) {
    server.close();
    t.skip(`IPv6 loopback unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const address = server.address() as AddressInfo;
  const proxy = withProxyEnv({ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "::1" }, () =>
    installGlobalProxy({ mode: "ambient" }),
  );
  try {
    const response = await fetch(`http://[::1]:${address.port}/`);

    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ipv6 direct\n");
  } finally {
    proxy.stop();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
});

test("managed mode routes node:http through the lab proxy and denies blocked paths", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const allowed = await readHttp(`${lab.targetUrl}/allowed`);
    const denied = await readHttp(`${lab.targetUrl}/denied`);

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.equal(denied.status, 403);
    assert.match(denied.body, /blocked by proxy lab/);
    assert.ok(lab.events.some((event) => event.type === "request" && event.url.endsWith("/allowed")));
    assert.ok(
      lab.events.some(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("proxy lab allows registered HTTP authorities and refuses unregistered targets", async () => {
  const lab = await startProxyLab();
  const targetUrl = new URL(lab.targetUrl);
  const targetAliasUrl = `http://localhost:${targetUrl.port}/allowed`;
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const allowed = await readHttp(targetAliasUrl);
    const denied = await readHttp("http://example.test/allowed");
    await assert.rejects(readHttps("https://example.test/allowed"));

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(
      lab.events.some(
        (event) => event.type === "allow" && event.url === targetAliasUrl,
      ),
    );
    assert.equal(denied.status, 403);
    assert.match(denied.body, /blocked by proxy lab/);
    assert.ok(
      lab.events.some(
        (event) => event.type === "deny" && event.url === "http://example.test/allowed",
      ),
    );
    assert.ok(
      lab.events.some(
        (event) =>
          event.type === "deny_connect" && event.authority === "example.test:443",
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode overrides a caller-provided direct node:http agent", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const callerAgent = new http.Agent();
  try {
    const denied = await readHttp(`${lab.targetUrl}/denied`, callerAgent);

    assert.equal(denied.status, 403);
    assert.ok(
      lab.events.some(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    callerAgent.destroy();
    proxy.stop();
    await lab.close();
  }
});

test("stopped handles create direct helper agents", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  proxy.stop();
  const helperAgent = proxy.createNodeAgent();
  try {
    const deniedDirect = await readHttp(`${lab.targetUrl}/denied`, helperAgent);

    assert.equal(deniedDirect.status, 200);
    assert.equal(deniedDirect.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(lab.events.length, 0);
  } finally {
    helperAgent.destroy();
    await lab.close();
  }
});

test("stopped handles create direct helper agents for HTTPS", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  proxy.stop();
  const helperAgent = proxy.createNodeAgent();
  try {
    const deniedDirect = await readHttps(`${lab.targetUrl}/denied`, {
      agent: helperAgent,
      ca: lab.targetCa,
    });

    assert.equal(deniedDirect.status, 200);
    assert.equal(deniedDirect.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(lab.events.length, 0);
  } finally {
    helperAgent.destroy();
    await lab.close();
  }
});

test("inactive ambient handles create direct helper agents for HTTPS", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const proxy = withProxyEnv({}, () => installGlobalProxy({ mode: "ambient" }));
  const helperAgent = proxy.createNodeAgent();
  try {
    const deniedDirect = await readHttps(`${lab.targetUrl}/denied`, {
      agent: helperAgent,
      ca: lab.targetCa,
    });

    assert.equal(proxy.active, false);
    assert.equal(deniedDirect.status, 200);
    assert.equal(deniedDirect.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(lab.events.length, 0);
  } finally {
    helperAgent.destroy();
    proxy.stop();
    await lab.close();
  }
});

test("stopped handles create direct undici helper dispatchers", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  proxy.stop();
  const dispatcher = proxy.createUndiciDispatcher();
  try {
    const deniedDirect = await fetch(`${lab.targetUrl}/denied`, { dispatcher });

    assert.equal(deniedDirect.status, 200);
    assert.equal(await deniedDirect.text(), "target denied endpoint reached unexpectedly\n");
    assert.equal(lab.events.length, 0);
  } finally {
    await dispatcher.close();
    await lab.close();
  }
});

test("stopped handles create direct websocket helper agents", async () => {
  const lab = await startProxyLab();
  const wsServer = await createWebSocketServer();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  proxy.stop();
  const helperAgent = proxy.createWebSocketAgent();
  try {
    const ws = new WebSocket(wsServer.url, { agent: helperAgent });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send("ping");
      });
      ws.once("message", (data) => {
        assert.equal(data.toString(), "echo:ping");
        resolve();
      });
      ws.once("error", reject);
    });
    ws.close();

    assert.equal(lab.events.length, 0);
  } finally {
    helperAgent.destroy();
    await wsServer.close();
    await lab.close();
  }
});

test("stopped handles create direct secure websocket helper agents", async () => {
  const lab = await startProxyLab();
  const wsServer = await createWebSocketServer({ secure: true });
  assert.ok(wsServer.ca);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  proxy.stop();
  const helperAgent = proxy.createWebSocketAgent();
  try {
    const ws = new WebSocket(wsServer.url, { agent: helperAgent, ca: wsServer.ca });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send("ping");
      });
      ws.once("message", (data) => {
        assert.equal(data.toString(), "echo:ping");
        resolve();
      });
      ws.once("error", reject);
    });
    ws.close();

    assert.equal(lab.events.length, 0);
  } finally {
    helperAgent.destroy();
    await wsServer.close();
    await lab.close();
  }
});

test("patched HTTPS honors the agent certificate check and server name", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  const pinFailure = new Error("certificate pin mismatch");
  let identity: string | undefined;
  const callerAgent = new https.Agent({
    ca: lab.targetCa,
    rejectUnauthorized: true,
    servername: "origin.test",
    checkServerIdentity(name) {
      identity = name;
      return pinFailure;
    },
  });
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    await assert.rejects(readHttps(lab.targetUrl, { agent: callerAgent, rejectUnauthorized: false }),
      (error: unknown) => error === pinFailure);
    assert.equal(identity, "origin.test");
  } finally {
    handle.stop();
    callerAgent.destroy();
    await lab.close();
  }
});

test("managed mode preserves caller-provided HTTPS agent TLS options while forcing proxy routing", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  assert.ok(lab.targetCa);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const callerAgent = new https.Agent({ ca: lab.targetCa });
  try {
    const allowed = await readHttps(`${lab.targetUrl}/allowed`, { agent: callerAgent });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "allowed via target\n");
    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    callerAgent.destroy();
    proxy.stop();
    await lab.close();
  }
});

test("dispatcher destruction preserves the caller's error for active proxy requests", { timeout: 8000 }, async () => {
  const peer = http.createServer();
  const sockets = new Set<net.Socket>();
  peer.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const endpoint = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: endpoint });
  try {
    for (const protocol of ["http", "https"]) {
      for (const graceful of [false, true]) {
        const dispatcher = handle.createUndiciDispatcher();
        const reason = new Error("request owner stopped");
        const options = { origin: `${protocol}://origin.test`, path: "/held", method: "GET" } as const;
        const received = once(peer, protocol === "http" ? "request" : "connect", { signal: AbortSignal.timeout(3000) });
        const result = dispatcher.request(options).catch((error: unknown) => error);
        try {
          await received;
          const closing = graceful ? dispatcher.close() : undefined;
          const destroying = dispatcher.destroy(reason);
          assert.equal(dispatcher.destroy(new Error("later reason")), destroying);
          await assert.rejects(dispatcher.request(options), graceful ? { code: "UND_ERR_CLOSED" } : error => error === reason);
          assert.equal(await result, reason);
          await Promise.all([closing, destroying]);
        } finally {
          await dispatcher.destroy();
        }
      }
    }
  } finally {
    handle.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("dispatcher handlers keep their receiver without reading callback metadata", async () => {
  const peer = http.createServer((_req, res) => res.end("ok"));
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const endpoint = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;
  try {
    for (const direct of [true, false]) {
      const handle = installGlobalProxy({ mode: "managed", proxyUrl: endpoint, bypassPolicy: () => direct });
      const dispatcher = handle.createUndiciDispatcher();
      try {
        const events: Array<string | number> = [];
        await new Promise<void>((resolve, reject) => {
          const handler: Dispatcher.DispatchHandler = {
            onRequestStart() { assert.equal(this, handler); events.push("start"); },
            onResponseStart(_controller: Dispatcher.DispatchController, status: number) { events.push(status); },
            onResponseData(_controller: Dispatcher.DispatchController, chunk: Buffer) { events.push(chunk.toString()); },
            onResponseEnd() { resolve(); },
            onResponseError(_controller: Dispatcher.DispatchController, error: Error) { reject(error); },
          };
          if (direct) Object.freeze(handler);
          for (const field of ["name", "length"]) {
            Object.defineProperty(handler.onRequestStart, field, { get() { throw new Error("read callback " + field); } });
          }
          dispatcher.dispatch({ origin: direct ? endpoint : "http://origin.test", path: "/", method: "GET" }, handler);
        });
        assert.deepEqual(events, ["start", 200, "ok"]);
      } finally {
        await dispatcher.destroy();
        handle.stop();
      }
    }
  } finally {
    peer.closeAllConnections();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("dispatcher destruction closes a pending TLS handshake", { timeout: 15000 }, async () => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const routed of [true, false]) {
      const handle = installGlobalProxy({ mode: "managed", proxyUrl: "http://proxy.test", bypassPolicy: () => true });
      if (!routed) handle.stop();
      try {
        for (const graceful of [false, true]) {
          const dispatcher = handle.createUndiciDispatcher();
          let peer: net.Socket | undefined;
          try {
            const connected = once(server, "connection", { signal: AbortSignal.timeout(2500) });
            const request = dispatcher.request({ origin, path: "/", method: "GET" }).catch((error: unknown) => error);
            [peer] = await connected as [net.Socket];
            const [hello] = await once(peer, "data", { signal: AbortSignal.timeout(2500) });
            assert.equal(hello[0], 22);
            assert.equal(hello[5], 1);
            const reason = new Error("owner retired during TLS negotiation");
            const closed = once(peer, "close", { signal: AbortSignal.timeout(2500) });
            const closing = graceful ? dispatcher.close() : undefined;
            const destroying = dispatcher.destroy(reason);
            const [observed] = await Promise.all([request, destroying, closing, closed]);
            assert.equal(observed, reason);
          } finally {
            peer?.destroy();
            await dispatcher.destroy();
          }
        }
      } finally {
        handle.stop();
      }
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("dispatcher destruction closes a pending origin TLS handshake after CONNECT", { timeout: 15000 }, async t => {
  const cert = await createProxyTestCertificate({ ipAddresses: ["127.0.0.1"] });
  t.after(cert.cleanup);
  for (const protocol of ["http", "h2"]) {
    const streams = new Set<Duplex>();
    const sessions = new Set<http2.ServerHttp2Session>();
    const peer = protocol === "http" ? http.createServer() : http2.createSecureServer({ key: cert.privateKey, cert: cert.certificate });
    const handshakes: Buffer[] = [];
    let onHello!: () => void;
    const hello = new Promise<void>(resolve => { onHello = resolve; });
    const accept = (socket: Duplex) => {
      streams.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => streams.delete(socket));
      socket.once("data", (data: Buffer) => { handshakes.push(data); onHello(); });
    };
    if (protocol === "http") {
      peer.on("connect", (_req, socket: Duplex) => {
        socket.once("end", () => socket.end());
        accept(socket);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      });
    } else {
      peer.on("session", (session: http2.ServerHttp2Session) => {
        sessions.add(session);
        session.once("close", () => sessions.delete(session));
      });
      peer.on("stream", (stream: http2.ServerHttp2Stream) => {
        accept(stream);
        stream.respond({ ":status": 200 });
      });
    }
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const scheme = protocol === "http" ? "http" : "https";
    const proxyUrl = `${scheme}://127.0.0.1:${(peer.address() as AddressInfo).port}`;
    const handle = installGlobalProxy({ mode: "managed", proxyUrl, proxyTls: { ca: cert.certificate } });
    const dispatcher = handle.createUndiciDispatcher();
    try {
      const response = dispatcher.request({ origin: "https://origin.test", path: "/", method: "GET" }).catch((e: unknown) => e);
      await hello;
      assert.equal(handshakes[0]?.[0], 22);
      assert.equal(handshakes[0]?.[5], 1);
      const [stream] = streams;
      assert.ok(stream);
      const closed = once(stream, "close", { signal: AbortSignal.timeout(2500) });
      const reason = new Error("owner retired during tunneled TLS");
      const [result] = await Promise.all([response, dispatcher.destroy(reason), closed.catch(cause => {
        throw new Error(`${protocol} CONNECT peer stayed open after dispatcher destruction`, { cause });
      })]);
      assert.equal(result, reason);
    } finally {
      for (const stream of streams) stream.destroy();
      for (const session of sessions) session.destroy();
      await dispatcher.destroy();
      handle.stop();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  }
});

test("a throwing queued signal listener cannot retain a pending TLS socket", { timeout: 12000 }, async t => {
  const peer = net.createServer();
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const origin = `https://127.0.0.1:${(peer.address() as AddressInfo).port}`;
  try {
    for (const [routed, graceful] of [[true, true], [true, false], [false, true], [false, false]]) {
      const handle = installGlobalProxy({ mode: "managed", proxyUrl: "http://proxy.test", bypassPolicy: () => true });
      if (!routed) handle.stop();
      const dispatcher = handle.createUndiciDispatcher();
      let socket: net.Socket | undefined;
      let attempts = 0;
      const connect = tls.connect;
      const dial = t.mock.method(tls, "connect", (...args: Parameters<typeof connect>) => {
        if (++attempts > 1) throw new Error("unexpected TLS retry after destruction");
        return Reflect.apply(connect, tls, args);
      });
      try {
        const connected = once(peer, "connection", { signal: AbortSignal.timeout(2500) });
        const options = { origin, path: "/", method: "GET" } as const;
        const first = dispatcher.request(options).catch((error: unknown) => error);
        [socket] = await connected as [net.Socket];
        const [hello] = await once(socket, "data", { signal: AbortSignal.timeout(2500) });
        assert.equal(hello[5], 1);
        const reason = new undiciErrors.SocketError("retired during handshake");
        const hookError = new Error("listener cleanup failed");
        const signal = new EventEmitter();
        signal.on("removeListener", event => { if (event === "abort") throw hookError; });
        const throwing = dispatcher.request({ ...options, signal }).catch((error: unknown) => error);
        const siblingSignal = new AbortController().signal;
        const sibling = dispatcher.request({ ...options, signal: siblingSignal }).catch((error: unknown) => error);
        if (graceful) void dispatcher.close().catch(() => {});
        const closed = once(socket, "close", { signal: AbortSignal.timeout(2500) });
        const [failure, requestError] = await Promise.all([
          dispatcher.destroy(reason).catch((error: unknown) => error), first, closed,
        ]);
        assert.equal(failure, hookError);
        assert.equal(attempts, 1);
        assert.equal(requestError, reason);
        assert.equal(await throwing, reason);
        assert.equal(getEventListeners(siblingSignal, "abort").length, 0);
        assert.equal(await sibling, reason);
      } finally {
        dial.mock.restore();
        socket?.destroy();
        await dispatcher.destroy().catch(() => {});
        handle.stop();
      }
    }
  } finally {
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("destroying a direct helper leaves caller-retired pools alone", { timeout: 8000 }, async t => {
  const server = http.createServer((_req, res) => res.end("ok"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handle = withProxyEnv({}, () => installGlobalProxy({ mode: "ambient" }));
  const agent = handle.createUndiciDispatcher();
  try {
    const connection = once(agent, "connect", { signal: AbortSignal.timeout(3000) });
    const response = await agent.request({ origin, path: "/", method: "GET" });
    assert.equal(await response.body.text(), "ok");
    const [, targets] = await connection;
    const pool = (targets as Dispatcher[]).find(target => target instanceof UndiciPool);
    assert.ok(pool);
    const disconnected = once(agent, "disconnect", { signal: AbortSignal.timeout(3000) });
    assert.equal(await pool.destroy(), null);
    await disconnected;
    const retired = t.mock.method(pool, "destroy");
    const first = agent.destroy();
    const repeated = agent.destroy();
    assert.notEqual(first, repeated);
    assert.equal(retired.mock.callCount(), 0);
    assert.deepEqual(await Promise.all([first, repeated]), [null, null]);
    const closed = handle.createUndiciDispatcher();
    await closed.close();
    assert.equal(await closed.destroy(), null);
  } finally {
    await agent.destroy();
    handle.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("direct helper destruction interrupts a graceful close with a held request", { timeout: 10000 }, async () => {
  const origin = http.createServer();
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const url = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
  try {
    for (const mode of ["ambient", "stopped"] as const) {
      const h = mode === "ambient"
        ? withProxyEnv({}, () => installGlobalProxy({ mode: "ambient" }))
        : installGlobalProxy({ mode: "managed", proxyUrl: url });
      if (mode === "stopped") h.stop();
      const dispatcher = h.createUndiciDispatcher();
      assert.ok(dispatcher instanceof UndiciAgent);
      const options = { origin: url, path: "/held", method: "GET" } as const;
      const received = once(origin, "request", { signal: AbortSignal.timeout(3000) });
      const held = dispatcher.request(options).catch((error: unknown) => error);
      try {
        const [request] = await received;
        const socketClosed = once(request.socket, "close", { signal: AbortSignal.timeout(3000) });
        const closing = dispatcher.close();
        const cause = new Error("direct owner retired");
        const destroyed = new Promise<void>((resolve, reject) => {
          dispatcher.destroy(cause, (err?: Error | null, value?: null) => {
            try {
              assert.deepEqual([err, value], [null, null]);
              resolve();
            } catch (failure) { reject(failure); }
          });
        });
        await assert.rejects(dispatcher.request(options), { code: "UND_ERR_DESTROYED" });
        await Promise.all([closing, destroyed, socketClosed]);
        assert.equal(await held, cause);
      } finally {
        origin.closeAllConnections();
        await dispatcher.destroy();
        h.stop();
      }
    }
  } finally {
    origin.closeAllConnections();
    await new Promise<void>(resolve => origin.close(() => resolve()));
  }
});

test("destroy interrupts proxy children draining during close", { timeout: 5000 }, async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.write("partial");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: `http://127.0.0.1:${address.port}` });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    const watchdog = AbortSignal.timeout(4000);
    const response = await fetch("http://origin.test/", { dispatcher, signal: watchdog });
    const body = response.text();
    const closed = dispatcher.close();
    assert.equal(dispatcher.close(), closed);
    const rejected = assert.rejects(body);
    await dispatcher.destroy();
    await Promise.all([closed, rejected]);
    assert.equal(watchdog.aborted, false);
  } finally {
    handle.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("managed mode routes undici fetch through the lab proxy", async () => {
  const lab = await startProxyLab();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const response = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(response.status, 403);
    assert.match(await response.text(), /blocked by proxy lab/);
    assert.ok(
      lab.events.some(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed fetch keeps buffered Request bodies replayable across redirects", async () => {
  const hops: [string, string | undefined, Buffer][] = [];
  const peer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const path = new URL(req.url!, "http://target.test").pathname;
    hops.push([path, req.method, Buffer.concat(chunks)]);
    if (path === "/end") res.end("done");
    else res.writeHead(Number(path.slice(1)), { location: "/end" }).end();
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: `http://127.0.0.1:${(peer.address() as AddressInfo).port}` });
  const payload = Uint8Array.of(0, 128, 255);
  try {
    for (const status of [303, 307, 308]) {
      const start = "/" + status;
      const request = new globalThis.Request("http://target.test" + start, { method: "POST", body: payload });
      const response = await globalThis.fetch(request);
      assert.equal(await response.text(), "done");
      assert.deepEqual(hops.splice(0), [
        [start, "POST", Buffer.from(payload)],
        ["/end", status === 303 ? "GET" : "POST", status === 303 ? Buffer.alloc(0) : Buffer.from(payload)],
      ]);
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(payload); controller.close(); },
    });
    const init: RequestInit = { method: "POST", body: stream, duplex: "half" };
    const oneShot = new globalThis.Request("http://target.test/307", init);
    await assert.rejects(globalThis.fetch(oneShot), TypeError);
    assert.deepEqual(hops, [["/307", "POST", Buffer.from(payload)]]);
  } finally {
    proxy.stop();
    peer.closeAllConnections();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});

test("managed global fetch keeps proxy routing after global dispatcher replacement", async () => {
  const lab = await startProxyLab();
  const originalDispatcher = getGlobalDispatcher();
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const directDispatcher = new UndiciAgent();
  try {
    setGlobalDispatcher(directDispatcher);

    const response = await globalThis.fetch(`${lab.targetUrl}/denied`);

    assert.equal(response.status, 403);
    assert.match(await response.text(), /blocked by proxy lab/);
    assert.ok(
      lab.events.some(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ),
    );
  } finally {
    proxy.stop();
    assert.equal(getGlobalDispatcher(), directDispatcher);
    setGlobalDispatcher(originalDispatcher);
    await directDispatcher.close();
    await lab.close();
  }
});

test("routed requests preserve native signal getter failures before peer contact", async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end("ok"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: "http://proxy.test", bypassPolicy: () => true });
  const routed = handle.createUndiciDispatcher();
  const native = new UndiciAgent();
  async function observe(dispatcher: Dispatcher, failAt: number) {
    const before = requests;
    const signal = new AbortController().signal;
    const failure = new Error("signal getter fixture");
    let reads = 0;
    const options = { origin, method: "GET", path: "/", get signal() {
      assert.equal(this, options);
      if (++reads === failAt) throw failure;
      return signal;
    } } as const;
    try {
      const response = await dispatcher.request(options);
      assert.equal(await response.body.text(), "ok");
      return { reads, requests: requests-before, rejected: false };
    } catch (error) {
      assert.equal(error, failure);
      if (dispatcher === routed) assert.equal(getEventListeners(signal, "abort").length, 0);
      assert.equal(requests, before);
      return { reads, requests: 0, rejected: true };
    }
  }
  try {
    for (const failAt of [2, 3, Infinity]) {
      const expected = await observe(native, failAt);
      assert.deepEqual(await observe(routed, failAt), expected);
    }
  } finally {
    await native.destroy();
    await routed.destroy();
    handle.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("forwarded HTTP requests reject the proxy's 407 response", async () => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    assert.equal(req.url, "http://origin.test/resource");
    res.writeHead(407).end("denied");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    await assert.rejects(dispatcher.request({ origin: "http://origin.test", path: "/resource", method: "GET" }),
      { code: "UND_ERR_INVALID_ARG" });
    assert.equal(requests, 1);
  } finally {
    await dispatcher.destroy();
    handle.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a trailing slash on an Undici origin preserves the forwarded request target", async () => {
  const listen = async (name: string) => {
    const server = http.createServer((req, res) => {
      res.setHeader("x-observed-marker", req.headers["x-marker"] ?? "absent");
      res.end(name + " " + req.url);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const proxy = await listen("proxy");
  const target = await listen("origin");
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: proxy.url });
  const dispatcher = handle.createUndiciDispatcher();
  try {
    for (const origin of [target.url, target.url + "/", new URL(target.url)]) {
      for (const rawPath of ["/inventory", "//inventory"]) {
        const path = rawPath + "?tag=a&tag=b";
        for (const direct of [false, true]) {
          const remove = direct ? handle.registerBypass({ url: target.url + path, surface: "undici" }) : undefined;
          try {
            const result = await dispatcher.request({ origin, path: rawPath, query: { tag: ["a", "b"] }, method: "GET" });
            assert.equal(await result.body.text(), direct ? "origin " + path : "proxy " + target.url + path);
          } finally { remove?.(); }
        }
      }
    }
    let reads = 0;
    const opts = Object.defineProperty({ origin: target.url + "/", path: "/inventory", method: "GET" as const }, "headers", {
      enumerable: true,
      get: () => ++reads === 1 ? undefined : { "x-marker": "later read" },
    });
    const observed = await dispatcher.request(opts);
    await observed.body.text();
    assert.equal(observed.headers["x-observed-marker"], "absent");
    assert.equal(reads, 2);

    let calls = 0;
    const failure = new Error("third header read");
    const throwing = Object.freeze(Object.defineProperty({
      origin: target.url + "/", path: "/inventory", method: "GET" as const,
    }, "headers", {
      enumerable: true,
      get() {
        assert.equal(this, throwing);
        if (++calls === 3) throw failure;
        return { "x-marker": "first read" };
      },
    }));
    await assert.rejects(dispatcher.request(throwing), error => error === failure);
    assert.equal(calls, 3);
  } finally {
    await dispatcher.destroy();
    handle.stop();
    await Promise.all([proxy, target].map(({ server }) => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    }));
  }
});

test("normalizing a forwarded origin preserves inherited query fields and origin validation", async () => {
  const lab = await startProxyLab();
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const dispatcher = handle.createUndiciDispatcher();
  const path = "/inventory";
  try {
    const origin = lab.targetUrl + "/";
    const options = Object.assign(Object.create({ query: { tag: ["a", "b"] } }), { method: "GET", origin, path });
    const remove = handle.registerBypass({ url: lab.targetUrl + path + "?tag=a&tag=b", surface: "undici" });
    try {
      const response = await dispatcher.request(options);
      await response.body.text();
      assert.equal(lab.events.some(event => event.type === "request"), false);
    } finally { remove(); }
    for (const direct of [false, true]) {
      const release = direct ? handle.registerBypass({ url: lab.targetUrl + path, surface: "undici" }) : undefined;
      try {
        for (const invalid of [Object(origin), { toString: () => origin }]) {
          await assert.rejects(dispatcher.request({ origin: invalid, path, method: "GET" }), { code: "UND_ERR_INVALID_ARG" });
        }
      } finally { release?.(); }
    }
  } finally {
    await dispatcher.destroy();
    handle.stop();
    await lab.close();
  }
});

test("low-level Undici bypass decisions include the transmitted query", async () => {
  const lab = await startProxyLab();
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const dispatcher = handle.createUndiciDispatcher();
  const base = lab.targetUrl + "/allowed";
  try {
    for (const allowed of [base, base + "?key=a&key=b"]) {
      const release = handle.registerBypass({ url: allowed, surface: "undici" });
      lab.events.length = 0;
      try {
        const res = await dispatcher.request({ method: "GET", origin: lab.targetUrl, path: "/allowed", query: { key: ["a", "b"] } });
        await res.body.text();
        assert.equal(lab.events.some(event => event.type === "request"), allowed === base);
      } finally {
        release();
      }
    }
  } finally {
    await dispatcher.destroy();
    handle.stop();
    await lab.close();
  }
});

test("empty queries remain distinct in raw Node and Undici bypass targets", async () => {
  const lab = await startProxyLab();
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const dispatcher = handle.createUndiciDispatcher();
  const origin = new URL(lab.targetUrl);
  const release = handle.registerBypass({ url: origin.origin + "/probe?" });
  try {
    for (const path of ["/probe", "/probe?"]) {
      for (const send of [
        () => readHttpOptions({ hostname: origin.hostname, port: origin.port, path }),
        async () => (await dispatcher.request({ origin, method: "GET", path })).body.text(),
      ]) {
        lab.events.length = 0;
        await send();
        assert.equal(lab.events.some(event => event.type === "request"), path === "/probe");
      }
    }
  } finally {
    release();
    await dispatcher.destroy();
    handle.stop();
    await lab.close();
  }
});

test("a canonical bypass cannot authorize a different raw request target", async () => {
  const lab = await startProxyLab();
  const handle = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const dispatcher = handle.createUndiciDispatcher();
  const destination = new URL(lab.targetUrl);
  const release = handle.registerBypass({ url: lab.targetUrl + "/allowed" });
  try {
    for (const path of ["/allowed", "/x/../allowed", "/x/%2e%2e/allowed"]) {
      for (const send of [
        () => readHttpOptions({ hostname: destination.hostname, port: destination.port, path }),
        async () => {
          const res = await dispatcher.request({ origin: destination.origin, method: "GET", path });
          await res.body.text();
        },
      ]) {
        lab.events.length = 0;
        await send();
        assert.equal(lab.events.some(event => event.type === "request"), path !== "/allowed", path);
      }
    }
  } finally {
    release();
    await dispatcher.destroy();
    handle.stop();
    await lab.close();
  }
});

test("managed mode bypass policy sends matching node and undici traffic direct", async () => {
  const lab = await startProxyLab();
  const targetHost = new URL(lab.targetUrl).host;
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    bypassPolicy: ({ url }) => new URL(url).host === targetHost,
  });
  try {
    const nodeDenied = await readHttp(`${lab.targetUrl}/denied`);
    const undiciDenied = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(nodeDenied.status, 200);
    assert.equal(nodeDenied.body, "target denied endpoint reached unexpectedly\n");
    assert.equal(undiciDenied.status, 200);
    assert.equal(await undiciDenied.text(), "target denied endpoint reached unexpectedly\n");
    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("an HTTPS proxy can open HTTP/2 CONNECT streams to the destination", { timeout: 12_000 }, async () => {
  const cert = await createProxyTestCertificate({ dnsNames: ["localhost"], ipAddresses: ["127.0.0.1"] });
  const trusted = tls.getCACertificates("default");
  const sessions = new Set<http2.ServerHttp2Session>();
  const sockets = new Set<net.Socket>();
  const origin = http2.createSecureServer(
    { key: cert.privateKey, cert: cert.certificate, allowHTTP1: true },
    (req, res) => { res.end(req.httpVersion); },
  );
  const peer = http2.createSecureServer({ key: cert.privateKey, cert: cert.certificate });
  for (const server of [origin, peer]) {
    server.on("session", session => {
      sessions.add(session);
      session.once("close", () => sessions.delete(session));
    });
  }
  try {
    tls.setDefaultCACertificates([...trusted, cert.certificate]);
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const port = (origin.address() as AddressInfo).port;
    const authority = "127.0.0.1:" + port;
    const tunnels: string[] = [];
    const expectedAuthorization = `Basic ${Buffer.from("user:example").toString("base64")}`;
    peer.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      const targetAuthority = headers[":authority"];
      if (headers[":method"] !== "CONNECT" || (targetAuthority !== authority && targetAuthority !== "localhost:443")) {
        stream.respond({ ":status": 400 });
        stream.end();
        return;
      }
      if (headers["proxy-authorization"] !== expectedAuthorization) {
        stream.respond({ ":status": 407 });
        stream.end();
        return;
      }
      tunnels.push(targetAuthority);
      const target = net.connect(port, "127.0.0.1", () => {
        stream.respond({ ":status": 200 });
        stream.pipe(target);
        target.pipe(stream);
      });
      sockets.add(target);
      target.on("error", () => stream.destroy());
      stream.on("error", () => target.destroy());
      stream.once("close", () => target.destroy());
      target.once("close", () => sockets.delete(target));
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const proxyUrl = "https://user:example@127.0.0.1:" + (peer.address() as AddressInfo).port;
    for (const allowH2 of [false, true]) {
      const handle = installGlobalProxy({
        mode: "managed", proxyUrl, proxyTls: { ca: cert.certificate }, undici: { allowH2 },
      });
      const dispatcher = handle.createUndiciDispatcher();
      try {
        const originUrl = "https://" + authority;
        const signal = AbortSignal.timeout(3_000);
        const fetched = await globalThis.fetch(originUrl, { signal });
        assert.equal(await fetched.text(), allowH2 ? "2.0" : "1.1");
        const dispatched = await dispatcher.request({ origin: originUrl, path: "/", method: "GET", signal });
        assert.equal(await dispatched.body.text(), allowH2 ? "2.0" : "1.1");
        const defaultPort = await dispatcher.request({ origin: "https://localhost", path: "/", method: "GET", signal });
        assert.equal(await defaultPort.body.text(), allowH2 ? "2.0" : "1.1");
      } finally {
        await dispatcher.destroy();
        handle.stop();
      }
    }
    assert.deepEqual(tunnels, [authority, authority, "localhost:443", authority, authority, "localhost:443"]);
  } finally {
    tls.setDefaultCACertificates(trusted);
    for (const socket of sockets) socket.destroy();
    for (const session of sessions) session.destroy();
    await Promise.all([origin, peer].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await cert.cleanup();
  }
});

test("managed mode trusts an HTTPS proxy endpoint with scoped CA", async () => {
  const lab = await startProxyLab({ secureProxy: true });
  const proxyCa = lab.proxyCa;
  assert.ok(proxyCa);
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    proxyTls: { ca: proxyCa },
  });
  try {
    const nodeDenied = await readHttp(`${lab.targetUrl}/denied`);
    const undiciDenied = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(nodeDenied.status, 403);
    assert.equal(undiciDenied.status, 403);
    assert.match(await undiciDenied.text(), /blocked by proxy lab/);
    assert.ok(
      lab.events.filter(
        (event) =>
          (event.type === "deny" && event.url.endsWith("/denied")) ||
          (event.type === "deny_connect" && event.path === "/denied"),
      ).length >= 2,
    );
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed node:http waits for the HTTPS proxy handshake before assigning its socket", async () => {
  const lab = await startProxyLab({ secureProxy: true });
  const proxyCa = lab.proxyCa;
  assert.ok(proxyCa);
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    proxyTls: { ca: proxyCa },
  });
  try {
    let socketState: { authorized: boolean; connecting: boolean } | undefined;
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${lab.targetUrl}/allowed`, (res) => {
        res.resume();
        res.once("end", resolve);
      });
      req.once("socket", (socket) => {
        const proxySocket = socket as tls.TLSSocket;
        socketState = {
          authorized: proxySocket.authorized,
          connecting: proxySocket.connecting,
        };
      });
      req.once("error", reject);
    });

    assert.deepEqual(socketState, { authorized: true, connecting: false });
    assert.ok(lab.events.some((event) => event.type === "allow"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode does not send IP-literal SNI to HTTPS proxy endpoints", async () => {
  const lab = await startProxyLab({ secureProxy: true, proxyHost: "127.0.0.1" });
  const proxyCa = lab.proxyCa;
  assert.ok(proxyCa);
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    proxyTls: { ca: proxyCa },
  });
  try {
    const denied = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(denied.status, 403);
    assert.equal(lab.events.some((event) => event.type === "proxy_sni"), false);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode does not send IPv6-literal SNI to HTTPS proxy endpoints", async (t) => {
  const probe = http.createServer((_req, res) => {
    res.end("ipv6 available\n");
  });
  try {
    probe.listen(0, "::1");
    await once(probe, "listening");
  } catch (error) {
    probe.close();
    t.skip(`IPv6 loopback unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

  const lab = await startProxyLab({ secureProxy: true, proxyHost: "::1" });
  const proxyCa = lab.proxyCa;
  assert.ok(proxyCa);
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    proxyTls: { ca: proxyCa },
  });
  try {
    const denied = await fetch(`${lab.targetUrl}/denied`);

    assert.equal(denied.status, 403);
    assert.equal(lab.events.some((event) => event.type === "proxy_sni"), false);
  } finally {
    proxy.stop();
    await lab.close();
  }
});

test("managed mode does not reuse the destination CA for HTTPS proxy TLS", async () => {
  const lab = await startProxyLab({ secureProxy: true, secureTarget: true });
  const targetCa = lab.targetCa;
  assert.ok(targetCa);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  const callerAgent = new https.Agent({ ca: targetCa });
  try {
    await assert.rejects(
      readHttps(`${lab.targetUrl}/allowed`, { agent: callerAgent }),
      /self-signed certificate/,
    );

    assert.deepEqual(
      lab.events.filter((event) => event.type !== "proxy_sni"),
      [],
    );
  } finally {
    callerAgent.destroy();
    proxy.stop();
    await lab.close();
  }
});

test("stopping while a WebSocket upgrade is pending closes the peer connection", { timeout: 8000 }, async () => {
  const server = http.createServer();
  const peers = new Set<net.Socket>();
  server.on("connection", socket => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const handle = installGlobalProxy({
    mode: "managed",
    proxyUrl: "http://unused.invalid",
    bypassPolicy: ({ surface }) => surface === "websocket",
  });
  const signal = AbortSignal.timeout(4000);
  try {
    const received = once(server, "upgrade", { signal });
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const failed = once(ws, "error", { signal });
    const ended = new Promise<number>(resolve => ws.once("close", code => resolve(code)));
    const [, peer] = await received;
    const peerEnded = once(peer as Duplex, "end", { signal });
    (peer as Duplex).resume();
    handle.stop();
    const [[error], code] = await Promise.all([failed, ended, peerEnded]);
    assert.ok(error instanceof Error);
    assert.equal(code, 1006);
  } finally {
    handle.stop();
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("an open WebSocket continues to exchange messages after stop", { timeout: 8000 }, async () => {
  const server = await createWebSocketServer();
  const handle = installGlobalProxy({
    mode: "managed",
    proxyUrl: "http://unused.invalid",
    bypassPolicy: ({ surface }) => surface === "websocket",
  });
  const ws = new WebSocket(server.url);
  const signal = AbortSignal.timeout(4000);
  try {
    await once(ws, "open", { signal });
    handle.stop();
    const reply = once(ws, "message", { signal });
    ws.send("after-stop");
    const [data] = await reply;
    assert.equal(data.toString(), "echo:after-stop");
  } finally {
    ws.terminate();
    handle.stop();
    await server.close();
  }
});

test("websocket helper routes ws clients through the lab proxy", async () => {
  const lab = await startProxyLab();
  const wsServer = await createWebSocketServer();
  lab.allowLoopbackAuthority(new URL(wsServer.url).host);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const ws = new WebSocket(wsServer.url, {
      agent: proxy.createWebSocketAgent(),
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send("ping");
      });
      ws.once("message", (data) => {
        assert.equal(data.toString(), "echo:ping");
        resolve();
      });
      ws.once("error", reject);
    });
    ws.close();

    assert.ok(lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await wsServer.close();
    await lab.close();
  }
});

test("managed mode routes ws clients through the global node:http patch", async () => {
  const lab = await startProxyLab();
  const wsServer = await createWebSocketServer();
  const deniedUrl = new URL(wsServer.url);
  deniedUrl.pathname = "/denied";
  lab.allowLoopbackAuthority(deniedUrl.host);
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl: lab.proxyUrl });
  try {
    const ws = new WebSocket(deniedUrl.href);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        reject(new Error("websocket opened directly instead of being denied by the proxy"));
      });
      ws.once("error", () => {
        resolve();
      });
    });

    assert.ok(
      lab.events.some(
        (event) =>
          event.type === "deny_connect" && event.authority === deniedUrl.host && event.path === "/denied",
      ),
    );
  } finally {
    proxy.stop();
    await wsServer.close();
    await lab.close();
  }
});

test("managed mode classifies WebSocket upgrades for scoped bypass policy", async () => {
  const lab = await startProxyLab();
  const wsServer = await createWebSocketServer();
  const wsHost = new URL(wsServer.url).host;
  const proxy = installGlobalProxy({
    mode: "managed",
    proxyUrl: lab.proxyUrl,
    bypassPolicy: ({ surface, url }) =>
      surface === "websocket" && new URL(url).host === wsHost,
  });
  try {
    const ws = new WebSocket(wsServer.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send("ping");
      });
      ws.once("message", (data) => {
        assert.equal(data.toString(), "echo:ping");
        resolve();
      });
      ws.once("error", reject);
    });
    ws.close();

    assert.equal(lab.events.length, 0);
  } finally {
    proxy.stop();
    await wsServer.close();
    await lab.close();
  }
});

test("CONNECT helper trusts an HTTPS proxy endpoint with scoped CA", async () => {
  const lab = await startProxyLab({ secureProxy: true });
  const proxyCa = lab.proxyCa;
  assert.ok(proxyCa);
  const target = new URL(lab.targetUrl);
  const socket = await openProxyConnectTunnel({
    proxyUrl: lab.proxyUrl,
    proxyTls: { ca: proxyCa },
    targetHost: target.hostname,
    targetPort: Number(target.port),
    timeoutMs: 1_000,
  });
  try {
    const response = await new Promise<string>((resolve, reject) => {
      let body = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        body += chunk;
      });
      socket.once("end", () => {
        resolve(body);
      });
      socket.once("error", reject);
      socket.write(
        `GET /allowed HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`,
      );
    });

    assert.match(response, /^HTTP\/1\.1 200 OK/m);
    assert.match(response, /allowed via target/);
    assert.ok(
      lab.events.some(
        (event) => event.type === "allow_connect" && event.path === "/allowed",
      ),
    );
  } finally {
    socket.destroy();
    await lab.close();
  }
});

test("CONNECT helper sends proxy authorization from proxy URL credentials", async () => {
  const requiredProxyAuthorization = `Basic ${Buffer.from("user:secret").toString("base64")}`;
  const lab = await startProxyLab({ requiredProxyAuthorization });
  const target = new URL(lab.targetUrl);
  const proxyUrl = new URL(lab.proxyUrl);
  proxyUrl.username = "user";
  proxyUrl.password = "secret";
  const socket = await openProxyConnectTunnel({
    proxyUrl,
    targetHost: target.hostname,
    targetPort: Number(target.port),
    timeoutMs: 1_000,
  });
  try {
    socket.end();
    assert.ok(lab.events.some((event) => event.type === "connect"));
    assert.ok(
      !lab.events.some(
        (event) =>
          event.type === "error" &&
          event.message === "missing or invalid proxy authorization",
      ),
    );
  } finally {
    socket.destroy();
    await lab.close();
  }
});

test("CONNECT rejects malformed proxy credentials before opening a connection", { timeout: 5_000 }, async () => {
  let connections = 0;
  const peer = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  try {
    const { port } = peer.address() as AddressInfo;
    for (const scheme of ["http", "https"]) {
      for (const userinfo of ["user%ZZ:password", "user:pass%ZZ"]) {
        const options = {
          proxyUrl: `${scheme}://${userinfo}@127.0.0.1:${port}`,
          targetHost: "destination.test",
          targetPort: 443,
        };
        await assert.rejects(openProxyConnectTunnel(options), { code: "INVALID_PROXY_USERINFO" });
        await assert.rejects(openProxyConnectTunnel({ ...options, targetPort: 0 }), { code: "INVALID_CONNECT_TARGET" });
        await assert.rejects(openProxyConnectTunnel({ ...options, signal: AbortSignal.abort() }), { code: "CONNECT_FAILED" });
      }
    }
    assert.equal(connections, 0);
  } finally {
    const closed = once(peer, "close");
    peer.close();
    await closed;
  }
});

test("CONNECT helper rejects invalid proxy userinfo through its promise", async () => {
  const lab = await startProxyLab();
  const target = new URL(lab.targetUrl);
  const proxyUrl = lab.proxyUrl.replace("://", "://user%ZZ:secret@");
  try {
    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl,
        targetHost: target.hostname,
        targetPort: Number(target.port),
        timeoutMs: 1_000,
      }),
      (error: unknown) =>
        error instanceof ProxylineError && error.code === "INVALID_PROXY_USERINFO",
    );
    assert.ok(!lab.events.some((event) => event.type === "connect"));
  } finally {
    await lab.close();
  }
});

test("node CONNECT agents emit invalid proxy userinfo as a request error", async () => {
  const lab = await startProxyLab({ secureTarget: true });
  const proxyUrl = lab.proxyUrl.replace("://", "://user%ZZ:secret@");
  const proxy = installGlobalProxy({ mode: "managed", proxyUrl });
  try {
    await assert.rejects(
      readHttps(lab.targetUrl, { ca: lab.targetCa }),
      (error: unknown) =>
        error instanceof ProxylineError && error.code === "INVALID_PROXY_USERINFO",
    );
    assert.ok(!lab.events.some((event) => event.type === "connect"));
  } finally {
    proxy.stop();
    await lab.close();
  }
});

for (const consumption of ["data events", "async iteration"] as const) {
  test(`CONNECT helper preserves early tunnel bytes for ${consumption}`, { timeout: 5_000 }, async () => {
    const greeting = "hello from the tunneled destination";
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("data", () => {
        socket.end(`HTTP/1.1 200 Connection Established\r\n\r\n${greeting}`);
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    let socket: net.Socket | undefined;
    try {
      socket = await openProxyConnectTunnel({
        proxyUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        targetHost: "example.test",
        targetPort: 1234,
        timeoutMs: 1_000,
      });
      let received = "";
      if (consumption === "data events") {
        socket.on("data", (chunk: Buffer) => { received += chunk.toString(); });
        await once(socket, "end");
      } else {
        for await (const chunk of socket) {
          received += chunk.toString();
        }
      }
      assert.equal(received, greeting);
    } finally {
      socket?.destroy();
      for (const active of sockets) {
        active.destroy();
      }
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
}

test("CONNECT helpers reject malformed success status codes", async () => {
  for (const status of ["200-INVALID", "200.1", "200/invalid"]) {
    await withConnectRecorder(async (proxyUrl) => {
      await assert.rejects(openProxyConnectTunnel({ proxyUrl, targetHost: "target.test", targetPort: 443 }),
        { code: "CONNECT_FAILED" });
      const handle = installGlobalProxy({ mode: "managed", proxyUrl });
      try {
        await assert.rejects(new Promise((_, reject) => {
          https.get("https://target.test/", () => reject(new Error("unexpected response"))).on("error", reject);
        }), { code: "CONNECT_FAILED" });
      } finally {
        handle.stop();
      }
    }, "HTTP/1.1 " + status);
  }
});

test("CONNECT errors omit peer-supplied reason phrases and malformed status lines", async () => {
  const detail = "proxy-response-detail";
  for (const [line, expected] of [
    [`HTTP/1.1 407 ${detail}`, /HTTP\/1\.1 407/],
    [`invalid ${detail}`, /invalid CONNECT response/],
  ] as const) {
    await withConnectRecorder(async (proxyUrl, authorities) => {
      const check = (error: unknown): boolean => {
        assert.ok(error instanceof ProxylineError);
        assert.equal(error.code, "CONNECT_FAILED");
        assert.match(error.message, expected);
        assert.ok(!error.message.includes(detail));
        return true;
      };
      await assert.rejects(openProxyConnectTunnel({ proxyUrl, targetHost: "target.test", targetPort: 443 }), check);
      const handle = installGlobalProxy({ mode: "managed", proxyUrl });
      try {
        await assert.rejects(readHttps("https://target.test/"), check);
      } finally {
        handle.stop();
      }
      assert.deepEqual(authorities, ["target.test:443", "target.test:443"]);
    }, line);
  }
});

test("CONNECT helper rejects non-2xx proxy responses", async () => {
  await withConnectRecorder(async (proxyUrl) => {
    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl,
        targetHost: "api.example.com",
        targetPort: 443,
        timeoutMs: 1_000,
      }),
      /HTTP\/1\.1 403/,
    );
  });
});

test("CONNECT budgets above the native timer range still allow a delayed handshake", { timeout: 5000 }, async () => {
  for (const timeoutMs of [2 ** 31, Number.MAX_SAFE_INTEGER, Infinity]) {
    await withStalledConnectProxy(async (proxyUrl, active) => {
      const reply = setInterval(() => {
        for (const socket of active) if (!socket.writableEnded) socket.end("HTTP/1.1 200 OK\r\n\r\n");
      }, 20);
      try {
        const socket = await openProxyConnectTunnel({ proxyUrl, targetHost: "target.test", targetPort: 443, timeoutMs });
        socket.destroy();
      } finally {
        clearInterval(reply);
      }
    });
  }
});

test("CONNECT helper times out stalled proxy responses", async () => {
  await withStalledConnectProxy(async (proxyUrl) => {
    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl,
        targetHost: "api.example.com",
        targetPort: 443,
        timeoutMs: 20,
      }),
      /timed out/,
    );
  });
});

test("CONNECT helper defaults omitted timeout to 30 seconds", async (t) => {
  const originalSetTimeout = globalThis.setTimeout;
  const observedTimeouts: number[] = [];
  t.mock.method(
    globalThis,
    "setTimeout",
    ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      observedTimeouts.push(delay ?? 0);
      return originalSetTimeout(callback, delay === 30_000 ? 20 : delay, ...args);
    }) as typeof setTimeout,
  );

  await withStalledConnectProxy(async (proxyUrl) => {
    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl,
        targetHost: "api.example.com",
        targetPort: 443,
      }),
      /timed out after 30000ms/,
    );
  });
  assert.deepEqual(observedTimeouts, [30_000]);
});

test("CONNECT helper rejects an already-aborted signal without starting CONNECT", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const controller = new AbortController();
    controller.abort(new Error("connect cancelled"));

    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl,
        targetHost: "api.example.com",
        targetPort: 443,
        timeoutMs: 1_000,
        signal: controller.signal,
      }),
      /connect cancelled/,
    );
    assert.equal(activeSockets.size, 0);
  });
});

test("HTTPS proxy handshakes use the first certificate verification setting", async () => {
  const lab = await startProxyLab({ secureProxy: true });
  let reads = 0;
  try {
    const target = new URL(lab.targetUrl);
    await assert.rejects(openProxyConnectTunnel({
      proxyUrl: lab.proxyUrl,
      targetHost: target.hostname,
      targetPort: Number(target.port),
      proxyConnect: { get rejectUnauthorized() { return ++reads === 1; } },
    }).then(socket => socket.destroy()), /certificate|self.signed/i);
    assert.equal(reads, 1);
    assert.equal(lab.events.some(event => event.type === "connect"), false);
  } finally { await lab.close(); }
});

test("CONNECT cancels setup when a caller option aborts synchronously", async (t) => {
  const controller = new AbortController();
  const connect = t.mock.method(net, "connect", () => new net.Socket());
  let signalReads = 0;
  await assert.rejects(openProxyConnectTunnel({
    proxyUrl: "http://proxy.test", targetHost: "origin.test", targetPort: 443,
    get signal() { signalReads++; return controller.signal; },
    get timeoutMs() { controller.abort(new Error("cancelled during setup")); return 0; },
    get proxyTls(): never { throw new Error("unused option"); },
  }), /cancelled during setup/);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(signalReads, 1);
});

test("CONNECT releases a socket created while its signal is aborted", async (t) => {
  const controller = new AbortController();
  const socket = new net.Socket();
  t.mock.method(net, "connect", () => {
    controller.abort(new Error("cancelled during connect"));
    return socket;
  });
  try {
    await assert.rejects(openProxyConnectTunnel({
      proxyUrl: "http://proxy.test", targetHost: "origin.test", targetPort: 443,
      signal: controller.signal,
    }), /cancelled during connect/);
    assert.equal(socket.destroyed, true);
    assert.equal(socket.listenerCount("readable"), 0);
  } finally { socket.destroy(); }
});

test("CONNECT helper aborts a stalled handshake and destroys its socket", async () => {
  await withStalledConnectProxy(async (proxyUrl, activeSockets) => {
    const controller = new AbortController();
    const connecting = openProxyConnectTunnel({
      proxyUrl,
      targetHost: "api.example.com",
      targetPort: 443,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 20 && activeSockets.size === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(activeSockets.size, 1);

    controller.abort(new Error("connect cancelled"));

    await assert.rejects(connecting, /connect cancelled/);
    for (let attempt = 0; attempt < 20 && activeSockets.size > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(activeSockets.size, 0);
  });
});

test("CONNECT helper rejects proxy close before response", async () => {
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket) => {
    socket.end();
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address() as AddressInfo;
  try {
    await assert.rejects(
      openProxyConnectTunnel({
        proxyUrl: `http://127.0.0.1:${address.port}`,
        targetHost: "api.example.com",
        targetPort: 443,
        timeoutMs: 1_000,
      }),
      /closed before CONNECT response/,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      proxy.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
});

test("CONNECT helper opens an explicit tunnel through the lab proxy", async () => {
  const lab = await startProxyLab();
  const target = new URL(lab.targetUrl);
  const controller = new AbortController();
  const socket = await openProxyConnectTunnel({
    proxyUrl: lab.proxyUrl,
    targetHost: target.hostname,
    targetPort: Number(target.port),
    timeoutMs: 1_000,
    signal: controller.signal,
  });
  try {
    controller.abort(new Error("handshake already completed"));
    const response = await new Promise<string>((resolve, reject) => {
      let body = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        body += chunk;
      });
      socket.once("end", () => {
        resolve(body);
      });
      socket.once("error", reject);
      socket.write(
        `GET /allowed HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`,
      );
    });

    assert.match(response, /^HTTP\/1\.1 200 OK/m);
    assert.match(response, /allowed via target/);
    assert.ok(
      lab.events.some(
        (event) => event.type === "allow_connect" && event.path === "/allowed",
      ),
    );
  } finally {
    socket.destroy();
    await lab.close();
  }
});
