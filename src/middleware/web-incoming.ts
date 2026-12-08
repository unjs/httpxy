import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { Http2ServerRequest } from "node:http2";
import type { ProxyTargetDetailed } from "../types.ts";
import nodeHTTP from "node:http";
import nodeHTTPS from "node:https";
import {
  drainAfterEarlyResponse,
  forceConnectionCloseForTransferEncoding,
  getPort,
  hasEncryptedConnection,
  isSSL,
  setupOutgoing,
} from "../_utils.ts";
import { webOutgoingMiddleware } from "./web-outgoing.ts";
import { type ProxyMiddleware, defineProxyMiddleware } from "./_utils.ts";

const nativeAgents = { http: nodeHTTP, https: nodeHTTPS };
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/**
 * Sets `content-length` to '0' for bodyless DELETE/OPTIONS requests.
 * Only applies when the request carries neither `content-length` nor `transfer-encoding`.
 * A chunked request (`transfer-encoding` present) has a body that is still streamed
 * downstream, so rewriting it to `content-length: 0` would desync the proxy.
 */
export const deleteLength = defineProxyMiddleware((req) => {
  if (
    (req.method === "DELETE" || req.method === "OPTIONS") &&
    !req.headers["content-length"] &&
    !req.headers["transfer-encoding"]
  ) {
    req.headers["content-length"] = "0";
  }
});

/**
 * Sets timeout in request socket if it was specified in options.
 *
 * `socket.setTimeout(ms, cb)` adds `cb` as a `'timeout'` listener on the
 * socket, and a keep-alive connection serves many requests, so the listener is
 * removed once this request's response closes. Otherwise every request on the
 * connection leaves one behind, keeping its closure alive until the socket
 * closes (and tripping `MaxListenersExceededWarning` after 10 requests).
 *
 * For HTTP/2, `req.socket` is a compatibility proxy that forwards `setTimeout`
 * to the session but `removeListener` to the session's underlying socket, so
 * the listener is removed from the session directly.
 */
export const timeout = defineProxyMiddleware((req, res, options) => {
  if (options.timeout) {
    const socket = req.socket;
    const onTimeout = () => {
      socket.destroy();
    };
    socket.setTimeout(options.timeout, onTimeout);
    const owner = (req as Http2ServerRequest).stream?.session ?? socket;
    res.once("close", () => {
      owner.removeListener("timeout", onTimeout);
    });
  }
});

/**
 * Sets `x-forwarded-*` headers if specified in config.
 */
export const XHeaders = defineProxyMiddleware((req, res, options) => {
  if (!options.xfwd) {
    return;
  }

  const encrypted = (req as any).isSpdy || hasEncryptedConnection(req);
  const values = {
    for: req.connection.remoteAddress || req.socket.remoteAddress,
    port: getPort(req),
    proto: encrypted ? "https" : "http",
  };

  for (const header of ["for", "port", "proto"] as const) {
    const key = "x-forwarded-" + header;
    if (!req.headers[key] && values[header] !== undefined) {
      req.headers[key] = values[header];
    }
  }

  req.headers["x-forwarded-host"] =
    req.headers["x-forwarded-host"] || req.headers[":authority"] || req.headers.host || "";
});

/**
 * Does the actual proxying. If `forward` is enabled fires up
 * a ForwardStream, same happens for ProxyStream. The request
 * just dies otherwise.
 *
 */
export const stream = defineProxyMiddleware((req, res, options, server, head, callback) => {
  // And we begin!
  server.emit("start", req, res, options.target || options.forward);

  const http = nativeAgents.http;
  const https = nativeAgents.https;

  const maxRedirects =
    typeof options.followRedirects === "number"
      ? options.followRedirects
      : options.followRedirects
        ? 5
        : 0;

  if (options.forward) {
    // If forward enable, so just pipe the request
    const forwardReq = (isSSL.test(options.forward.protocol || "http") ? https : http).request(
      setupOutgoing(options.ssl || {}, options, req, "forward"),
    );

    // error handler (e.g. ECONNRESET, ECONNREFUSED)
    // Handle errors on incoming request as well as it makes sense to
    const forwardError = createErrorHandler(forwardReq, options.forward);
    req.on("error", forwardError);
    forwardReq.on("error", forwardError);

    (options.buffer || req).pipe(forwardReq);
    if (!options.target) {
      res.end();
      return;
    }
  }

  // Request initalization
  const proxyReq = (isSSL.test(options.target.protocol || "http") ? https : http).request(
    setupOutgoing(options.ssl || {}, options, req),
  );

  // Enable developers to modify the proxyReq before headers are sent
  proxyReq.on("socket", (_socket) => {
    if (server && !proxyReq.getHeader("expect")) {
      server.emit("proxyReq", proxyReq, req, res, options);
    }
  });

  // allow outgoing socket to timeout so that we could
  // show an error page at the initial request
  if (options.proxyTimeout) {
    proxyReq.setTimeout(options.proxyTimeout, function () {
      proxyReq.destroy();
    });
  }

  // Abort proxy request when client disconnects
  res.on("close", function () {
    if (!res.writableFinished) {
      proxyReq.destroy();
    }
  });

  // handle errors in proxy and incoming request, just like for forward proxy
  const proxyError = createErrorHandler(proxyReq, options.target);
  req.on("error", proxyError);
  proxyReq.on("error", proxyError);

  function createErrorHandler(proxyReq: ClientRequest, url: URL | ProxyTargetDetailed) {
    return function proxyError(err: Error) {
      if (!req.socket?.writable && (err as NodeJS.ErrnoException).code === "ECONNRESET") {
        server.emit("econnreset", err, req, res, url);
        return proxyReq.destroy();
      }

      if (callback) {
        callback(err, req, res, url);
      } else {
        server.emit("error", err, req, res, url);
      }
    };
  }

  // Buffer request body when following redirects (needed for 307/308 replay)
  let bodyBuffer: Buffer | undefined;

  // Start sending the body once a socket is assigned (right after "proxyReq"
  // listeners had a chance to mutate headers) but without waiting for it to
  // connect. Ending the request earlier (e.g. bodyless GET queued behind a busy
  // agent) flushes headers before "proxyReq" fires (chimurai/http-proxy-middleware#472).
  // Waiting for "connect" deadlocks with mocked sockets from request interceptors
  // (msw / @mswjs/interceptors, nock), which only emit "connect" *after* the
  // outgoing request has been fully written (unjs/httpxy#166).
  proxyReq.once("socket", () => {
    const source = options.buffer || req;
    if (maxRedirects > 0) {
      const chunks: Buffer[] = [];
      source.on("data", (chunk: Buffer) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        proxyReq.write(chunk);
      });
      source.on("end", () => {
        bodyBuffer = Buffer.concat(chunks);
        proxyReq.end();
      });
      source.on("error", (err: Error) => {
        proxyReq.destroy(err);
      });
    } else {
      source.pipe(proxyReq);
    }
  });

  function handleResponse(proxyRes: IncomingMessage, redirectCount: number, currentUrl: URL) {
    const statusCode = proxyRes.statusCode!;

    if (
      maxRedirects > 0 &&
      redirectStatuses.has(statusCode) &&
      redirectCount < maxRedirects &&
      proxyRes.headers.location
    ) {
      // Drain the redirect response body
      proxyRes.resume();

      const location = new URL(proxyRes.headers.location, currentUrl);

      // 301/302/303 → GET without body; 307/308 → preserve method and body
      const preserveMethod = statusCode === 307 || statusCode === 308;
      const redirectMethod = preserveMethod ? req.method || "GET" : "GET";

      const isHTTPS = isSSL.test(location.protocol);
      const agent = isHTTPS ? https : http;

      // Build headers from original request
      const redirectHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
      if (options.headers) {
        Object.assign(redirectHeaders, options.headers);
      }
      redirectHeaders.host = location.host;

      // Strip sensitive headers on cross-origin redirects
      if (location.host !== currentUrl.host) {
        delete redirectHeaders.authorization;
        delete redirectHeaders.cookie;
      }

      // Drop body-related headers when method changes to GET
      if (!preserveMethod) {
        delete redirectHeaders["content-length"];
        delete redirectHeaders["content-type"];
        delete redirectHeaders["transfer-encoding"];
      }

      // Request smuggling hardening (GHSA-ggv3-7p47-pfv8): this replay bypasses
      // setupOutgoing, so force `connection: close` on a chunked 307/308 replay to
      // stop a caller-supplied keep-alive agent from reusing the upstream socket.
      forceConnectionCloseForTransferEncoding(redirectHeaders);

      const redirectOpts: nodeHTTP.RequestOptions = {
        hostname: location.hostname,
        port: location.port || (isHTTPS ? 443 : 80),
        path: location.pathname + location.search,
        method: redirectMethod,
        headers: redirectHeaders,
        agent: options.agent || false,
      };

      if (isHTTPS) {
        (redirectOpts as nodeHTTPS.RequestOptions).rejectUnauthorized =
          options.secure === undefined ? true : options.secure;
      }

      const redirectReq = agent.request(redirectOpts);

      if (server && !redirectReq.getHeader("expect")) {
        server.emit("proxyReq", redirectReq, req, res, options);
      }

      if (options.proxyTimeout) {
        redirectReq.setTimeout(options.proxyTimeout, () => {
          redirectReq.destroy();
        });
      }

      const redirectError = createErrorHandler(redirectReq, location);
      redirectReq.on("error", redirectError);

      redirectReq.on("response", (nextRes: IncomingMessage) => {
        handleResponse(nextRes, redirectCount + 1, location);
      });

      if (preserveMethod && bodyBuffer && bodyBuffer.length > 0) {
        redirectReq.end(bodyBuffer);
      } else {
        redirectReq.end();
      }

      return;
    }

    // Non-redirect response (or max redirects exceeded)
    if (server) {
      server.emit("proxyRes", proxyRes, req, res);
    }

    if (!res.headersSent && !options.selfHandleResponse) {
      for (const pass of webOutgoingMiddleware) {
        if (pass(req, res, proxyRes, options)) {
          break;
        }
      }
    }

    if (res.finished) {
      if (server) {
        server.emit("end", req, res, proxyRes);
      }
    } else {
      res.on("close", function () {
        proxyRes.destroy();
      });
      proxyRes.on("close", function () {
        if (!proxyRes.complete && !res.destroyed) {
          res.destroy();
        }
      });
      proxyRes.on("error", function (err) {
        if (!res.destroyed) {
          res.destroy(err);
        }

        if (server.listenerCount("error") > 0) {
          server.emit("error", err, req, res, currentUrl);
        }
      });
      proxyRes.on("end", function () {
        if (server) {
          server.emit("end", req, res, proxyRes);
        }
      });
      if (!options.selfHandleResponse) {
        proxyRes.pipe(res);
      }
    }
  }

  proxyReq.on("response", function (proxyRes) {
    // Only the piped body can stall; the `followRedirects` tee writes without
    // backpressure, so destroying the request there would just truncate the body.
    if (maxRedirects === 0) {
      drainAfterEarlyResponse(proxyReq, proxyRes, options.buffer || req);
    }
    handleResponse(proxyRes, 0, options.target as URL);
  });
});

export const webIncomingMiddleware: readonly ProxyMiddleware<ServerResponse>[] = [
  deleteLength,
  timeout,
  XHeaders,
  stream,
] as const;
