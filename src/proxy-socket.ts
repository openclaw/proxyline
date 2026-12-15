import net from "node:net";
import tls from "node:tls";
import { resolveProxyTlsCa, type ProxylineTlsOptions } from "./shared.js";

/** Connection controls scoped to the proxy hop, never the destination tunnel. */
export type ProxyConnectOptions = Readonly<
  Pick<net.TcpNetConnectOpts, "lookup"> &
  Pick<tls.ConnectionOptions, "ca" | "cert" | "key" | "passphrase" | "servername" | "rejectUnauthorized">
>;

/** A failed handshake owns the discarded socket through its last queued error.
 * A TLS peer can send FIN before secureConnect and emit ECONNRESET after end. */
export function discardProxySocket(socket: net.Socket): void {
  socket.once("error", () => {});
  socket.destroy();
}

/** Callers validate the HTTP(S) proxy URL before opening its socket. */
export function connectToProxy(
  proxy: URL,
  proxyTls: ProxylineTlsOptions | undefined,
  controls: ProxyConnectOptions = {},
): net.Socket | tls.TLSSocket {
  const host = proxy.hostname.replace(/^\[|\]$/g, "");
  // Copy only supported controls. The selected URL owns host/port, and proxy
  // handshakes require HTTP/1.1 even if a JavaScript caller supplies extra keys.
  const lookup = controls.lookup;
  const address = {
    host,
    port: proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80,
    ...(lookup !== undefined ? { lookup } : {}),
  };
  if (proxy.protocol === "https:") {
    const ca = controls.ca ?? resolveProxyTlsCa(proxyTls);
    const servername = controls.servername ?? (net.isIP(host) === 0 ? host : undefined);
    const { cert, key, passphrase, rejectUnauthorized } = controls;
    return tls.connect({
      ...address,
      ALPNProtocols: ["http/1.1"],
      ...(ca !== undefined ? { ca } : {}),
      ...(cert !== undefined ? { cert } : {}),
      ...(key !== undefined ? { key } : {}),
      ...(passphrase !== undefined ? { passphrase } : {}),
      ...(servername !== undefined ? { servername } : {}),
      // An absent option preserves Node's verification default; explicit
      // undefined would overwrite that default before TLS normalizes it.
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    });
  }
  return net.connect(address);
}
