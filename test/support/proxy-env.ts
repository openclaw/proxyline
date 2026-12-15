/** Run synchronous installation code against an isolated proxy environment. */
export function withProxyEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ] as const;
  const aliases = new Set<string>(keys);
  const previous = Object.entries(process.env).filter(([key]) =>
    aliases.has(process.platform === "win32" ? key.toUpperCase() : key));
  for (const key of keys) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  try {
    return run();
  } finally {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of previous) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}
