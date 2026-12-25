# Changelog

## Unreleased

- Run the coverage matrix, package checks, and docs build on pushes to `integration/qualify-*` so maintainers can verify a commit before landing it on `main`.

## 0.5.1 - 2026-12-22

**Highlights:** A security fix prevents accidental ambient routing. JavaScript callers must pass `mode: "ambient"` for environment settings or `mode: "managed"` with `proxyUrl` for a fixed proxy. A missing or blank `mode` now throws `INVALID_PROXY_MODE` and leaves any active proxy in place.

### Fixed

- Reject missing or invalid routing modes before replacing an active proxy. Report blank or unsupported surfaces and ambient helper protocols while keeping documented defaults for omitted options.
- Keep the install command, copy button and documentation tables readable on narrow screens.

## 0.5.0 - 2026-12-21

**Highlights:** Managed Fetch and Undici now tunnel through HTTPS proxies that negotiate HTTP/2. Security fixes keep ambiguous request targets on the proxy and preserve caller certificate checks.

### Routing and security

- Keep noncanonical raw request targets on the managed proxy when their normalized spelling matches a bypass.

- Include low-level Undici query options in routing and bypass decisions.

- Preserve caller HTTPS agent certificate checks, server names, and Node’s agent-over-request TLS option precedence.

- Reject malformed success status codes in both CONNECT handshake paths.

- Omit proxy-supplied reason phrases from raw CONNECT and Node HTTPS handshake errors while preserving the HTTP status code.

- Reject malformed proxy credentials before opening a CONNECT connection so a proxy connection error cannot mask the configuration error.

- Send password-only proxy credentials consistently through fetch and Node HTTP.

- Read proxy TLS connection controls once so certificate verification uses the selected value throughout the handshake.

- Read each proxy TLS trust option once when selecting an inline CA or CA file.

- Keep standalone ambient agents available for other destinations when NO_PROXY exempts a particular hostname.

- Honor explicit port zero in NO_PROXY destinations and exemptions.

- Keep explicit port zero in the Node HTTP forward target and bypass decision.

### Fetch, Undici and CONNECT

- Allow managed Fetch and Undici dispatchers to open CONNECT tunnels through HTTPS proxies that negotiate HTTP/2.

- Include the destination port in HTTP/2 CONNECT requests to HTTPS proxies when the destination uses its default port.

- Preserve buffered Request bodies across redirects when using managed Fetch.

- Keep the original POST body when fetch receives a Request and a null or undefined body override.

- Preserve the request path when forwarding an Undici request whose origin ends in a slash.

- Honor Undici header and body timeout defaults on forwarded requests, including per-request overrides.

- Apply configured Undici address family selection and attempt timeouts when connecting to an HTTP or HTTPS proxy.

- Honor long CONNECT handshake deadlines without reducing them to a one-millisecond timer.

- A TLS proxy that closes before its handshake completes now rejects CONNECT without raising an uncaught socket error.

- Honor synchronous cancellation during CONNECT option resolution and socket creation.

- Preserve Undici handler receivers without reading callback names or lengths during dispatch.

- Release Undici request signals and report errors through the caller’s handler when routing fails before dispatch.

### Node requests

- Keep Node request `setTimeout()` and `destroy()` methods bound during proxy setup working after the socket is assigned.

- Preserve the caller's abort reason and skip routing when a Node request starts with an already-aborted signal.

- Close outstanding Node request agents when stopping or replacing an installation, including stalled CONNECT handshakes.

- Close requests retired during proxy child selection or forward-header preparation before handing them to the native Node agent.

- Honor installation retirement during Node header preparation before calling route callbacks or assigning a request to a transport agent.

- Reject Node requests when reading caller options stops the installation, and release any agent allocated during preparation.

- Close all Node proxy child agents on destroy when resolving connection options starts another request on the same route.

- Release the per-request proxy agent when Node rejects a request during construction.

- Detect the caller protocol for dual HTTP/HTTPS helper agents without changing application stack trace settings.

- Ambient Node agents read only connection controls used by the selected proxy protocol when caching a child agent.

### Installation and shutdown

- Coordinate active installs across separately loaded copies of Proxyline in the same JavaScript realm.

- Throw `RUNTIME_STOPPED` when a Node request method captured during installation is called after stop or replacement.

- Report rejected asynchronous runtime cleanup to the installation’s event observer.

- Handle rejected promises from event observers during installation, routing decisions, and shutdown.

- Restore only globals still owned by Proxyline, including after a partial installation.

- Restore missing or inherited Fetch globals on stop or installation rollback, including values held by inherited setters.

- Allow stop to retry a temporarily locked global before a later install takes ownership.

- Retry unfinished runtime cleanup after an owned agent throws during stop, and refuse compatible reuse until cleanup completes.

- Reject compatible reuse throughout global restoration, including synchronous calls from host setters.

- Reject compatible reuse when the installation stops or changes during its compatibility check.

- Read replacement CA configuration before stopping an active runtime.

- Read routing and observer options before replacing a live installation, and keep their values stable for the handle lifetime.

- Snapshot Undici protocol and connection options consistently for installation and compatible reuse.

- Compare effective Undici settings at install time so property order and subsequent option mutations cannot change reuse decisions.

- Keep dispatcher children reachable while closing so destruction can interrupt in-flight work.

- Allow a direct Undici helper to abort a held request when destruction escalates a graceful close.

- Preserve the caller's destruction error on in-flight requests routed through an Undici proxy.

- Keep the first dispatcher destruction reason and promise when a request error handler reenters shutdown.

- Release tracked Undici pools when callers destroy them directly, and preserve native shutdown completion values.

- Close pending direct TLS connections when an Undici dispatcher is destroyed during its handshake.

- Retire the upgraded proxy connection when dispatcher destruction interrupts the origin TLS handshake after CONNECT.

- Keep the original shutdown reason and prevent a new TLS connection when a queued request’s cleanup callback throws.

- Notify remaining queued dispatcher requests when another request’s cleanup listener throws.

### Documentation and development

- Preserve fenced examples through the end of a documentation page and keep language-tagged fence lines and documentation directives literal inside examples.

- Validate same-page anchor links when building the documentation site.

- Validate documentation permalinks before writing pages and detect equivalent output paths.

- Honor docs frontmatter and permalinks with Windows line endings.

- Fail the coverage check when Node cannot report its supported flags.

- Development: use the tiny AWS Crabbox class and automatic root disk sizing for routine checks.

- Use the shared Crabbox skill for maintainer proof instead of a vendored workflow copy; document installation and preserve repository approval rules.

Thanks to @vincentkoc for the proxy routing, TLS, and runtime fixes.

## 0.4.3 - 2026-11-15

**Highlights:** Security fix: caller-supplied Node agents now preserve local Unix socket and Windows named pipe routing, keeping request data away from network proxies.

- Fixed caller `http.Agent` and `https.Agent` `socketPath` options being dropped when Proxyline replaces the agent. Local Unix sockets and Windows named pipes stay on local IPC instead of sending the request line, headers, and body to the configured proxy. Thanks @SebTardif.

- Updated the tested Undici and WebSocket dependencies and pnpm package tooling.

## 0.4.2 - 2026-11-05

**Highlights:** Security fix: require patched Undici 8.12.2 or newer, and enforce authorized SSH-signed release tags before npm publishing.

- Require patched Undici 8.12.2 or newer and update the tested Undici, WebSocket, and Node type dependencies.

- Enforce the SSH-signed annotated release-tag policy and freeze both tag and source identities before npm publishing or already-published no-ops. Untagged branch dry runs remain supported.

- Batch main CodeQL analysis weekly while preserving PR and manual scans.

## 0.4.1 - 2026-10-23

**Highlights:** Security fix: local Unix socket and Windows named pipe requests now stay local, preventing headers and payloads from being disclosed to a configured network proxy.

- Fixed Node HTTP(S) `socketPath` requests being sent to a network proxy instead of their local Unix socket or Windows named pipe, preserving local headers and payloads in managed and ambient modes. Thanks @parth-garg01 (#46).

## 0.4.0 - 2026-10-01

- Exported `ProxylineNodeProxyAgent` from the package root, with packed-install coverage for direct construction.

## 0.3.13 - 2026-09-22

**Highlights:** HTTPS CONNECT pools now isolate destination TLS trust, and CONNECT handoffs preserve early bytes and report TLS setup errors safely.

- Fixed pooled HTTPS CONNECT sockets being reused across different destination TLS settings, including certificate verification and CA trust.
- Fixed explicit CONNECT tunnels losing early destination bytes before the caller could read them.
- Fixed invalid destination TLS options escaping Node CONNECT agents as uncaught exceptions instead of request errors, and released the pending proxy connection on failure.

## 0.3.12 - 2026-09-08

- Added prepared proxy DNS lookups and proxy-specific TLS controls to Node helper agents and raw CONNECT tunnels, including client certificates and explicit server names.
- Unified proxy socket creation while preserving URL-owned routing, independent destination TLS, and existing request cancellation.
- Updated the Undici development and test dependency to 8.10.2 without changing the public peer range.
- Strengthened standalone bundle verification under Bun by disabling automatic dependency installation and checking that relocated output cannot resolve Undici package metadata.

## 0.3.11 - 2026-09-06

- Fixed standalone bundles by importing the installed Undici peer entrypoint statically, preserving Bun compatibility without requiring package metadata beside relocated output.
- Preserved caller-supplied cancellation errors when destroying requests during pending HTTP-forward or CONNECT setup.

## 0.3.10 - 2026-09-06

- Fixed runtime loading under Bun to use the installed Undici peer for fetch classes and dispatcher cleanup instead of Bun's built-in compatibility module.

## 0.3.9 - 2026-09-05

**Highlights:** Destroying a pending HTTPS request now releases its stalled proxy connection immediately.

- Fixed Node CONNECT agents to cancel pending proxy sockets when callers abort or destroy requests, matching HTTP-forward cancellation. Thanks @SebTardif.
- Updated the Undici test peer, Node types, tsx, pnpm, Node.js release tooling, and GitHub Pages deployment tooling.

## 0.3.8 - 2026-08-31

- Fixed HTTP-forward Node agents to enforce the default 30-second proxy handshake timeout and cancel pending sockets when callers abort or destroy requests; explicit `0` remains unbounded. (#27) Thanks @SebTardif.
- Fixed Node proxy request hooks to follow the request selected by finite connection pools across origins, keeping queued requests' timeouts and cancellation independent. (#27)
- Hardened ambient `NO_PROXY` hostname normalization against dot-heavy input, docs table-of-contents text extraction, and proxy/TLS test isolation. (#24) Thanks @vincentkoc.
- Fixed HTTP-forward agent shutdown to destroy pending proxy sockets and settle requests before the connection handshake completes. (#23) Thanks @SebTardif.
- Fixed throwing `onEvent` observers to preserve successful installation and leave the proxy runtime stoppable and replaceable. (#23) Thanks @SebTardif.
- Updated Node types, tsx, ws, and pnpm tooling. (#21, #22)

## 0.3.7 - 2026-08-02

- Fixed Node HTTP/HTTPS proxy agents to apply the default 30-second CONNECT timeout when callers omit a request timeout; explicit `0` remains unbounded. Thanks @SebTardif.
- Updated Undici and tsx, pnpm and npm release tooling, and pinned GitHub Actions to their latest stable releases.

## 0.3.6 - 2026-08-02

- Fixed HTTP forwarding through HTTPS proxies to wait for the proxy TLS handshake before assigning the socket to Node's agent. Thanks @SebTardif.
- Added a 30-second default timeout to `openProxyConnectTunnel` when `timeoutMs` is omitted; pass `0` for unbounded waits. Thanks @SebTardif.

## 0.3.5 - 2026-08-01

- Fixed malformed percent-encoding in proxy credentials to fail through CONNECT promises and Node request errors with `INVALID_PROXY_USERINFO`. Thanks @SebTardif.
- Updated Undici, WebSocket and TypeScript tooling, pnpm, and pinned GitHub Actions to their latest stable releases.

## 0.3.4 - 2026-07-20

- Added `AbortSignal` cancellation to explicit CONNECT tunnels, including active socket cleanup.
- Fixed managed HTTPS proxy connections to IPv6 literal endpoints so equivalent compressed and expanded certificate addresses validate without sending IP-literal SNI.
- Updated Undici to 8.5.0 and raised the compatible peer floor to pick up current security fixes; refreshed pnpm, Node types, and transitive esbuild tooling.

## 0.3.3 - 2026-05-18

- Fixed managed `globalThis.fetch` so later Undici global dispatcher replacement cannot bypass the active Proxyline dispatcher. Thanks @jesse-merhi.
- Updated package tooling and test dependencies to exact latest versions, including pnpm 11.1.2, TypeScript 6.0.3, and Undici 8.3.0; raised the Node.js floor to 22.19.0 to match Undici 8.

## 0.3.2 - 2026-05-17

- Fixed managed Undici proxy dispatchers so HTTPS proxy endpoints addressed by IP do not send invalid IP-literal SNI.

## 0.3.1 - 2026-05-16

- Fixed `withBypass()` to scope temporary bypasses to the calling async context instead of process-wide state.
- Fixed HTTPS SNI preservation when Node request options override a URL hostname.
- Hardened package and docs release output by preserving declaration-map sources, shipping product docs, rejecting duplicate docs pages, avoiding lockfile-bypassing prepack installs, and keeping package artifact checks portable on Windows.

## 0.3.0 - 2026-05-15

- Added branded Proxyline dispatcher detection, reusable active-runtime installs, scoped dynamic bypass registration, first-class undici dispatcher tuning options, and a side-effect-light dispatcher detection subpath.
- Fixed async scoped bypass lifetimes, ambient runtime reuse compatibility checks, WebSocket surface matching, and zero-valued undici timeout handling.
- Moved `undici` to a peer dependency so host applications share one global dispatcher runtime with Proxyline.

## 0.2.0 - 2026-05-14

- Added ambient Node proxy helper exports and replaced the `proxy-agent` dependency with Proxyline's scoped HTTP/HTTPS Node agent.
- Added a native Node coverage command and `pnpm check` coverage gates for source lines, branches, and functions.
- Expanded CI to run the coverage-gated check across Ubuntu, macOS, and Windows on Node 20.18.1, 22, 24, and 26.
- Hardened ambient proxy routing, CONNECT target validation, undici dispatcher cleanup, and generated package output after the runtime module split.
- Added managed-mode `bypassPolicy` support so trusted callers can intentionally route selected loopback/control-plane traffic directly while keeping the rest of managed traffic proxied.
- Stopped versioning generated `dist/` output in git; release and package dry-run flows now build `dist/` during `prepack` and still publish generated JavaScript, declarations, and declaration maps.

## 0.1.0 - 2026-05-11

- Initial public release of `@openclaw/proxyline` for process-global proxy routing in Node.js.
- Added managed mode for fail-closed proxy policy with required `proxyUrl`, global `node:http`/`node:https` patching, global agent replacement, and undici/fetch routing through `ProxyAgent`.
- Added ambient mode for `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, lowercase variants, bare proxy endpoints, and `NO_PROXY` exemptions with matching diagnostics.
- Added proxy-aware helpers for Node agents, WebSocket clients, undici dispatchers, and explicit HTTP CONNECT tunnels.
- Added scoped proxy TLS trust via `proxyTls.ca` and `proxyTls.caFile`, preserving destination TLS identity while trusting private proxy CAs.
- Added structured observability with `explain()`, `onEvent`, redacted proxy URLs, install/stop lifecycle events, and per-decision diagnostics.
- Added runtime cleanup with `proxy.stop()` to restore captured Node HTTP(S) methods, global agents, and the undici global dispatcher.
- Added credential-safe proxy authorization handling for proxy URLs with userinfo.
- Added in-process proxy lab coverage for HTTP, HTTPS, CONNECT, WebSocket, undici/fetch, proxy auth, loopback blocking, HTTPS proxies, TLS preservation, and IPv6 `NO_PROXY`.
- Added full documentation for getting started, modes, surfaces, API reference, environment variables, proxy TLS, observability, security, troubleshooting, and testing.
