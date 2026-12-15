const MAX_HEADER_BYTES = 16 * 1024;
const TERMINATOR = "\r\n\r\n";

/** A proxy can put arbitrary text in a status line. Keep only the protocol and code in errors. */
export function connectFailureMessage(statusLine: string): string {
  const status = /^HTTP\/1\.[01] \d{3}(?= |$)/.exec(statusLine)?.[0];
  return status === undefined ? "proxy returned an invalid CONNECT response" : `proxy returned ${status}`;
}

/** Incrementally consumes a single proxy response head, preserving the first tunnel bytes. */
export class ConnectResponseReader {
  #partial: Buffer | undefined;
  #used = 0;

  read(chunk: Buffer): { statusLine: string; tail: Buffer } | undefined {
    const available = chunk.subarray(0, MAX_HEADER_BYTES - this.#used);
    let head = available;
    if (this.#partial !== undefined) {
      available.copy(this.#partial, this.#used);
      head = this.#partial.subarray(0, this.#used + available.length);
    }
    const end = head.indexOf(TERMINATOR, Math.max(0, this.#used - 3));
    if (end !== -1) {
      const statusLine = head.toString("latin1", 0, head.indexOf("\r\n"));
      return { statusLine, tail: chunk.subarray(end + TERMINATOR.length - this.#used) };
    }
    if (head.length === MAX_HEADER_BYTES) {
      throw new Error(`proxy CONNECT response headers exceeded ${MAX_HEADER_BYTES} bytes`);
    }
    if (this.#partial === undefined) {
      this.#partial = Buffer.allocUnsafe(MAX_HEADER_BYTES);
      available.copy(this.#partial);
    }
    this.#used = head.length;
    return undefined;
  }
}
