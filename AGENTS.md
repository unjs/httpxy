# httpxy — Agent Guide

Full-featured HTTP/WebSocket proxy for Node.js. Zero production dependencies. Originally forked from [http-party/node-http-proxy](https://github.com/http-party/node-http-proxy).

## API

- **`createProxyServer(opts)`** / **`ProxyServer`** — Traditional event-driven proxy server with middleware pipeline
- **`proxyFetch(addr, input, init?)`** — Web-standard `Request`/`Response` interface for proxying individual requests
- **`proxyUpgrade(addr, req, socket, head?, opts?)`** — Standalone WebSocket upgrade proxy without a `ProxyServer` instance

## Source Architecture (`src/`)

```
src/
├── index.ts              — Re-exports (entry point)
├── types.ts              — ProxyTarget, ProxyServerOptions, ProxyTargetDetailed
├── server.ts             — ProxyServer class (EventEmitter), createProxyServer()
├── fetch.ts              — proxyFetch() using Node.js http module → Web Response
├── ws.ts                 — proxyUpgrade() standalone WebSocket upgrade proxy
├── _upgrade-timeout.ts   — setUpgradeTimeout(): opt-in upgrade deadline shared by ws() and proxyUpgrade()
├── _utils.ts             — setupOutgoing(), setupSocket(), createHttpHeader(), joinURL(), cookie/header helpers
├── _ws-response.ts       — pipeNonUpgradeResponse(): relays non-upgrade responses with valid framing
└── middleware/
    ├── _utils.ts          — Middleware type definitions (ProxyMiddleware, ProxyOutgoingMiddleware)
    ├── web-incoming.ts    — HTTP request passes: deleteLength → timeout → XHeaders → stream
    ├── web-outgoing.ts    — HTTP response passes: removeChunked → setConnection → setRedirectHostRewrite → writeHeaders → writeStatusCode
    └── ws-incoming.ts     — WebSocket passes: checkMethodAndHeader → XHeaders → stream
```

### Request flow (HTTP)

```
Client → ProxyServer.web() → web-incoming passes → http.request(target) → target server
Target response → web-outgoing passes → client response
```

### Request flow (WebSocket)

```
Client upgrade → ProxyServer.ws() → ws-incoming passes → http.request(target)
Target upgrade → bidirectional socket pipe
```

### Request flow (proxyFetch)

```
proxyFetch(addr, request) → http.request to addr → Web Response
```

### Request flow (proxyUpgrade)

```
proxyUpgrade(addr, req, socket, head) → http.request to addr → upgrade → bidirectional socket pipe
Returns Promise<Socket> (the upstream proxy socket)
```

### Key design patterns

- **Middleware pipeline**: Passes are functions that run in order; returning `true` halts the chain
- **Event-driven**: `ProxyServer` emits lifecycle events (`start`, `proxyReq`, `proxyRes`, `end`, `error`, `open`, `close`)
- **Extensible middleware**: `server.before(type, passName, fn)` / `server.after(type, passName, fn)` to insert custom passes
- **Flexible targets**: TCP (`host:port`), Unix socket (`socketPath`), or URL string

## Behavioral Notes (Source + Tests)

- `proxy.web()` / `proxy.ws()` return a Promise and can either reject (no `error` listener, request/response error) or resolve after `res.close`.
- For `ws()`, client socket errors follow the same rule: with an `error` listener they are emitted and the promise resolves; without one it rejects. The wrapper's socket `error` handler only rejects when there is no listener (pre-upgrade errors are emitted by the `stream` pass; post-upgrade errors resolve via `close` without being emitted). `web()` still rejects on response errors. Regression coverage: `should settle ws() on a pending-upgrade socket error` in `test/server.test.ts`.
- Per-call options are merged as `{ ...opts, ...server.options }`, so constructor options override per-call options on key conflicts.
- String `target`/`forward` values are normalized to `URL` objects before middleware execution.
- Missing both `target` and `forward` emits `error` with message `"Must provide a proper URL as target"`.
- Middleware names are often empty strings (passes are wrapped arrow functions). Tests use `before("web", "", ...)` / `after("web", "", ...)`.
- `ProxyServer.close()` is a no-op before `listen()`, and sets internal `_server` to `undefined` after close callback.

### HTTP middleware semantics

- Incoming pass order is fixed: `deleteLength -> timeout -> XHeaders -> stream`.
- `deleteLength` applies to both `DELETE` and `OPTIONS`; it sets `content-length: 0` **only when the request carries neither `content-length` nor `transfer-encoding`**. It never strips `transfer-encoding` — a chunked request keeps its body and framing (request-smuggling fix, GHSA-ggv3-7p47-pfv8).
- `proxyReq` event is intentionally skipped when request has `expect` header (`100-continue` advisory coverage).
- `selfHandleResponse: true` skips outgoing passes and auto-pipe; callers must finish the response in `proxyRes`.
- `proxyTimeout` aborts upstream request and surfaces timeout errors (tested as `ECONNRESET`).
- `timeout` sets `req.socket.setTimeout(timeout, cb)` and removes `cb` from the socket's `'timeout'` listeners when the response closes. On a keep-alive connection the timeout never fires while requests keep arriving, so without the removal each request left a listener (and its closure) on the socket until it closed, with `MaxListenersExceededWarning` after 10 requests. With `http2: true`, `req.socket` is Node's compat proxy: `setTimeout` lands on the **session** but `removeListener` would go to the session's TLS socket, so the listener is removed from `req.stream.session`. Regression coverage: `should not add a timeout listener per request on a keep-alive connection` in `test/http-proxy.test.ts` and `should not add a timeout listener per request on one session` in `test/http2-proxy.test.ts`.
- `followRedirects: true | number` enables native redirect following (301/302/303/307/308). `true` = max 5 hops, number = custom max.
- On 301/302/303 redirects, method changes to GET and request body is dropped.
- On 307/308 redirects, original method and body are preserved (body is buffered on first request for replay).
- `proxyRes` event fires only for the final (non-redirect) response; `proxyReq` fires for each request including redirects.
- Sensitive headers (`authorization`, `cookie`) are stripped on cross-origin redirects.
- When `followRedirects` is enabled, the request body is tee'd (written to proxy request and buffered simultaneously) rather than piped.
- When the upstream response **completes** before the request body is fully written, `drainAfterEarlyResponse()` (`src/_utils.ts`, attached to the initial upstream `response` in `proxy.web` and every hop in `proxyFetch`) unpipes and dumps the rest of the incoming body so the client connection stays usable, and destroys the upstream request once its response closes (so an upstream that responds and _then_ reads the body gets a truncated body — previously the client connection stalled instead). It waits for the response `end` (not just headers) so upstreams that flush headers early and keep reading the body (streaming echo, `flushHeaders()`) still receive the full body. A response that closes **before** `end` (e.g. the `proxyFetch` caller cancels the `Response` body) drains and destroys immediately, guarded so the drain runs once. In `proxyFetch` the response `end` only happens once the caller consumes the `Response` body, so a caller that drops it without reading or cancelling does not trigger the drain. In `proxy.web` it is **skipped when `followRedirects` is enabled**: the body is tee'd via `data` listeners (no backpressure, so it never stalls), and destroying the request would only truncate the body for respond-then-read upstreams. Known gap: with `agent: false` (forced `connection: close`), an upstream that closes after an early 413 makes the next body write fail with `EPIPE` before the response is handled. Coverage: `test/early-response.test.ts`. Testing gotcha: a test that uploads to an upstream which responds early must drive the upload with a raw `net` socket (`uploadThenPipeline()`), not `http.request`. A Node `ClientRequest` stops getting `drain` once its own response completes (the same mechanism this helper works around), so the test client stalls by itself — timing-dependent, so it may only show up in CI.
- The request body is wired into the outgoing request on the `ClientRequest` `"socket"` event (after `proxyReq` listeners run), **not** immediately and **not** on the socket's `"connect"`. Wiring immediately lets a bodyless request call `proxyReq.end()` while queued behind a saturated agent (`maxSockets`), flushing headers before `proxyReq` fires so `setHeader` throws `ERR_HTTP_HEADERS_SENT` (chimurai/http-proxy-middleware#472; caught by `pnpm test:ecosystem`). Waiting for `"connect"` deadlocks with mocked sockets from request interceptors (msw/`@mswjs/interceptors`, nock), which only emit `connect` _after_ the outgoing request has been fully written (unjs/httpxy#166). `ClientRequest` buffers writes until the socket connects, so no further deferral is needed. Regression coverage: `#stream with mocked sockets` and `#stream proxyReq header mutation under socket contention` in `test/middleware/web-incoming.test.ts`.

### WebSocket middleware semantics

- Incoming pass order is fixed: `checkMethodAndHeader -> XHeaders -> stream`.
- WS requests must be `GET` with `upgrade: websocket`; otherwise socket is destroyed and the chain stops.
- `proxyReqWs`, `open`, `close`, and deprecated `proxySocket` events are part of tested flow.
- Upgrade response headers preserve repeated headers like multiple `Set-Cookie` values.
- Non-upgrade responses use `src/_ws-response.ts` to stream the decoded body with valid downstream framing and `Connection: close`. A Transform restores chunk boundaries when the final transfer coding is chunked; other transfer codings and fixed Content-Length bodies are preserved. Response hop-by-hop fields, Connection/Proxy-Connection nominated fields, and unforwarded Trailer declarations are removed. A nominated Content-Length is reconstructed for fixed-length responses, including zero-length bodies and 304 representation-length metadata, so a truncated body is not mistaken for a complete close-delimited response. Upstream errors abort the stream without a final chunk marker, and downstream close cancels the upstream body. There is no complete-body buffer or body-size cap. Coverage: `test/ws-response.test.ts` for both WebSocket APIs.
- Hop-by-hop stripping includes `Upgrade`, so a `426 Upgrade Required` reaches the client without it (RFC 9110 §7.6.1); `Sec-WebSocket-Version` is preserved. 1xx never reaches the relay (Node emits 100/102/103 as `information`, 101 as `upgrade`). The raw response head for both 101 and non-upgrade responses is serialized by `createHttpHeader()` in `src/_utils.ts`.
- Bodyless response framing removes Content-Length from 204 and preserves valid 304 representation-length metadata. Status 205 is normalized to Content-Length: 0 with no Transfer-Encoding. Its upstream response is destroyed without piping or waiting for the body, and intentional cancellation does not report a relay error. Raw-wire regression tests cover both APIs, including fixed-length/chunked/close-delimited 205 bodies and a stalled upstream body.
- `upgradeTimeout` (shared with `proxyUpgrade`, implemented in `src/_upgrade-timeout.ts`) is an opt-in total deadline, including connection setup, until the upstream upgrade or final response headers. Omitted, non-positive, and non-finite values disable it; finite values are capped at `2147483647` ms. Expiry reports `ERR_UPSTREAM_UPGRADE_TIMEOUT` (`statusCode: 504`) and destroys the upstream request and client socket without writing an HTTP response. It never limits an established tunnel or a non-upgrade response body.
- While the deadline is active, closing or erroring the client socket also cancels the pending upstream request and reports the error (`ECONNRESET` on close), even while a custom agent has no free socket. The deadline's socket listeners are prepended so each failure is reported once, ahead of the `stream` pass's own `onSocketError`. Queued requests that were destroyed stay in the caller's `agent.requests` until capacity returns; the proxy does not edit the agent queue.

### Outgoing response semantics

- Outgoing pass order is fixed: `removeChunked -> setConnection -> setRedirectHostRewrite -> writeHeaders -> writeStatusCode`.
- Redirect rewrite applies on `201`, `301`, `302`, `303`, `307`, `308` only, and only when `Location` host matches `target.host`.
- `hostRewrite` takes precedence over `autoRewrite`; `protocolRewrite` composes with either.
- Protocol-relative `Location` values (`//host/path`) stay protocol-relative when only the host is rewritten (`hostRewrite`/`autoRewrite`), so the client resolves the scheme itself (WHATWG `URL` would otherwise absolutize them with the target protocol). An explicit `protocolRewrite` opts into a concrete scheme and wins, absolutizing the value (e.g. `//host` → `https://host/`). The protocol-relative preservation is ported from node-http-proxy#1298; the `protocolRewrite`-wins interaction is httpxy-specific.
- Cookie rewriting supports string or mapping config (including wildcard `"*"` and empty string for removal).
- `preserveHeaderKeyCase` uses `rawHeaders` when available.

### Outgoing request / connection semantics (`setupOutgoing`, `src/_utils.ts`)

- Defaults to shared keep-alive agents (`defaultAgents.http` / `.https`) for upstream connection reuse. WebSocket upgrades and HTTP/2 incoming requests use `agent: false` instead (agents conflict with the socket lifecycle). A caller-provided `agent` (including `false`) always wins.
- When there is no agent (`agent: false`) and the request is not an upgrade, `connection: close` is forced (stock http-proxy behavior).
- **Request-smuggling hardening (GHSA-ggv3-7p47-pfv8):** `connection: close` is additionally forced — _regardless of agent_ — whenever the outgoing request carries a `transfer-encoding` header, or its `Connection` header lists `transfer-encoding` as hop-by-hop. This prevents an upstream keep-alive socket from being reused after a chunked request, so a desync at a lenient upstream cannot poison a later user's response. It also closes the `Connection: upgrade` + chunked-body bypass. Genuine WebSocket upgrades (no `transfer-encoding`) keep their `Connection` header intact.
- The hardening lives in the shared helper `forceConnectionCloseForTransferEncoding()` (`src/_utils.ts`) and is applied on **every** outgoing-request path, so no path can leak a reusable chunked socket:
  - `setupOutgoing` — ProxyServer `web`/`ws` initial requests.
  - `proxyFetch`'s `_sendRequest` — re-runs the helper on each recursion, covering both the initial request and every `followRedirects` 307/308 replay hop.
  - `web-incoming`'s `followRedirects` 307/308 replay (`src/middleware/web-incoming.ts`) — this replay builds its `redirectReq` options by hand rather than via `setupOutgoing`, so it calls the helper directly on `redirectHeaders` before building the request options.

### URL/path handling invariants

- Path joining does not normalize repeated slashes (`/a/b//c` stays as-is).
- `joinURL()` always returns a usable path and avoids duplicate slash insertion.
- `toProxy: true` preserves absolute URL in outgoing path as `"/" + req.url`.
- `ignorePath` drops request path; with `prependPath: false` the outgoing path becomes `/`.

### `proxyFetch` semantics

- `addr` accepts `http://host:port`, `https://host:port`, `unix:/path.sock`, or object form `{ host, port }` / `{ socketPath }`.
- Both HTTP and HTTPS upstream targets are supported. HTTPS is auto-detected from the `addr` string protocol.
- When `addr` is a URL string with a path (e.g. `http://host:port/api`), the path is prepended to the request path via `joinURL()`.
- Redirect mode defaults to `manual`.
- Streaming request bodies are supported (`ReadableStream`) and set `duplex: "half"`.
- Hop-by-hop response headers `transfer-encoding`, `keep-alive`, `connection` are stripped.
- Response body is `null` for `204` and `304`.
- Network and request-body-stream errors reject the Promise.
- Accepts optional `ProxyFetchOptions` as 4th argument with `timeout`, `xfwd`, `changeOrigin`, `agent`, `followRedirects`, `ssl`, and `Response`.
- `Response` supplies a custom response constructor (e.g. srvx's `FastResponse`). When set, the upstream `IncomingMessage` is passed as the body as-is (no `Readable.toWeb()` conversion), so Node-to-Node proxies skip both stream conversions. Headers/status are built the same way as the default path. Without it, the global `Response` is used with a web stream body.
- `timeout` sets a deadline on the upstream request; rejects with `"Proxy request timed out"` on expiry.
- `xfwd` adds `x-forwarded-for`, `x-forwarded-port`, `x-forwarded-proto`, `x-forwarded-host` derived from the input URL (not from a socket, since there is no incoming connection). Existing headers are not overwritten.
- `changeOrigin` rewrites the `Host` header to match the resolved target address (host:port for TCP, `localhost` for Unix sockets). Accounts for default ports (80 for HTTP, 443 for HTTPS).
- `agent` enables connection pooling/reuse via a custom `http.Agent`. Defaults to `false` (no agent).
- `followRedirects` enables automatic redirect following. `true` = max 5 hops; number = custom max. On 301/302/303 method changes to GET and body is dropped. On 307/308 method and body are preserved (body is buffered). Sensitive headers (`authorization`, `cookie`) are stripped on cross-origin redirects.
- `ssl` passes TLS options to `https.request` (e.g. `{ rejectUnauthorized: false }`).
- `AbortSignal` support is wired through `init.signal` (standard `RequestInit`), aborting the underlying `http.request`.
- Multi-value request headers are preserved as arrays (not flattened by the `Headers` API).
- Body types `ArrayBuffer`, `TypedArray`, and `Blob` are properly converted to `Buffer` before sending.

### `proxyUpgrade` semantics

- Standalone WebSocket upgrade proxy — no `ProxyServer` instance or `EventEmitter` needed.
- `addr` accepts same formats as `proxyFetch`: `http://host:port`, `ws://host:port`, `unix:/path`, or object `{ host, port }` / `{ socketPath }`.
- Validates that the request is a valid WS upgrade (`GET` + `upgrade: websocket`); rejects with error and destroys socket otherwise.
- `xfwd` is enabled by default (unlike `ProxyServer` where it defaults to `false`). Pass `xfwd: false` to disable.
- Supports `xfwd`, `changeOrigin`, `headers`, `ssl`, `secure`, `agent`, `auth`, `prependPath`, `ignorePath`, `toProxy` options via `ProxyUpgradeOptions`.
- Returns `Promise<Socket>` — resolves with the upstream proxy socket on successful upgrade, rejects on connection or socket error.
- If the upstream responds without upgrading (e.g., 404), the response is relayed to the client socket.
- For a non-upgrade response, the promise still rejects at response headers while the shared relay streams the body. Callers that want to preserve that response must not destroy the client socket merely because of this rejection.
- Uses `setupOutgoing()` and `setupSocket()` from shared utils, consistent with `ProxyServer.ws()`.
- Supports the same opt-in `upgradeTimeout` as `ProxyServer.ws()` (both covered in `test/upgrade-timeout.test.ts`).

## Tests (`test/`)

```
test/
├── index.test.ts                  — Main proxy: paths, headers, changeOrigin, xfwd, WebSocket, errors
├── fetch.test.ts                  — proxyFetch: TCP/Unix, GET/POST, redirects, cookies, 204/304, signal, timeout, xfwd, changeOrigin
├── upgrade.test.ts                — proxyUpgrade: WS proxy, addr formats, xfwd, error handling
├── upgrade-timeout.test.ts        — upgradeTimeout for both proxyUpgrade and ProxyServer.ws
├── http-proxy.test.ts             — Forward, target, WebSocket, socket.io, SSE, timeouts, error events
├── https-proxy.test.ts            — HTTPS targets, SSL certs, certificate validation
├── _utils.test.ts                 — setupOutgoing, setupSocket, path joining, auth, changeOrigin
├── early-response.test.ts         — Upstream replies before the request body is fully written (proxyFetch + proxy.web)
├── request-smuggling.test.ts      — End-to-end GHSA-ggv3-7p47-pfv8 reproduction (chunked payload hiding a smuggled request; asserts it never reaches a lenient upstream), ported from vercel/next.js
├── ws-response.test.ts            — Non-upgrade WS responses: chunked re-framing, fixed-length/bodyless preservation, hop-by-hop stripping, truncation, cancellation
├── types.test-d.ts                — TypeScript type assertions (vitest typecheck)
└── middleware/
    ├── web-incoming.test.ts       — deleteLength, timeout, XHeaders
    ├── web-outgoing.test.ts       — Redirect rewrite, writeHeaders, cookies, status codes
    └── ws-incoming.test.ts        — Method/header validation, error handling
```

### Running tests

```bash
pnpm vitest run test/<file>       # Single test file
pnpm vitest run                   # All tests
pnpm test                         # Lint + typecheck + tests with coverage
```

### Test expectations and parity

- The suite includes legacy parity tests ported from `http-party/node-http-proxy` plus project-specific tests (`test/server.test.ts`, `test/fetch.test.ts`, `test/types.test-d.ts`).
- `followRedirects` is natively implemented (no external dependency). See behavioral notes below.
- HTTPS tests rely on local fixtures in `test/fixtures/agent2-*.pem`.

## Tooling

| Tool               | Command                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build              | `pnpm build`                   | Uses `unbuild` → CJS + ESM + types in `dist/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Dev                | `pnpm dev`                     | Vitest watch mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Lint               | `pnpm lint`                    | `oxlint` + `oxfmt --check`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Format             | `pnpm fmt`                     | `oxlint --fix` + `oxfmt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Typecheck          | `pnpm typecheck`               | `tsgo --noEmit` (native TS preview)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Test               | `pnpm test`                    | Full: lint + typecheck + vitest with coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Ecosystem          | `pnpm test:ecosystem [target]` | Builds + `npm pack`s httpxy, clones an upstream consumer in a temp dir, overrides its httpxy dep with the local tarball, and runs its tests. Default target: `http-proxy-middleware`. Env: `KEEP=1` retains temp dirs; `REF=<git-ref>` pins the upstream checkout. Script: [scripts/ecosystem-test.mjs](scripts/ecosystem-test.mjs).                                                                                                                                                                                                                                                                                                                                                                                           |
| Bench (docker)     | `pnpm bench`                   | Compares httpxy against other proxies. Builds a Docker image and runs the target + each proxy in isolated `--cpus=1 --memory=256m` containers, driving them with `bombardier`. Flags: `-d <dur>` (default `1s`), `-c <conns>` (default `128`), `-s` (sequential). Requires Docker. Script: [bench/bench.ts](bench/bench.ts).                                                                                                                                                                                                                                                                                                                                                                                                   |
| Bench (standalone) | `pnpm bench:standalone`        | Same comparison **without Docker** — spawns the target + proxies as local Node child processes and drives them with a built-in, zero-dependency, multi-threaded HTTP load generator (`worker_threads`). Flags: `-d <dur>` (default `10s`), `-c <conns>` (default `50`), `-w <warmup>` (default `1s`), `-t <threads>` (default = driver core count), `-s` (sequential). On Linux with `taskset` (≥4 cores) it pins the target + each proxy to a dedicated core and the driver threads to a disjoint core set, approximating Docker's `--cpus=1`; elsewhere it falls back to no pinning (noisier). No `--memory` cap. Numbers are only meaningful relative to each other on the same host. Script: [bench/run.ts](bench/run.ts). |

## Benchmarks (`bench/`)

```
bench/
├── bench.ts            — Docker-based runner (bombardier in containers)
├── run.ts       — Standalone runner (child processes + multi-threaded load generator, no Docker)
├── _load-worker.ts     — worker_threads entry: one driver thread's share of the load
├── _report.ts          — Shared result types + formatting + markdown table output
├── _config.ts          — Shared config: PROXIES list, TARGET_PORT, POST_BODY
├── test.ts             — Validation harness (asserts every proxy echoes correctly) — both runners run this first
├── target.ts / src/*   — Echo target + one small entry per proxy under comparison
└── Dockerfile          — Image used only by the Docker runner
```

- Both runners share `_report.ts` (formatting) and `_config.ts` (proxy list / ports), so adding a proxy means editing `_config.ts` + adding a `bench/src/*.ts` entry once.
- The standalone load generator (no `bombardier`) splits the `-c` connection pool across `-t` `worker_threads`, each on its own libuv loop in `_load-worker.ts`; workers post raw latency samples (transferred `Float64Array`) back to `standalone.ts`, which merges them into rps / avg / p50 / p99 / throughput. Body-only bytes are counted (headers excluded), so throughput is approximate. rps/throughput use the mean of the workers' self-measured elapsed windows.
- **Isolation parity**: both runners share the host network (Docker uses `--network host`), so networking is not a differentiator. Docker's fairness comes from `--cpus=1` + `--memory=256m` per container. Standalone reproduces the CPU cap via `taskset` core-pinning on Linux (see the `spawnServer` / CPU-plan block) but has **no memory cap**. The driver is multi-threaded so a single JS thread is no longer the ceiling; worker threads inherit the process affinity mask and the kernel spreads them across the driver cores. Off Linux (no taskset) the driver, target, and proxy contend for the same cores and results are noisier.

## Key Types

```ts
type ProxyTarget = string | URL | ProxyTargetDetailed;

interface ProxyTargetDetailed {
  host?: string;
  port?: number | string;
  protocol?: string;
  hostname?: string;
  socketPath?: string;
  // TLS: key, passphrase, pfx, cert, ca, ciphers, secureProtocol
}

interface ProxyServerOptions {
  target?: ProxyTarget; // Proxy destination
  forward?: ProxyTarget; // Forward destination
  ws?: boolean; // Enable WebSocket proxying
  xfwd?: boolean; // Add x-forwarded-* headers
  changeOrigin?: boolean; // Rewrite Host header to target
  // ... 30+ more options for paths, headers, cookies, TLS, timeouts
}
```

## Conventions

- ESM only (`"type": "module"`)
- Strict TypeScript with `nodenext` module resolution
- Internal files prefixed with `_` (e.g., `_utils.ts`)
- Tests use `vitest` + `expect.js` assertions
- No production dependencies — Node.js built-ins only
- Semantic commits: `feat(scope):`, `fix(scope):`, `test:`, `chore:`

## Maintenance

- Keep `AGENTS.md` and `README.md` in sync with the current codebase.
- When you discover new behavior, constraints, architecture details, or workflows, document them in `AGENTS.md` for future agents.
- When implementation or design changes affect user-facing usage or project expectations, update `README.md` in the same change.
- Always add or update automated tests for behavior changes and bug fixes, including regression coverage that would fail without the change.
