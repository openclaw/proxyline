import { connectFailureMessage, ConnectResponseReader } from "./connect-response.js";
import net from "node:net";
import tls from "node:tls";
import { connectToProxy, discardProxySocket, type ProxyConnectOptions } from "./proxy-socket.js";
import { ProxylineError, resolveProxyAuthorization, type ProxylineTlsOptions, redactProxyUrl } from "./shared.js";

export type OpenProxyConnectTunnelOptions = Readonly<{
  proxyUrl: string | URL;
  proxyTls?: ProxylineTlsOptions;
  proxyConnect?: ProxyConnectOptions;
  targetHost: string;
  targetPort: number;
  /**
   * Overall budget for the CONNECT handshake.
   * Omit for the default (30s). Pass `0` (or a negative value) for no timeout.
   */
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

/** Default CONNECT handshake budget when `timeoutMs` is omitted. */
export const DEFAULT_PROXY_CONNECT_TIMEOUT_MS = 30_000;

/**
 * Resolve the CONNECT timeout to apply.
 * - `undefined` → default 30s
 * - `<= 0` → no timeout (unbounded)
 * - positive → truncated milliseconds
 */
export function resolveProxyConnectTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) {
    return DEFAULT_PROXY_CONNECT_TIMEOUT_MS;
  }
  return timeoutMs > 0 ? Math.trunc(timeoutMs) : undefined;
}

export function isSuccessfulConnectStatus(statusLine: string): boolean {
  return /^HTTP\/1\.[01] 2\d\d(?: |$)/.test(statusLine);
}
// Node reduces a timeout above this limit to one millisecond.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function scheduleConnectTimeout(ms: number, expire: () => void): () => void {
  const deadline = performance.now() + ms;
  let timer: NodeJS.Timeout;
  const arm = (remaining: number): void => {
    if (remaining > MAX_TIMER_DELAY_MS) {
      timer = setTimeout(() => arm(deadline - performance.now()), MAX_TIMER_DELAY_MS);
    } else {
      timer = setTimeout(expire, Math.max(1, remaining));
    }
  };
  arm(ms);
  return () => clearTimeout(timer);
}

const INVALID_CONNECT_AUTHORITY_PATTERN = /[\u0000-\u0020\u007f]/;
const INVALID_CONNECT_HOST_DELIMITER_PATTERN = /[/:?#@\\]/;

type ProxySocket = net.Socket | tls.TLSSocket;

export function formatConnectAuthority(targetHost: string, targetPort: number): string {
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65_535) {
    throw new ProxylineError("INVALID_CONNECT_TARGET", `Invalid CONNECT target port: ${targetPort}`);
  }
  if (!targetHost || INVALID_CONNECT_AUTHORITY_PATTERN.test(targetHost)) {
    throw new ProxylineError("INVALID_CONNECT_TARGET", "CONNECT target host is empty or unsafe.");
  }
  const unbracketedHost =
    targetHost.startsWith("[") && targetHost.endsWith("]")
      ? targetHost.slice(1, -1)
      : targetHost;
  if (net.isIP(unbracketedHost) === 6) {
    return `[${unbracketedHost}]:${targetPort}`;
  }
  if (targetHost.includes("[") || targetHost.includes("]")) {
    throw new ProxylineError("INVALID_CONNECT_TARGET", "CONNECT target host has invalid brackets.");
  }
  if (targetHost.includes(":") || INVALID_CONNECT_HOST_DELIMITER_PATTERN.test(targetHost)) {
    throw new ProxylineError("INVALID_CONNECT_TARGET", "CONNECT target host is not a host name.");
  }
  return `${targetHost}:${targetPort}`;
}

function assertSupportedConnectProxyProtocol(proxy: URL): void {
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new ProxylineError(
      "UNSUPPORTED_PROXY_PROTOCOL",
      `CONNECT tunnels support http:// and https:// proxy endpoints: ${proxy.protocol}`,
    );
  }
}

function writeConnectRequest(socket: net.Socket, target: string, authorization: string | undefined): void {
  const headers = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, "Proxy-Connection: Keep-Alive"];
  if (authorization !== undefined) {
    headers.push(`Proxy-Authorization: ${authorization}`);
  }
  socket.write([...headers, "", ""].join("\r\n"));
}

function failConnect(proxy: URL, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new ProxylineError("CONNECT_FAILED", `Proxy CONNECT failed via ${redactProxyUrl(proxy)}: ${message}`);
}

export async function openProxyConnectTunnel(
  options: OpenProxyConnectTunnelOptions,
): Promise<ProxySocket> {
  const proxyUrl = options.proxyUrl;
  const proxy = new URL(proxyUrl instanceof URL ? proxyUrl.href : proxyUrl);
  assertSupportedConnectProxyProtocol(proxy);
  const target = formatConnectAuthority(options.targetHost, options.targetPort);
  const signal = options.signal;

  return await new Promise<ProxySocket>((resolve, reject) => {
    let settled = false;
    const response = new ConnectResponseReader();
    let cancelTimeout: (() => void) | undefined;
    let socket: ProxySocket | undefined;
    let authorization: string | undefined;

    const cleanup = (): void => {
      cancelTimeout?.();
      cancelTimeout = undefined;
      socket?.off("readable", onReadable);
      socket?.off("error", onError);
      socket?.off("end", onClosed);
      socket?.off("close", onClosed);
      socket?.off("connect", onConnected);
      socket?.off("secureConnect", onConnected);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (socket !== undefined) discardProxySocket(socket);
      reject(error instanceof ProxylineError ? error : failConnect(proxy, error));
    };

    const succeed = (connectedSocket: ProxySocket, tunneledBytes: Buffer | undefined): void => {
      if (settled) {
        connectedSocket.destroy();
        return;
      }
      settled = true;
      cleanup();
      if (tunneledBytes !== undefined && tunneledBytes.length > 0) {
        connectedSocket.unshift(tunneledBytes);
      }
      resolve(connectedSocket);
    };

    const onConnected = (): void => {
      if (socket === undefined) {
        fail(new Error("proxy socket missing after connect"));
        return;
      }
      try {
        writeConnectRequest(socket, target, authorization);
      } catch (error) {
        fail(error);
      }
    };

    const onReadable = (): void => {
      // Keep the socket out of flowing mode until the caller owns the tunnel.
      const chunk: Buffer | null = socket?.read() ?? null;
      if (chunk === null) {
        return;
      }
      let head;
      try {
        head = response.read(chunk);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (head === undefined) return;
      const { statusLine, tail: tunneledBytes } = head;
      if (!isSuccessfulConnectStatus(statusLine)) {
        fail(new Error(connectFailureMessage(statusLine)));
        return;
      }

      if (socket === undefined) {
        fail(new Error("proxy socket missing after CONNECT response"));
        return;
      }
      succeed(socket, tunneledBytes);
    };

    const onError = (error: Error): void => {
      fail(error);
    };

    const onClosed = (): void => {
      fail(new Error("proxy socket closed before CONNECT response"));
    };

    const onAbort = (): void => {
      fail(signal?.reason ?? new Error("proxy CONNECT aborted"));
    };

    try {
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const connectTimeoutMs = resolveProxyConnectTimeoutMs(options.timeoutMs);
      if (settled) return;
      const proxyTls = options.proxyTls;
      if (settled) return;
      const proxyConnect = options.proxyConnect;
      if (settled) return;
      authorization = resolveProxyAuthorization(proxy);
      if (connectTimeoutMs !== undefined && Number.isFinite(connectTimeoutMs)) {
        cancelTimeout = scheduleConnectTimeout(connectTimeoutMs, () => {
          fail(new Error(`proxy CONNECT timed out after ${connectTimeoutMs}ms`));
        });
      }
      socket = connectToProxy(proxy, proxyTls, proxyConnect);
      if (settled) {
        discardProxySocket(socket);
        return;
      }
      socket.once(proxy.protocol === "https:" ? "secureConnect" : "connect", onConnected);
      socket.on("readable", onReadable);
      socket.once("error", onError);
      socket.once("end", onClosed);
      socket.once("close", onClosed);
    } catch (error) {
      fail(error);
    }
  });
}
