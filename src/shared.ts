import fs from "node:fs";

export type ProxylineTlsOptions = Readonly<{
  ca?: string;
  caFile?: string;
}>;

export class ProxylineError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "ProxylineError";
    this.code = code;
  }
}

/** Decode proxy userinfo; invalid percent-encoding must not throw URIError mid-CONNECT. */
export function decodeProxyUserinfoComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ProxylineError(
      "INVALID_PROXY_USERINFO",
      "Proxy username or password contains invalid percent-encoding.",
    );
  }
}

export function resolveProxyAuthorization(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) {
    return undefined;
  }
  const username = decodeProxyUserinfoComponent(proxy.username);
  const password = decodeProxyUserinfoComponent(proxy.password);
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

export function resolveProxyTlsCa(options: ProxylineTlsOptions | undefined): string | undefined {
  const ca = options?.ca;
  if (ca !== undefined) return ca;
  const path = options?.caFile;
  return path === undefined ? undefined : fs.readFileSync(path, "utf8");
}

export function formatUrl(value: string | URL): string {
  return value instanceof URL ? value.href : new URL(value).href;
}

export function redactProxyUrl(value: string | URL): string {
  const url = value instanceof URL ? new URL(value.href) : new URL(value);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}
