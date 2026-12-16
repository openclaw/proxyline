import assert from "node:assert/strict";
import { installProxyline } from "../../src/index.js";

// This setter creates a permanent global property, so this fixture runs in a child.
const previous = globalThis.Headers;
const inherited = Object.create(Object.getPrototypeOf(globalThis), {
  Headers: {
    get: () => previous,
    set(value: typeof Headers) {
      Object.defineProperty(globalThis, "Headers", { configurable: false, writable: true, value });
    },
  },
});
Object.setPrototypeOf(globalThis, inherited);
assert(Reflect.deleteProperty(globalThis, "Headers"));
const options = { mode: "managed", proxyUrl: "http://proxy.test" } as const;
const handle = installProxyline(options);
assert.notEqual(globalThis.Headers, previous);
assert.equal(Object.getOwnPropertyDescriptor(globalThis, "Headers")?.configurable, false);
handle.stop();
assert.equal(globalThis.Headers, previous);
installProxyline(options).stop();
assert.equal(globalThis.Headers, previous);
