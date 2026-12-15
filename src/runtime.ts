import http from "node:http";
import https from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { X509Certificate } from "node:crypto";
import net from "node:net";
import { stringify as stringifyQuery } from "node:querystring";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { isPromise } from "node:util/types";
// The explicit peer entry avoids Bun's builtin while remaining statically bundleable.
import {
  Agent as UndiciAgent,
  Client as UndiciClient,
  Dispatcher,
  FormData as UndiciFormData,
  Headers as UndiciHeaders,
  Pool as UndiciPool,
  Request as UndiciRequest,
  Response as UndiciResponse,
  errors as undiciErrors,
  fetch as undiciFetch,
  getGlobalDispatcher,
  ProxyAgent as UndiciProxyAgent,
  setGlobalDispatcher,
} from "undici/index.js";
import {
  createAmbientProxyResolver,
  EMPTY_PROXY_ENV,
  readProxyEnv,
  type ProxyEnvSnapshot,
} from "./env.js";
import {
  assertNodeRequestOwnerActive,
  bindNodeHttpMethod,
  createDirectNodeAgent,
  createNodeProxyAgent,
  type ProxylineNodeProxyAgent,
  type NodeRequestOwner,
} from "./node-http.js";
import {
  formatUrl,
  ProxylineError,
  redactProxyUrl,
  resolveProxyTlsCa,
  resolveProxyAuthorization,
} from "./shared.js";
import type {
  ProxylineBypassRegistration,
  ProxylineBypassPolicy,
  ProxylineEvent,
  ProxylineHandle,
  ProxylineOptions,
  ProxyResolver,
  ProxylineSurface,
  ProxylineUndiciOptions,
} from "./types.js";
import { PROXYLINE_DISPATCHER_BRAND } from "./dispatcher-brand.js";

type RuntimeInstall = {
  ambientEnv: ProxyEnvSnapshot | undefined;
  bypassPolicy: ProxylineBypassPolicy | undefined;
  installedDispatcher: Dispatcher;
  mode: ProxylineOptions["mode"];
  nodeHttpAgent: ProxylineNodeProxyAgent;
  nodeHttpsAgent: ProxylineNodeProxyAgent;
  requestOwner: NodeRequestOwner;
  restore: Array<() => void>;
  restorePending: boolean;
  pendingDestruction?: Set<http.Agent | Dispatcher>;
  onEvent: ProxylineOptions["onEvent"];
  // Shared with other package instances through the v1 runtime symbol.
  destroying?: boolean;
  proxyCa: string | undefined;
  proxyUrl: string | undefined;
  undiciOptions: ProxylineUndiciOptions | undefined;
};

type RuntimeState = {
  runtime?: RuntimeInstall;
  handle?: ProxylineHandle;
};

const runtimeStateKey = Symbol.for("@openclaw/proxyline.runtime.v1");
const host = globalThis as typeof globalThis & { [runtimeStateKey]?: RuntimeState };

function runtimeState(): RuntimeState {
  return host[runtimeStateKey] ??= {};
}

type RequestCallback<T> = (error: Error | null, data: Dispatcher.ResponseData<T>) => void;

type CompatibleDispatchHandler = {
  onError?: (error: unknown) => void;
  onResponseError?: (controller: Dispatcher.DispatchController | null, error: unknown) => void;
};

// Node's global fetch types come from bundled undici-types, while the runtime
// implementation intentionally delegates to this package's undici dependency.
const proxylineHeaders = UndiciHeaders as unknown as typeof globalThis.Headers;
const proxylineRequest = UndiciRequest as unknown as typeof globalThis.Request;
const proxylineResponse = UndiciResponse as unknown as typeof globalThis.Response;
const proxylineFormData = UndiciFormData as unknown as typeof globalThis.FormData;

type ProxylineRequestInit = {
  body?: unknown;
  cache?: unknown;
  credentials?: unknown;
  dispatcher?: unknown;
  duplex?: "half";
  headers?: unknown;
  integrity?: unknown;
  keepalive?: unknown;
  method?: string;
  mode?: unknown;
  redirect?: unknown;
  referrer?: unknown;
  referrerPolicy?: unknown;
  signal?: unknown;
};

type FetchRequestLike = Readonly<{
  arrayBuffer: () => Promise<ArrayBuffer>;
  body: ReadableStream<Uint8Array> | null;
  cache?: unknown;
  credentials?: unknown;
  headers: InstanceType<typeof globalThis.Headers>;
  integrity?: unknown;
  keepalive?: unknown;
  method: string;
  mode?: unknown;
  redirect?: unknown;
  referrer?: unknown;
  referrerPolicy?: unknown;
  signal?: unknown;
  url: string;
}>;

function getRequestDispatcher(request: FetchRequestLike): unknown {
  for (const symbol of Object.getOwnPropertySymbols(request)) {
    if (symbol.description !== "dispatcher") {
      continue;
    }
    return Reflect.get(request, symbol);
  }
  return undefined;
}

function isFetchRequestLike(value: unknown): value is FetchRequestLike {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  return (
    typeof record.url === "string" &&
    typeof record.method === "string" &&
    typeof record.arrayBuffer === "function" &&
    record.headers !== undefined
  );
}

function createProxylineRequestFromRequestLike(
  request: FetchRequestLike,
  options: { includeBody: boolean; preserveDispatcher: boolean },
): globalThis.Request {
  const init: ProxylineRequestInit = {
    headers: request.headers,
    method: request.method,
  };
  if (request.cache !== undefined) {
    init.cache = request.cache;
  }
  if (request.credentials !== undefined) {
    init.credentials = request.credentials;
  }
  if (request.integrity !== undefined) {
    init.integrity = request.integrity;
  }
  if (request.keepalive !== undefined) {
    init.keepalive = request.keepalive;
  }
  if (request.mode !== undefined) {
    init.mode = request.mode;
  }
  if (request.redirect !== undefined) {
    init.redirect = request.redirect;
  }
  if (request.referrer !== undefined) {
    init.referrer = request.referrer;
  }
  if (request.referrerPolicy !== undefined) {
    init.referrerPolicy = request.referrerPolicy;
  }
  if (options.preserveDispatcher) {
    const dispatcher = getRequestDispatcher(request);
    if (dispatcher !== undefined) {
      Reflect.set(init, "dispatcher", dispatcher);
    }
  }
  if (request.signal !== undefined) {
    init.signal = request.signal;
  }
  if (
    options.includeBody &&
    request.body !== null &&
    request.method !== "GET" &&
    request.method !== "HEAD"
  ) {
    init.body = request.body;
    init.duplex = "half";
  }
  const requestUnknown: unknown = Reflect.construct(proxylineRequest, [request.url, init]);
  if (!(requestUnknown instanceof proxylineRequest)) {
    throw new TypeError("Proxyline failed to normalize a fetch Request.");
  }
  return requestUnknown;
}

const proxylineFetch: typeof globalThis.fetch = async (input, init) => {
  const state = runtimeState();
  const dispatcher = state.runtime?.mode === "managed" ? state.runtime.installedDispatcher : undefined;
  if (init != null && typeof init !== "object" && typeof init !== "function") {
    throw new TypeError(`Request constructor: Expected ${String(init)} to be one of: Null, Undefined, Object.`);
  }
  // Same-peer Requests keep their original body source for redirects. The init selects the dispatcher.
  const convert = !(input instanceof proxylineRequest) && isFetchRequestLike(input);
  // Web IDL reads body once. Both null and undefined inherit the input Request's body.
  const body = convert ? init?.body : undefined;
  const normalizedInput = convert
    ? createProxylineRequestFromRequestLike(input, {
        includeBody: body == null,
        preserveDispatcher: dispatcher === undefined,
      })
    : input;
  const normalizedInit = dispatcher !== undefined || (convert && init != null)
    ? new Proxy({}, {
        get(_target, key) {
          if (key === "dispatcher" && dispatcher !== undefined) return dispatcher;
          if (key === "body" && convert) return body;
          return init == null ? undefined : Reflect.get(init, key);
        },
      })
    : init;
  const response: unknown = await Reflect.apply(
    undiciFetch,
    undefined,
    normalizedInit === undefined ? [normalizedInput] : [normalizedInput, normalizedInit],
  );
  if (!(response instanceof proxylineResponse)) {
    throw new TypeError("Proxyline fetch returned a non-Response value.");
  }
  return response;
};

function normalizeProxyUrl(value: string | URL | undefined): URL | undefined {
  if (value === undefined) {
    return undefined;
  }
  const url = value instanceof URL ? new URL(value.href) : new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProxylineError(
      "UNSUPPORTED_PROXY_PROTOCOL",
      `Proxyline only supports http:// and https:// proxy endpoints in this slice: ${url.protocol}`,
    );
  }
  return url;
}

const observedEventPromises = new WeakSet<Promise<unknown>>();
const ignoreObserverOutcome = () => undefined;

function emit(onEvent: ProxylineOptions["onEvent"], event: ProxylineEvent): void {
  try {
    const completion: unknown = onEvent?.(event);
    if (isPromise(completion) && !observedEventPromises.has(completion)) {
      observedEventPromises.add(completion);
      // Discard either outcome so a fulfilled value is never assimilated again.
      void Promise.prototype.then.call(completion, ignoreObserverOutcome, ignoreObserverOutcome);
    }
  } catch {
    // Observer failures must not fail install or leave patched globals unstoppable.
  }
}

function isProxyableUrlProtocol(protocol: string): boolean {
  return protocol === "http:" ||
    protocol === "https:" ||
    protocol === "ws:" ||
    protocol === "wss:";
}

function shouldBypassManagedProxy(
  bypassPolicy: ProxylineBypassPolicy | undefined,
  bypasses: DynamicBypassRegistry,
  url: string | URL,
  surface: ProxylineSurface,
): boolean {
  if (bypasses.has(url, surface)) {
    return true;
  }
  if (bypassPolicy === undefined) {
    return false;
  }
  return bypassPolicy({ surface, url: formatUrl(url) });
}

type DynamicBypassRegistry = {
  add: (registration: ProxylineBypassRegistration) => () => void;
  has: (url: string | URL, surface: ProxylineSurface) => boolean;
  runScoped: <T>(registration: ProxylineBypassRegistration, run: () => T) => T;
};

function bypassKey(url: string | URL, surface: ProxylineSurface | undefined): string {
  return `${surface ?? "*"}\n${formatUrl(url)}`;
}

function createDynamicBypassRegistry(): DynamicBypassRegistry {
  const counts = new Map<string, number>();
  const scopedBypasses = new AsyncLocalStorage<ReadonlySet<string>>();
  const hasScopedBypass = (url: string | URL, surface: ProxylineSurface): boolean => {
    const scoped = scopedBypasses.getStore();
    return scoped !== undefined &&
      (scoped.has(bypassKey(url, surface)) || scoped.has(bypassKey(url, undefined)));
  };
  return {
    add: (registration) => {
      const key = bypassKey(registration.url, registration.surface);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      let stopped = false;
      return () => {
        if (stopped) {
          return;
        }
        stopped = true;
        const next = (counts.get(key) ?? 1) - 1;
        if (next <= 0) {
          counts.delete(key);
        } else {
          counts.set(key, next);
        }
      };
    },
    has: (url, surface) =>
      hasScopedBypass(url, surface) ||
      (counts.get(bypassKey(url, surface)) ?? 0) > 0 ||
      (counts.get(bypassKey(url, undefined)) ?? 0) > 0,
    runScoped: (registration, run) => {
      const inherited = scopedBypasses.getStore();
      const scoped = new Set(inherited);
      scoped.add(bypassKey(registration.url, registration.surface));
      return scopedBypasses.run(scoped, run);
    },
  };
}

function proxyEnvSnapshotKey(env: ProxyEnvSnapshot | undefined): string {
  return JSON.stringify(env ?? EMPTY_PROXY_ENV);
}

function originFormTarget(url: URL): string {
  // URL.search omits a bare "?", while href retains the transmitted delimiter.
  const href = url.href;
  const start = href.indexOf("/", url.protocol.length + 2);
  const fragment = href.indexOf("#", start);
  return href.slice(start, fragment === -1 ? undefined : fragment);
}

function createManagedProxyResolver(
  proxyUrl: URL,
  bypassPolicy: ProxylineBypassPolicy | undefined,
  bypasses: DynamicBypassRegistry,
): ProxyResolver {
  const redactedProxyUrl = redactProxyUrl(proxyUrl);
  return {
    active: true,
    describeProxy: () => redactedProxyUrl,
    explain: (url, surface) => {
      const formattedUrl = formatUrl(url);
      if (!isProxyableUrlProtocol(new URL(url).protocol)) {
        return {
          kind: "direct",
          reason: "managed-proxy-unsupported-url-scheme",
          surface,
          url: formattedUrl,
        };
      }
      if (shouldBypassManagedProxy(bypassPolicy, bypasses, url, surface)) {
        return {
          kind: "direct",
          reason: "managed-proxy-bypass-policy",
          surface,
          url: formattedUrl,
        };
      }
      return {
        kind: "proxied",
        reason: "managed-proxy-active",
        surface,
        url: formattedUrl,
        proxyUrl: redactedProxyUrl,
      };
    },
    getProxyForUrl: (url, surface = "unknown", requestTarget) => {
      const destination = new URL(url);
      if (!isProxyableUrlProtocol(destination.protocol)) return "";
      // Low-level clients can send dot segments and other raw path spellings verbatim.
      // A bypass for a normalized URL only authorizes that origin-form request target.
      if (requestTarget !== undefined && requestTarget !== originFormTarget(destination)) {
        return proxyUrl.href;
      }
      return shouldBypassManagedProxy(bypassPolicy, bypasses, destination, surface) ? "" : proxyUrl.href;
    },
  };
}

type UndiciDispatcherOptions = Readonly<{
  proxyCa: string | undefined;
  undici: ProxylineUndiciOptions | undefined;
}>;
type UndiciProxyAgentOptions = Exclude<ConstructorParameters<typeof UndiciProxyAgent>[0], string | URL>;
type UndiciProxyClientFactory = NonNullable<
  UndiciProxyAgentOptions["clientFactory"]
>;
type UnknownFunction = (...args: unknown[]) => unknown;

function finiteNonNegativeInteger(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function finitePositiveInteger(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function snapshotUndiciOptions(
  options: ProxylineUndiciOptions | undefined,
): ProxylineUndiciOptions {
  const bodyTimeout = finiteNonNegativeInteger(options?.bodyTimeout);
  const headersTimeout = finiteNonNegativeInteger(options?.headersTimeout);
  const connect = options?.connect;
  const attemptTimeout = finitePositiveInteger(connect?.autoSelectFamilyAttemptTimeout);
  const autoSelectFamily = connect?.autoSelectFamily;
  const allowH2 = options?.allowH2;
  return {
    ...(allowH2 !== undefined ? { allowH2 } : {}),
    ...(bodyTimeout !== undefined ? { bodyTimeout } : {}),
    ...(headersTimeout !== undefined ? { headersTimeout } : {}),
    ...(autoSelectFamily !== undefined || attemptTimeout !== undefined
      ? { connect: {
          ...(autoSelectFamily !== undefined ? { autoSelectFamily } : {}),
          ...(attemptTimeout !== undefined ? { autoSelectFamilyAttemptTimeout: attemptTimeout } : {}),
        } }
      : {}),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripIpServernameFromConnectOptions(options: unknown): unknown {
  if (!isObjectRecord(options) || typeof options.servername !== "string") {
    return options;
  }
  const servername = options.servername.replace(/^\[|\]$/g, "");
  if (net.isIP(servername) === 0) {
    return options;
  }
  const next = { ...options };
  delete next.servername;
  return next;
}

function stripIpServernameFromConnect(connect: unknown): unknown {
  if (typeof connect !== "function") {
    return connect;
  }
  return (options: unknown, callback: unknown): unknown =>
    (connect as UnknownFunction)(stripIpServernameFromConnectOptions(options), callback);
}

const checkProxyServerIdentity: typeof tls.checkServerIdentity = (hostname, certificate) => {
  const normalizedHostname = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(normalizedHostname) === 6) {
    try {
      // Compare binary addresses so compressed and expanded IPv6 SAN forms remain equivalent.
      if (new X509Certificate(certificate.raw).checkIP(normalizedHostname) !== undefined) {
        return undefined;
      }
    } catch {
      // Let Node return its canonical certificate validation error below.
    }
  }
  return tls.checkServerIdentity(normalizedHostname, certificate);
};

function handlerMember(handler: Dispatcher.DispatchHandler, key: PropertyKey): unknown {
  const value = Reflect.get(handler, key);
  return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, handler, args) : value;
}

type PoolConnector = Extract<UndiciPool.Options["connect"], (...args: never[]) => unknown>;

type TunnelHandshake = { owner: symbol; retain: (socket: Duplex) => void };
const tunnelHandshake = new AsyncLocalStorage<TunnelHandshake>();

// Undici's native Agent expects its children's shutdown promises to fulfill.
class OwnedPools extends Set<UndiciPool> {
  cleanupFailures: unknown[] | undefined;

  public async retire(run: () => Promise<void>): Promise<void> {
    const failures: unknown[] = [];
    this.cleanupFailures = failures;
    try {
      await run();
      if (failures.length) throw failures[0];
    } finally {
      this.cleanupFailures = undefined;
    }
  }
}

// Undici's Agent removes pools from its origin map when a graceful close begins.
class RoutingPool extends UndiciPool {
  readonly #pools: OwnedPools;

  readonly #connecting = new Set<Duplex>();
  #cleanupFailures: unknown[] | undefined;
  #destroyReason?: Error;

  public constructor(origin: string | URL, options: UndiciPool.Options, pools: OwnedPools, tunnelOwner?: symbol) {
    const factory = options.factory ?? ((url, opts) => new UndiciClient(url, opts));
    super(origin, {
      ...options,
      factory: (url, opts: UndiciPool.Options) => {
        // The pool builds its connector from the native TLS and address-family options.
        const connect = typeof opts.connect === "function" ? this.#track(opts.connect, tunnelOwner) : opts.connect;
        return factory.call(this, url, { ...opts, connect });
      },
    });
    this.#pools = pools;
    pools.add(this);
  }

  #track(connect: PoolConnector, tunnelOwner: symbol | undefined): PoolConnector {
    const pool = this;
    return function (this: unknown, options, callback) {
      let pending: Duplex | undefined;
      let completed = false;
      const retain = (socket: Duplex) => {
        if (completed) return;
        pending = socket;
        if (pool.#destroyReason) socket.destroy(pool.#destroyReason);
        else pool.#connecting.add(socket);
      };
      const invoke = () => connect.call(this, options, function (this: unknown, ...args) {
        completed = true;
        if (pending) pool.#connecting.delete(pending);
        return Reflect.apply(callback, this, args);
      });
      const result: unknown = tunnelOwner ? tunnelHandshake.run({ owner: tunnelOwner, retain }, invoke) : invoke();
      if (result instanceof net.Socket) retain(result);
      return result;
    };
  }

  public override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    if (!handler || typeof handler !== "object") return super.dispatch(options, handler);
    const pool = this;
    const guarded = new Proxy<Dispatcher.DispatchHandler>(Object.create(handler), {
      get(_target, key) {
        const failures = pool.#cleanupFailures;
        if (key === "onResponseError" && failures) {
          // Pool.destroy walks the queue synchronously. Let it notify every remaining caller.
          return (...args: unknown[]) => {
            try { return Reflect.apply(Reflect.get(handler, key) as UnknownFunction, handler, args); }
            catch (error) { failures.push(error); return undefined; }
          };
        }
        return handlerMember(handler, key);
      },
      set(_target, key, value) { return Reflect.set(handler, key, value, handler); },
    });
    return super.dispatch(options, guarded);
  }

  public override close(): Promise<void>;
  public override close(callback: () => void): void;
  public override close(callback?: () => void): Promise<void> | void {
    if (callback === undefined) return super.close();
    return super.close(this.#releaseAfter(callback));
  }

  public override destroy(): Promise<void>;
  public override destroy(error: Error | null): Promise<void>;
  public override destroy(callback: () => void): void;
  public override destroy(error: Error | null, callback: () => void): void;
  public override destroy(
    errorOrCallback?: Error | null | (() => void),
    callback?: () => void,
  ): Promise<void> | void {
    const error = typeof errorOrCallback === "function" ? null : errorOrCallback ?? null;
    const done = typeof errorOrCallback === "function" ? errorOrCallback : callback;
    if (done === undefined) return super.destroy(error);
    if (typeof done !== "function") return super.destroy(error, done);
    this.#destroyReason ??= error ?? new undiciErrors.ClientDestroyedError();
    const previous = this.#cleanupFailures;
    const parentFailures = this.#pools.cleanupFailures;
    const failures = parentFailures ?? [];
    this.#cleanupFailures = failures;
    try {
      super.destroy(this.#destroyReason, this.#releaseAfter(function (this: unknown, ...args: unknown[]) {
        if (parentFailures || failures.length === 0) Reflect.apply(done, this, args);
      }));
      if (!parentFailures && failures.length) throw failures[0];
    } finally {
      this.#cleanupFailures = previous;
      for (const socket of this.#connecting) socket.destroy(this.#destroyReason);
      this.#connecting.clear();
    }
  }

  #releaseAfter(callback: () => void): () => void {
    if (typeof callback !== "function") return callback;
    const pool = this;
    return function (this: unknown, ...args: unknown[]) {
      pool.#pools.delete(pool);
      Reflect.apply(callback, this, args);
    };
  }
}

type TunnelOptions = Omit<Dispatcher.ConnectOptions, "origin">;
type TunnelCallback = (err: Error | null, data: Dispatcher.ConnectData) => void;

class TunnelEndpointPool extends RoutingPool {
  readonly #owner: symbol | undefined;

  public constructor(origin: string | URL, options: UndiciPool.Options, pools: OwnedPools, owner?: symbol) {
    super(origin, options, pools);
    this.#owner = owner;
  }

  public override connect(options: TunnelOptions): Promise<Dispatcher.ConnectData>;
  public override connect(options: TunnelOptions, callback: TunnelCallback): void;
  public override connect(options: TunnelOptions, callback?: TunnelCallback): Promise<Dispatcher.ConnectData> | void {
    if (callback !== undefined) return super.connect(options, callback);
    const handshake = tunnelHandshake.getStore();
    const connected = super.connect(options);
    if (!handshake || handshake.owner !== this.#owner) return connected;
    // ProxyAgent starts origin TLS after awaiting this CONNECT. Its connector returns a promise.
    return connected.then(response => {
      if (response.statusCode === 200) handshake.retain(response.socket);
      return response;
    });
  }
}

// Undici selects HTTP/2 :authority from Host, and adds an HTTP/1-only hint before ALPN.
class ProxyConnectPool extends TunnelEndpointPool {
  public override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const headers = options.headers;
    if (options.method === "CONNECT" && isObjectRecord(headers)) {
      const tunnelHeaders = { ...headers, host: options.path };
      if (headers["proxy-connection"] === "keep-alive") Reflect.deleteProperty(tunnelHeaders, "proxy-connection");
      return super.dispatch({ ...options, headers: tunnelHeaders }, handler);
    }
    return super.dispatch(options, handler);
  }
}

// Store the promise before a child can call back into its owner's destroy().
class DispatcherDestruction {
  #result: Promise<void> | undefined;

  public run(start: () => Promise<void>): Promise<void> {
    if (this.#result === undefined) {
      let settle!: (result: Promise<void>) => void;
      this.#result = new Promise<void>(resolve => { settle = resolve; });
      settle(start());
    }
    return this.#result;
  }
}

class DirectAgent extends UndiciAgent {
  readonly #pools: OwnedPools;
  readonly #destruction = new DispatcherDestruction();

  public constructor(options: ProxylineUndiciOptions | undefined) {
    const pools = new OwnedPools();
    super({ ...options, factory: (origin, poolOptions) => new RoutingPool(origin, poolOptions, pools) });
    this.#pools = pools;
  }

  public override destroy(): Promise<void>;
  public override destroy(error: Error | null): Promise<void>;
  public override destroy(callback: () => void): void;
  public override destroy(error: Error | null, callback: () => void): void;
  public override destroy(
    errorOrCallback?: Error | null | (() => void),
    callback?: (error?: Error | null, value?: null) => void,
  ): Promise<void> | void {
    const error = typeof errorOrCallback === "function" ? null : errorOrCallback ?? null;
    const done = typeof errorOrCallback === "function" ? errorOrCallback : callback;
    // Use Undici's own promise adapter to preserve its native fulfillment value.
    if (done === undefined) return super.destroy(error);
    if (typeof done !== "function") return super.destroy(error, done);
    const destroying = this.#destruction.run(() => this.#pools.retire(async () => {
      // Mark the native agent destroyed before its detached pools notify their handlers.
      const parent = new Promise<void>((resolve, reject) => {
        super.destroy(error, (cause?: Error | null) => cause ? reject(cause) : resolve());
      });
      await Promise.all([parent, ...Array.from(this.#pools, pool => pool.destroy(error))]);
      this.#pools.clear();
    }));
    destroying.then(() => done(null, null), cause => done(cause, null));
  }
}

function createProxyClientFactory(
  Pool: typeof RoutingPool,
  pools: OwnedPools,
  tunnelOwner: symbol,
  defaults?: ProxylineUndiciOptions,
): UndiciProxyClientFactory {
  const { headersTimeout, bodyTimeout } = defaults ?? {};
  return (origin: URL, options: object): Dispatcher => {
    const clientOptions = isObjectRecord(options)
      ? { ...options, connect: stripIpServernameFromConnect(options.connect) }
      : options;
    return new Pool(
      origin,
      {
        ...(headersTimeout === undefined ? {} : { headersTimeout }),
        ...(bodyTimeout === undefined ? {} : { bodyTimeout }),
        ...clientOptions,
      } as UndiciPool.Options,
      pools,
      tunnelOwner,
    );
  };
}

function createUndiciProxyAgent(
  proxyUrl: string,
  options: UndiciDispatcherOptions,
  pools: OwnedPools,
): UndiciProxyAgent {
  const endpoint = new URL(proxyUrl);
  const tunnelOwner = Symbol();
  const token = resolveProxyAuthorization(endpoint);
  const proxyHostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  const connect = options.undici?.connect;
  const proxyTls =
    connect !== undefined || options.proxyCa !== undefined || net.isIP(proxyHostname) === 6
      ? {
          ...connect,
          ...(options.proxyCa !== undefined ? { ca: options.proxyCa } : {}),
          ...(net.isIP(proxyHostname) === 6 ? { checkServerIdentity: checkProxyServerIdentity } : {}),
        }
      : undefined;
  return new UndiciProxyAgent({
    ...options.undici,
    uri: proxyUrl,
    ...(token === undefined ? {} : { token }),
    // Application timeouts belong to the request pool. The CONNECT exchange has its own lifetime.
    clientFactory: createProxyClientFactory(endpoint.protocol === "https:" ? ProxyConnectPool : TunnelEndpointPool, pools, tunnelOwner),
    factory: createProxyClientFactory(RoutingPool, pools, tunnelOwner, options.undici),
    ...(proxyTls !== undefined ? { proxyTls } : {}),
  } as ConstructorParameters<typeof UndiciProxyAgent>[0]);
}

function normalizeUndiciDispatchOptions(
  options: Dispatcher.DispatchOptions,
): Dispatcher.DispatchOptions {
  let path = options.path;
  if (options.origin !== undefined && /^https?:\/\//i.test(path)) {
    const absolute = new URL(path);
    path = originFormTarget(absolute);
  }
  const { query } = options;
  if (query == null) return path === options.path ? options : { ...options, path };
  if (path.includes("?") || path.includes("#")) {
    throw new Error('Query params cannot be passed when url already contains "?" or "#".');
  }
  // Serialize once so policy and transport see the same data, including repeated keys.
  const serialized = stringifyQuery(query);
  const result = { ...options, path: serialized ? path + "?" + serialized : path };
  delete result.query;
  return result;
}

// Undici reads headers before it copies the options and constructs the absolute-form target.
// A view keeps those reads, their receiver, and property enumeration on the caller's object.
function httpForwardOptions(options: Dispatcher.DispatchOptions): Dispatcher.DispatchOptions {
  return new Proxy<Dispatcher.DispatchOptions>(Object.create(options), {
    get(_target, key) {
      const value = Reflect.get(options, key);
      if (key !== "origin" || !(typeof value === "string" || value instanceof URL)) return value;
      const raw = typeof value === "string" ? value : value.toString();
      return /^https?:\/\/[^/?#]+\/$/i.test(raw) ? raw.slice(0, -1) : value;
    },
    ownKeys: () => Reflect.ownKeys(options),
    getOwnPropertyDescriptor(_target, key) {
      const field = Reflect.getOwnPropertyDescriptor(options, key);
      return field && { ...field, configurable: true };
    },
  });
}

function reportDispatchError(
  handler: Dispatcher.DispatchHandler,
  error: unknown,
): boolean {
  const compatibleHandler = handler as CompatibleDispatchHandler;
  const modern = compatibleHandler?.onResponseError;
  if (typeof modern === "function") {
    Reflect.apply(modern, handler, [null, error]);
    return false;
  }
  const legacy = compatibleHandler?.onError;
  if (typeof legacy === "function") {
    Reflect.apply(legacy, handler, [error]);
    return false;
  }
  throw error;
}

function dispatchToProxy(target: UndiciProxyAgent, options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
  if (handler === null || typeof handler !== "object") return target.dispatch(options, handler);
  // ProxyAgent prepares headers and copies the options before its inner agent sees the handler.
  // Once the handler is consulted, that agent owns error delivery, including callback exceptions.
  let delegated = false;
  const downstream = new Proxy<Dispatcher.DispatchHandler>(Object.create(handler), {
    get(_target, key) {
      delegated = true;
      return handlerMember(handler, key);
    },
    set(_target, key, value) {
      delegated = true;
      return Reflect.set(handler, key, value, handler);
    },
  });
  try {
    return target.dispatch(options, downstream);
  } catch (error) {
    if (delegated) throw error;
    return reportDispatchError(handler, error);
  }
}

class RoutingDispatcher extends Dispatcher {
  public readonly [PROXYLINE_DISPATCHER_BRAND] = true;
  readonly #directDispatcher: UndiciAgent;
  readonly #dispatcherOptions: UndiciDispatcherOptions;
  readonly #pools = new OwnedPools();
  readonly #proxyDispatchers = new Map<string, UndiciProxyAgent>();
  readonly #resolver: ProxyResolver;
  #closedError: Error | undefined;
  #closing: Promise<void> | undefined;
  readonly #destruction = new DispatcherDestruction();

  public constructor(resolver: ProxyResolver, dispatcherOptions: UndiciDispatcherOptions) {
    super();
    this.#resolver = resolver;
    this.#dispatcherOptions = dispatcherOptions;
    this.#directDispatcher = new UndiciAgent({
      ...dispatcherOptions.undici,
      factory: (origin, options) => new RoutingPool(origin, options, this.#pools),
    });
  }

  public override request<T = null>(options: Dispatcher.RequestOptions<T>, callback: RequestCallback<T>): void;
  public override request<T = null>(options: Dispatcher.RequestOptions<T>): Promise<Dispatcher.ResponseData<T>>;
  public override request<T = null>(
    options: Dispatcher.RequestOptions<T>, callback?: RequestCallback<T>,
  ): void | Promise<Dispatcher.ResponseData<T>> {
    if (options === null || typeof options !== "object") return Reflect.apply(super.request, this, [options, callback]);
    // Some Undici versions spread the options after subscribing the request handler to its signal.
    // Defer that copy until dispatch has the handler and can release its signal and upload on error.
    let signalRead = false;
    let signalFailure: { error: unknown } | undefined;
    const fields = new Proxy<Dispatcher.RequestOptions<T>>(Object.create(options), {
      get(_target, key) {
        if (key !== "signal") return Reflect.get(options, key);
        try {
          const signal = options.signal;
          signalRead = true;
          return signal;
        } catch (error) {
          if (!signalRead) throw error;
          // A second read happens after admission on versions with queued cancellation.
          signalFailure = { error };
          return undefined;
        }
      },
    });
    const submit = (outgoing: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => {
      if (signalFailure !== undefined) return reportDispatchError(handler, signalFailure.error);
      if (outgoing === fields) return this.dispatch(options, handler);
      let copied: Dispatcher.DispatchOptions;
      try {
        copied = { ...options, ...outgoing };
      } catch (error) {
        return reportDispatchError(handler, error);
      }
      return this.dispatch(copied, handler);
    };
    return Reflect.apply(super.request, { dispatch: submit }, [fields, callback]);
  }

  public override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    if (this.#closedError !== undefined) return reportDispatchError(handler, this.#closedError);
    let proxy: UndiciProxyAgent | undefined;
    let outgoing: Dispatcher.DispatchOptions;
    try {
      outgoing = normalizeUndiciDispatchOptions(options);
      const url = resolveUndiciDispatchUrl(outgoing);
      const proxyUrl = url === undefined ? "" : this.#resolver.getProxyForUrl(url, "undici", outgoing.path);
      // A bypass callback may synchronously close the dispatcher.
      if (this.#closedError !== undefined) throw this.#closedError;
      if (proxyUrl !== "") {
        proxy = this.#proxyDispatcher(proxyUrl);
        if (url?.startsWith("http:")) outgoing = httpForwardOptions(outgoing);
      }
    } catch (error) {
      return reportDispatchError(handler, error);
    }
    return proxy === undefined ? this.#directDispatcher.dispatch(outgoing, handler) : dispatchToProxy(proxy, outgoing, handler);
  }

  public override close(callback: () => void): void;
  public override close(): Promise<void>;
  public override close(callback?: () => void): Promise<void> | void {
    const closing = this.#closing ??= this.#closeAll();
    if (callback === undefined) {
      return closing;
    }
    closing.then(callback, callback);
  }

  public override destroy(): Promise<void>;
  public override destroy(error: Error | null): Promise<void>;
  public override destroy(callback: () => void): void;
  public override destroy(error: Error | null, callback: () => void): void;
  public override destroy(
    errorOrCallback?: Error | null | (() => void),
    callback?: () => void,
  ): Promise<void> | void {
    const error = typeof errorOrCallback === "function" ? null : errorOrCallback ?? null;
    const destroyCallback = typeof errorOrCallback === "function" ? errorOrCallback : callback;
    const destroying = this.#destruction.run(() => this.#pools.retire(() => this.#destroyAll(error)));
    if (destroyCallback === undefined) {
      return destroying;
    }
    destroying.then(destroyCallback, destroyCallback);
  }

  #proxyDispatcher(proxyUrl: string): UndiciProxyAgent {
    const existing = this.#proxyDispatchers.get(proxyUrl);
    if (existing !== undefined) {
      return existing;
    }
    const dispatcher = createUndiciProxyAgent(proxyUrl, this.#dispatcherOptions, this.#pools);
    this.#proxyDispatchers.set(proxyUrl, dispatcher);
    return dispatcher;
  }

  async #closeAll(): Promise<void> {
    this.#closedError ??= new undiciErrors.ClientClosedError();
    const proxyDispatchers = [...this.#proxyDispatchers.values()];
    await Promise.all([
      this.#directDispatcher.close(),
      ...proxyDispatchers.map((dispatcher) => dispatcher.close()),
    ]);
    this.#proxyDispatchers.clear();
  }

  async #destroyAll(error: Error | null): Promise<void> {
    this.#closedError ??= error ?? new undiciErrors.ClientDestroyedError();
    const proxyDispatchers = [...this.#proxyDispatchers.values()];
    await Promise.all([
      // ProxyAgent can replace the error before it reaches its pending or draining pools.
      ...Array.from(this.#pools, pool => pool.destroy(error)),
      this.#directDispatcher.destroy(error),
      ...proxyDispatchers.map((dispatcher) => dispatcher.destroy(error)),
    ]);
    this.#pools.clear();
    this.#proxyDispatchers.clear();
  }
}

function resolveUndiciDispatchUrl(options: Dispatcher.DispatchOptions): string | undefined {
  if (options.origin !== undefined) {
    const origin = options.origin.toString().replace(/\/$/, "");
    const path = options.path.startsWith("/") ? options.path : `/${options.path}`;
    return new URL(`${origin}${path}`).href;
  }
  try {
    return new URL(options.path).href;
  } catch {
    return undefined;
  }
}

function inheritedSetter(object: object, key: PropertyKey) {
  for (let target = Object.getPrototypeOf(object); target !== null; target = Object.getPrototypeOf(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor) return descriptor.set ? { target, get: descriptor.get, set: descriptor.set } : undefined;
  }
  return undefined;
}

function matchesPropertyDescriptor(current: PropertyDescriptor | undefined, expected: PropertyDescriptor): boolean {
  return current !== undefined && current.configurable === expected.configurable &&
    current.enumerable === expected.enumerable && current.writable === expected.writable &&
    current.value === expected.value && current.get === expected.get && current.set === expected.set;
}

function patchProperty<T extends object, K extends keyof T>(
  runtime: RuntimeInstall, object: T, key: K, installed: T[K],
): void {
  const previous = object[key];
  if (previous === installed) return;
  if (Object.hasOwn(object, key)) {
    runtime.restore.push(() => {
      if (object[key] === installed) object[key] = previous;
    });
    object[key] = installed;
    return;
  }

  const inherited = inheritedSetter(object, key);
  const own = () => Object.getOwnPropertyDescriptor(object, key);
  const stillOwn = (expected: PropertyDescriptor) => matchesPropertyDescriptor(own(), expected);
  const restoreForeignOwn = (descriptor: PropertyDescriptor) => {
    if ("value" in descriptor) {
      if (descriptor.writable && descriptor.value === installed) object[key] = previous;
    } else {
      const value = object[key];
      const after = own();
      if (after && "value" in after) {
        if (after.writable && after.value === installed) object[key] = previous;
      } else if (descriptor.set && value === installed && matchesPropertyDescriptor(after, descriptor)) {
        object[key] = previous;
      }
    }
  };
  let installedShadow: PropertyDescriptor | undefined;
  let restoreShadow: PropertyDescriptor | undefined;
  const clearRestoreShadow = () => {
    if (!restoreShadow) return;
    if (stillOwn(restoreShadow)) {
      const value = object[key];
      const after = own();
      if (matchesPropertyDescriptor(after, restoreShadow)) {
        if (value === previous || value === installed) delete object[key];
      } else if (after) {
        restoreForeignOwn(after);
      }
    }
    restoreShadow = undefined;
  };
  runtime.restore.push(() => {
    clearRestoreShadow();
    if (installedShadow && stillOwn(installedShadow)) {
      const value = object[key];
      if (stillOwn(installedShadow)) {
        if (value !== installed) return;
        if (!installedShadow.configurable) {
          object[key] = previous;
          return;
        }
        delete object[key];
      }
    }
    installedShadow = undefined;
    const foreign = own();
    if (foreign) {
      restoreForeignOwn(foreign);
      return;
    }
    if (!inherited) return;
    const sameSetter = () => {
      const current = inheritedSetter(object, key);
      return current?.target === inherited.target && current?.get === inherited.get && current?.set === inherited.set;
    };
    if (!sameSetter()) return;
    const value = object[key];
    const materialized = own();
    if (materialized) {
      restoreForeignOwn(materialized);
      return;
    }
    if (value !== installed || !sameSetter()) return;
    try {
      object[key] = previous;
    } finally {
      // The setter can recreate a shadow and its getter can fail on the first cleanup attempt.
      const shadow = own();
      if (shadow?.configurable) {
        restoreShadow = shadow;
        clearRestoreShadow();
      }
    }
  });
  try {
    object[key] = installed;
  } finally {
    installedShadow = own();
  }
}

function installRuntime(
  resolver: ProxyResolver,
  mode: ProxylineOptions["mode"],
  proxyCa: string | undefined,
  options: {
    ambientEnv: ProxyEnvSnapshot | undefined;
    bypassPolicy: ProxylineBypassPolicy | undefined;
    proxyUrl: URL | undefined;
    undici: ProxylineUndiciOptions | undefined;
    onEvent: ProxylineOptions["onEvent"];
  },
): RuntimeInstall {
  const state = runtimeState();
  if (state.runtime !== undefined) {
    throw new ProxylineError("RUNTIME_ALREADY_ACTIVE", "Proxyline already has an active runtime.");
  }
  const requestOwner: NodeRequestOwner = { agents: new Set(), closed: false };
  const nodeResolver: ProxyResolver = {
    ...resolver,
    getProxyForUrl: (...args) => {
      assertNodeRequestOwnerActive(requestOwner);
      const route = resolver.getProxyForUrl(...args);
      assertNodeRequestOwnerActive(requestOwner);
      return route;
    },
  };
  const nodeHttpAgent = createNodeProxyAgent(nodeResolver, proxyCa, "http", requestOwner);
  const nodeHttpsAgent = createNodeProxyAgent(nodeResolver, proxyCa, "https", requestOwner);
  const originalDispatcher = getGlobalDispatcher();
  const installedDispatcher = new RoutingDispatcher(resolver, {
    proxyCa,
    undici: options.undici,
  });
  const runtime: RuntimeInstall = {
    ambientEnv: options.ambientEnv,
    bypassPolicy: options.bypassPolicy,
    installedDispatcher,
    mode,
    onEvent: options.onEvent,
    nodeHttpAgent,
    nodeHttpsAgent,
    requestOwner,
    restore: [],
    restorePending: false,
    proxyCa,
    proxyUrl: options.proxyUrl?.href,
    undiciOptions: options.undici,
  };
  state.runtime = runtime;
  try {
    patchProperty(runtime, http, "globalAgent", nodeHttpAgent);
    patchProperty(runtime, https, "globalAgent", nodeHttpsAgent as unknown as typeof https.globalAgent);
    for (const method of ["request", "get"] as const) {
      patchProperty(runtime, http, method, bindNodeHttpMethod(http[method], () =>
        createNodeProxyAgent(nodeResolver, proxyCa, "http", requestOwner), requestOwner));
      patchProperty(runtime, https, method, bindNodeHttpMethod(https[method], () =>
        createNodeProxyAgent(nodeResolver, proxyCa, "https", requestOwner), requestOwner));
    }
    runtime.restore.push(() => {
      if (getGlobalDispatcher() === installedDispatcher) setGlobalDispatcher(originalDispatcher);
    });
    setGlobalDispatcher(installedDispatcher);
    patchProperty(runtime, globalThis, "fetch", proxylineFetch);
    patchProperty(runtime, globalThis, "FormData", proxylineFormData);
    patchProperty(runtime, globalThis, "Headers", proxylineHeaders);
    patchProperty(runtime, globalThis, "Request", proxylineRequest);
    patchProperty(runtime, globalThis, "Response", proxylineResponse);
  } catch (error) {
    stopRuntime(runtime);
    throw error;
  }
  return runtime;
}

function stopRuntime(runtime: RuntimeInstall): void {
  const state = runtimeState();
  if (state.runtime !== runtime || runtime.destroying) return;
  // Host setters and resource destructors can call installProxyline during teardown.
  runtime.restorePending = true;
  runtime.destroying = true;
  try {
    restoreAndDestroyRuntime(runtime);
    delete state.runtime;
    delete state.handle;
  } finally {
    runtime.destroying = false;
  }
}

function restoreAndDestroyRuntime(runtime: RuntimeInstall): void {
  const errors: unknown[] = [];
  const pending = runtime.restore.splice(0).reverse();
  for (const restore of pending) {
    try {
      restore();
    } catch (error) {
      runtime.restore.unshift(restore);
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Failed to restore Proxyline globals.");
  runtime.requestOwner.closed = true;
  runtime.pendingDestruction ??= new Set<http.Agent | Dispatcher>([
    ...runtime.requestOwner.agents, runtime.installedDispatcher, runtime.nodeHttpAgent, runtime.nodeHttpsAgent,
  ]);
  // Request close listeners must not race teardown for ownership of these agents.
  runtime.requestOwner.agents.clear();
  for (const resource of runtime.pendingDestruction) {
    try {
      const completion = resource.destroy();
      if (completion !== undefined) {
        void Promise.resolve(completion).catch(() => emit(runtime.onEvent, {
          type: "warning", code: "RUNTIME_CLEANUP_FAILED",
          message: "An owned runtime resource failed to finish shutting down.",
        }));
      }
      runtime.pendingDestruction.delete(resource);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 0) throw new AggregateError(errors, "Failed to destroy Proxyline resources.");
}

export function installProxyline(options: ProxylineOptions): ProxylineHandle {
  const state = runtimeState();
  const mode = options.mode;
  const proxyUrl = mode === "managed" ? normalizeProxyUrl(options.proxyUrl) : undefined;
  const ambientEnv = proxyUrl === undefined ? readProxyEnv() : undefined;
  if (mode === "managed" && proxyUrl === undefined) {
    throw new ProxylineError(
      "MANAGED_PROXY_URL_REQUIRED",
      "Proxyline managed mode requires an explicit proxyUrl.",
    );
  }

  // Installation can fail before a handle exists. Retry its outstanding rollback first.
  if (state.runtime?.restorePending && state.handle === undefined) stopRuntime(state.runtime);
  const activePolicy = options.ifActive ?? "error";
  const { runtime: activeRuntime, handle: activeHandle } = state;
  if (activeRuntime !== undefined && activePolicy !== "replace") {
    if (
      activePolicy === "reuse-compatible" &&
      activeHandle !== undefined &&
      !activeRuntime.restorePending &&
      activeRuntime.mode === mode &&
      activeRuntime.proxyUrl === proxyUrl?.href &&
      proxyEnvSnapshotKey(activeRuntime.ambientEnv) === proxyEnvSnapshotKey(ambientEnv) &&
      activeRuntime.proxyCa === resolveProxyTlsCa(options.proxyTls) &&
      (mode !== "managed" || activeRuntime.bypassPolicy === options.bypassPolicy) &&
      JSON.stringify(activeRuntime.undiciOptions ?? {}) === JSON.stringify(snapshotUndiciOptions(options.undici)) &&
      state.runtime === activeRuntime && !activeRuntime.restorePending
    ) {
      return activeHandle;
    }
    throw new ProxylineError("RUNTIME_ALREADY_ACTIVE", "Proxyline already has an active runtime.");
  }
  const proxyCa = resolveProxyTlsCa(options.proxyTls);
  const undici = snapshotUndiciOptions(options.undici);
  const bypassPolicy = mode === "managed" ? options.bypassPolicy : undefined;
  const onEvent = options.onEvent;
  if (activePolicy === "replace") state.handle?.stop();

  let stopped = false;
  const dynamicBypasses = createDynamicBypassRegistry();
  const resolver =
    proxyUrl !== undefined
      ? createManagedProxyResolver(proxyUrl, bypassPolicy, dynamicBypasses)
      : createAmbientProxyResolver(ambientEnv ?? EMPTY_PROXY_ENV);
  const redactedProxyUrl = resolver.describeProxy();
  const hasActiveProxy = resolver.active;
  const runtime = hasActiveProxy
    ? installRuntime(
        resolver,
        mode,
        proxyCa,
        {
          ambientEnv,
          bypassPolicy,
          proxyUrl,
          undici,
          onEvent,
        },
      )
    : undefined;

  const handle: ProxylineHandle = {
    mode,
    active: hasActiveProxy,
    ...(redactedProxyUrl ? { proxyUrl: redactedProxyUrl } : {}),
    createNodeAgent: () => {
      if (!hasActiveProxy || stopped) {
        return createDirectNodeAgent();
      }
      return createNodeProxyAgent(resolver, proxyCa);
    },
    createUndiciDispatcher: () =>
      stopped || !hasActiveProxy
        ? new DirectAgent(undici)
        : new RoutingDispatcher(resolver, { proxyCa, undici }),
    createWebSocketAgent: () => {
      if (!hasActiveProxy || stopped) {
        return createDirectNodeAgent();
      }
      return createNodeProxyAgent(resolver, proxyCa);
    },
    explain: (url, explainOptions) => {
      const decision =
        stopped
          ? {
              kind: "direct" as const,
              reason: "runtime-stopped",
              surface: explainOptions?.surface ?? "unknown",
              url: formatUrl(url),
            }
          : resolver.explain(url, explainOptions?.surface ?? "unknown");
      emit(onEvent, { type: "decision", decision });
      return decision;
    },
    registerBypass: (registration) => {
      if (stopped || proxyUrl === undefined) {
        return () => {};
      }
      return dynamicBypasses.add(registration);
    },
    stop: () => {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        if (runtime !== undefined) stopRuntime(runtime);
      } catch (error) {
        stopped = false;
        throw error;
      }
      emit(onEvent, { type: "runtime.stopped", mode });
    },
    withBypass: (registration, run) => {
      if (stopped || proxyUrl === undefined) {
        return run();
      }
      return dynamicBypasses.runScoped(registration, run);
    },
  };

  if (hasActiveProxy) state.handle = handle;
  emit(onEvent, {
    type: "runtime.installed",
    mode,
    active: hasActiveProxy,
    ...(redactedProxyUrl ? { proxyUrl: redactedProxyUrl } : {}),
  });
  return handle;
}

export const installGlobalProxy = installProxyline;
