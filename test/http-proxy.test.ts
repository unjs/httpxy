import { describe, it, expect } from "vitest";
import * as httpProxy from "../src/index.ts";
import http from "node:http";
import net from "node:net";
import * as ws from "ws";
import * as io from "socket.io";
import SSE from "sse";
import ioClient from "socket.io-client";
import type { AddressInfo } from "node:net";
import { listenOn, proxyListen } from "./_utils.ts";

// Source: https://github.com/http-party/node-http-proxy/blob/master/test/lib-http-proxy-test.js

describe("http-proxy", () => {
  describe("#createProxyServer", () => {
    it.skip("should throw without options", () => {
      let error;
      try {
        httpProxy.createProxyServer();
      } catch (error_) {
        error = error_;
      }

      expect(error).to.toBeInstanceOf(Error);
    });

    it("should return an object otherwise", () => {
      const obj = httpProxy.createProxyServer({
        target: "http://www.google.com:80",
      });

      expect(obj.web).to.toBeInstanceOf(Function);
      expect(obj.ws).to.instanceOf(Function);
      expect(obj.listen).to.instanceOf(Function);
    });

    it("should allow per-request target to override the default target", async () => {
      const serverA = http.createServer((_req, res) => {
        res.end("server A");
      });
      const serverB = http.createServer((_req, res) => {
        res.end("server B");
      });

      const portA = await listenOn(serverA);
      const portB = await listenOn(serverB);

      const proxy = httpProxy.createProxyServer({
        target: `http://127.0.0.1:${portA}`,
      });

      const proxyServer = http.createServer((req, res) => {
        void proxy
          .web(req, res, {
            target: `http://127.0.0.1:${portB}`,
          })
          .catch((error) => {
            if (!res.headersSent) {
              res.writeHead(502);
            }
            res.end(String(error));
          });
      });

      const proxyPort = await listenOn(proxyServer);

      try {
        const body = await new Promise<string>((resolve, reject) => {
          const req = http.get(`http://127.0.0.1:${proxyPort}/`, (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              data += chunk;
            });
            res.on("end", () => resolve(data));
            res.on("error", reject);
          });

          req.setTimeout(2000, () => {
            req.destroy(new Error("Timed out waiting for proxy response"));
          });
          req.on("error", reject);
        });

        expect(body).toBe("server B");
      } finally {
        proxyServer.close();
        proxy.close();
        serverA.close();
        serverB.close();
      }
    }, 10000);

    it("should allow per-request prependPath: false to override default prependPath on web()", async () => {
      let receivedUrl: string | undefined;
      const targetServer = http.createServer((req, res) => {
        receivedUrl = req.url;
        res.end("ok");
      });
      const targetPort = await listenOn(targetServer);

      const proxy = httpProxy.createProxyServer({
        target: `http://127.0.0.1:${targetPort}/api`,
      });

      const proxyServer = http.createServer((req, res) => {
        void proxy.web(req, res, { prependPath: false }).catch((error) => {
          if (!res.headersSent) {
            res.writeHead(502);
          }
          res.end(String(error));
        });
      });
      const proxyPort = await listenOn(proxyServer);

      try {
        const body = await new Promise<string>((resolve, reject) => {
          const req = http.get(`http://127.0.0.1:${proxyPort}/users`, (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              data += chunk;
            });
            res.on("end", () => resolve(data));
            res.on("error", reject);
          });
          req.on("error", reject);
        });

        expect(body).toBe("ok");
        expect(receivedUrl).toBe("/users");
      } finally {
        proxyServer.close();
        proxy.close();
        targetServer.close();
      }
    });

    it("should allow per-request prependPath: false to override default prependPath on ws()", async () => {
      let upgradeUrl: string | undefined;
      const destiny = new ws.WebSocketServer({ noServer: true });
      const targetServer = http.createServer();
      targetServer.on("upgrade", (req, socket, head) => {
        upgradeUrl = req.url;
        destiny.handleUpgrade(req, socket, head, (client) => {
          destiny.emit("connection", client, req);
        });
      });
      destiny.on("connection", (socket) => {
        socket.on("message", (msg) => {
          socket.send(msg.toString("utf8"));
        });
      });

      const targetPort = await listenOn(targetServer);
      const proxy = httpProxy.createProxyServer({
        target: `ws://127.0.0.1:${targetPort}/ws-base`,
      });

      const proxyServer = http.createServer();
      proxyServer.on("upgrade", (req, socket, head) => {
        void proxy.ws(req, socket as net.Socket, { prependPath: false }, head).catch(() => {
          socket.destroy();
        });
      });
      const proxyPort = await listenOn(proxyServer);

      const client = new ws.WebSocket(`ws://127.0.0.1:${proxyPort}/chat`);

      try {
        const msg = await new Promise<string>((resolve, reject) => {
          client.once("error", reject);
          client.once("open", () => {
            client.send("ping");
          });
          client.once("message", (data) => {
            client.off("error", reject);
            resolve(data.toString("utf8"));
          });
        });

        expect(msg).toBe("ping");
        expect(upgradeUrl).toBe("/chat");
      } finally {
        client.close();
        destiny.close();
        targetServer.close();
        proxy.close();
        proxyServer.close();
      }
    });
  });

  describe("#createProxyServer with forward options and using web-incoming passes", () => {
    it("should pipe the request using web-incoming#stream method", async () => {
      const source = http.createServer();
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        forward: "http://127.0.0.1:" + sourcePort,
      });
      const proxyPort = await proxyListen(proxy);

      const { promise, resolve } = Promise.withResolvers<void>();
      source.on("request", (req, res) => {
        expect(req.method).to.eql("GET");
        expect(Number.parseInt(req.headers.host!.split(":")[1]!)).toBe(proxyPort);
        source.close();
        proxy.close(resolve);
      });

      http.request("http://127.0.0.1:" + proxyPort, () => {}).end();

      await promise;
    });
  });

  describe("#createProxyServer using the web-incoming passes", () => {
    it("should proxy sse", async () => {
      const source = http.createServer();
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
      });
      const proxyPort = await proxyListen(proxy);

      const sse = new SSE(source, { path: "/" });
      sse.on("connection", (client) => {
        client.send("Hello over SSE");
        client.close();
      });

      const options = {
        hostname: "127.0.0.1",
        port: proxyPort,
      };

      const { promise, resolve } = Promise.withResolvers<void>();
      const req = http
        .request(options, (res) => {
          let streamData = "";
          res.on("data", (chunk) => {
            streamData += chunk.toString("utf8");
          });
          res.on("end", () => {
            expect(streamData).to.equal(":ok\n\ndata: Hello over SSE\n\n");
            source.close();
            proxy.close(resolve);
          });
        })
        .end();

      await promise;
    });

    it("should close downstream SSE stream when upstream aborts", async () => {
      const source = http.createServer((_, res) => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(":ok\n\n");

        setTimeout(() => {
          res.socket?.destroy();
        }, 20);
      });
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
      });
      const proxyPort = await proxyListen(proxy);

      const { promise, resolve } = Promise.withResolvers<void>();
      let gotFirstChunk = false;
      let requestError: Error | undefined;

      const finish = () => {
        source.close();
        proxy.close(resolve);
      };

      const timeout = setTimeout(() => {
        requestError = new Error("Timed out waiting for downstream SSE close");
        finish();
      }, 1000);

      http
        .request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            method: "GET",
          },
          (res) => {
            res.on("data", (chunk) => {
              if (chunk.toString("utf8").includes(":ok")) {
                gotFirstChunk = true;
              }
            });

            res.once("close", () => {
              clearTimeout(timeout);
              finish();
            });
          },
        )
        .on("error", (error) => {
          clearTimeout(timeout);
          requestError = error;
          finish();
        })
        .end();

      await promise;
      expect(requestError).toBeUndefined();
      expect(gotFirstChunk).toBe(true);
    });

    it("should destroy upstream proxy request when client aborts", async () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();

      // Track whether the upstream request was properly destroyed
      let upstreamReqDestroyed = false;

      const source = http.createServer((req, res) => {
        // SSE-like long-lived response
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(":ok\n\n");

        req.socket.on("close", () => {
          upstreamReqDestroyed = true;
        });
      });
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
      });
      const proxyPort = await proxyListen(proxy);

      const timeout = setTimeout(() => {
        reject(new Error("Timed out: upstream request was not destroyed after client abort"));
      }, 2000);

      // Make a request and abort it after receiving the first chunk
      const clientReq = http.request(
        { hostname: "127.0.0.1", port: proxyPort, method: "GET" },
        (res) => {
          res.once("data", () => {
            // Client received data, now abort the connection
            clientReq.destroy();
          });
        },
      );
      clientReq.end();

      // Poll for upstream destruction
      const check = setInterval(() => {
        if (upstreamReqDestroyed) {
          clearInterval(check);
          clearTimeout(timeout);
          source.close();
          proxy.close(() => resolve());
        }
      }, 20);

      await promise;
      expect(upstreamReqDestroyed).toBe(true);
    });

    it("should make the request on pipe and finish it", async () => {
      const source = http.createServer();
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
      });
      const proxyPort = await proxyListen(proxy);

      const { promise, resolve } = Promise.withResolvers<void>();
      source.on("request", (req, res) => {
        expect(req.method).to.eql("POST");
        expect(req.headers["x-forwarded-for"]).to.eql("127.0.0.1");
        expect(Number.parseInt(req.headers.host!.split(":")[1]!)).to.eql(proxyPort);
        source.close();
        proxy.close(() => {});
        resolve();
      });

      http
        .request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            method: "POST",
            headers: {
              "x-forwarded-for": "127.0.0.1",
            },
          },
          () => {},
        )
        .end();

      await promise;
    });
  });

  describe("#createProxyServer using the web-incoming passes", () => {
    it("should make the request, handle response and finish it", async () => {
      const source = http.createServer((req, res) => {
        expect(req.method).to.eql("GET");
        expect(Number.parseInt(req.headers.host!.split(":")[1]!)).to.eql(proxyPort);
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Hello from " + (source.address()! as any).port);
      });
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
        preserveHeaderKeyCase: true,
      });
      const proxyPort = await proxyListen(proxy);

      const { promise, resolve } = Promise.withResolvers<void>();
      http
        .request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            method: "GET",
          },
          (res) => {
            expect(res.statusCode).to.eql(200);
            expect(res.headers["content-type"]).to.eql("text/plain");
            if (res.rawHeaders != undefined) {
              expect(res.rawHeaders.indexOf("Content-Type")).not.to.eql(-1);
              expect(res.rawHeaders.indexOf("text/plain")).not.to.eql(-1);
            }

            res.on("data", (data) => {
              expect(data.toString()).to.eql("Hello from " + sourcePort);
            });

            res.on("end", () => {
              source.close();
              proxy.close(resolve);
            });
          },
        )
        .end();
      await promise;
    });
  });

  describe("#createProxyServer() method with error response", () => {
    it("should make the request and emit the error event", async () => {
      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:1",
      });

      const { promise, resolve } = Promise.withResolvers<void>();
      proxy.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNREFUSED");
        proxy.close(() => {});
        resolve();
      });

      const proxyPort = await proxyListen(proxy);

      http
        .request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            method: "GET",
          },
          () => {},
        )
        .end();

      await promise.catch(() => {});
    });

    it("should forward the target URL as the 4th argument of the error event", async () => {
      const target = "http://127.0.0.1:1";
      const proxy = httpProxy.createProxyServer({ target });

      const { promise, resolve } = Promise.withResolvers<URL | undefined>();
      proxy.on("error", (_err, _req, _res, url) => {
        proxy.close(() => {});
        resolve(url as URL | undefined);
      });

      const proxyPort = await proxyListen(proxy);

      http
        .request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            method: "GET",
          },
          () => {},
        )
        .end();

      const url = await promise;
      expect(url).toBeInstanceOf(URL);
      expect((url as URL).href).toBe(new URL(target).href);
    });
  });

  describe("#createProxyServer setting the correct timeout value", () => {
    it("should hang up the socket at the timeout", async () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      const source = http.createServer(function (_req, res) {
        setTimeout(() => {
          res.end("At this point the socket should be closed");
        }, 5);
      });
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
        timeout: 3,
      });
      const proxyPort = await proxyListen(proxy);

      proxy.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNRESET");
      });

      const testReq = http.request(
        {
          hostname: "127.0.0.1",
          port: proxyPort,
          method: "GET",
        },
        () => {},
      );

      testReq.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNRESET");
        proxy.close(() => {});
        source.close();
        resolve();
      });

      testReq.end();
      await promise;
    });
  });

  describe("#createProxyServer client disconnect", () => {
    it("should emit econnreset instead of error when client disconnects", async () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();

      // Target server that accepts connections but never responds
      const source = net.createServer();
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
      });

      // Intercept proxyReq to simulate the race condition where the client
      // has disconnected (socket is no longer writable) but req.socket.destroyed
      // is still false — reproducing the timing issue from upstream PR #1542.
      proxy.on("proxyReq", (proxyReq, req) => {
        setTimeout(() => {
          const socket = req.socket;
          Object.defineProperty(socket, "writable", {
            value: false,
            configurable: true,
          });
          Object.defineProperty(socket, "destroyed", {
            value: false,
            configurable: true,
          });
          proxyReq.emit(
            "error",
            Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          );
        }, 50);
      });

      const proxyServer = http.createServer((req, res) => {
        proxy.web(req, res);
      });
      const proxyPort = await listenOn(proxyServer);

      proxy.on("econnreset", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNRESET");
        proxy.close(() => {});
        proxyServer.close();
        source.close();
        resolve();
      });

      proxy.on("error", (err) => {
        proxy.close(() => {});
        proxyServer.close();
        source.close();
        reject(new Error(`Unexpected error event: ${(err as any).code || err.message}`));
      });

      const testReq = http.request(
        {
          hostname: "127.0.0.1",
          port: proxyPort,
          method: "GET",
        },
        () => {},
      );

      testReq.on("error", () => {
        // Expected
      });

      testReq.end();

      await promise;
    });
  });

  describe("#createProxyServer with xfwd option", () => {
    it("should not throw on empty http host header", async () => {
      const source = http.createServer();
      const sourcePort = await listenOn(source);

      const proxy = httpProxy.createProxyServer({
        forward: "http://127.0.0.1:" + sourcePort,
        xfwd: true,
      });
      const proxyPort = await proxyListen(proxy);

      const { promise, resolve } = Promise.withResolvers<void>();
      source.on("request", function (req, _res) {
        expect(req.method).to.eql("GET");
        // Host header is forwarded from the original request (not changed to source)
        expect(req.headers["x-forwarded-for"]).toBeDefined();
        source.close();
        proxy.close(resolve);
      });

      const socket = net.connect({ port: proxyPort }, () => {
        socket.write("GET / HTTP/1.0\r\n\r\n");
      });

      socket.on("data", () => {
        socket.end();
      });

      // Ignore socket errors during teardown (server may close before socket drains)
      socket.on("error", () => {});

      http.request("http://127.0.0.1:" + proxyPort, () => {}).end();
      await promise;
    });
  });

  describe("#createProxyServer using the ws-incoming passes", () => {
    it("should proxy the websockets stream", async () => {
      const destiny = new ws.WebSocketServer({ port: 0 });
      await new Promise<void>((r) => destiny.on("listening", r));
      const sourcePort = (destiny.address() as AddressInfo).port;

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;

      const { promise, resolve } = Promise.withResolvers<void>();
      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send("hello there");
      });

      client.on("message", (msg) => {
        expect(msg.toString("utf8")).toBe("Hello over websockets");
        client.close();
        destiny.close();
        proxyServer.close(resolve);
      });

      destiny.on("connection", (socket) => {
        socket.on("message", (msg) => {
          expect(msg.toString("utf8")).toBe("hello there");
          socket.send("Hello over websockets");
        });
      });

      await promise;
    });

    it("should emit error on proxy error", async () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      const proxy = httpProxy.createProxyServer({
        // Note: we don't ever listen on this port
        target: "ws://127.0.0.1:1",
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;
      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send("hello there");
      });

      let count = 0;
      function maybe_done() {
        count += 1;
        if (count === 2) resolve();
      }

      client.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNRESET");
        maybe_done();
      });

      proxy.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        expect((err as any).code).toBe("ECONNREFUSED");
        proxyServer.close(() => {});
        maybe_done();
      });
      await promise;
    });

    it("should close client socket if upstream is closed before upgrade", async () => {
      const { resolve, promise } = Promise.withResolvers<void>();

      const server = http.createServer();
      server.on("upgrade", function (req, socket, head) {
        const response = ["HTTP/1.1 404 Not Found", "Content-type: text/html", "", ""];
        socket.write(response.join("\r\n"));
        socket.end();
      });
      const sourcePort = await listenOn(server);

      const proxy = httpProxy.createProxyServer({
        // note: we don't ever listen on this port
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;
      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send("hello there");
      });

      client.on("error", (err) => {
        expect(err).toBeInstanceOf(Error);
        proxyServer.close(resolve);
      });

      await promise;
    });

    it("should not crash when upstream response errors during non-upgrade pipe", async () => {
      // Regression: https://github.com/http-party/node-http-proxy/pull/1439
      const { resolve, promise } = Promise.withResolvers<void>();

      const server = http.createServer((req, res) => {
        res.writeHead(502);
        res.write("partial");
        setTimeout(() => req.socket.destroy(), 10);
      });
      const sourcePort = await listenOn(server);

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });

      proxy.on("error", () => {
        // Error handler - the fix ensures this is called instead of crashing
      });

      const proxyPort = await proxyListen(proxy);

      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);
      client.on("error", () => {});
      client.on("close", () => {
        proxy.close(resolve);
      });

      await promise;
      server.close();
    });

    it("should proxy a socket.io stream", async () => {
      const { resolve, promise } = Promise.withResolvers<void>();

      const server = http.createServer();
      const sourcePort = await listenOn(server);

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;
      const destiny = new io.Server(server);

      function startSocketIo() {
        const client = ioClient("ws://127.0.0.1:" + proxyPort);
        client.on("connect", () => {
          client.emit("incoming", "hello there");
        });

        client.on("outgoing", (data: any) => {
          expect(data).toBe("Hello over websockets");
          client.disconnect();
          destiny.close();
          server.close();
          proxyServer.close(resolve);
        });
      }
      startSocketIo();

      destiny.on("connection", (socket) => {
        socket.on("incoming", (msg) => {
          expect(msg).toBe("hello there");
          socket.emit("outgoing", "Hello over websockets");
        });
      });

      await promise;
    });

    it("should emit open and close events when socket.io client connects and disconnects", async () => {
      const { resolve, promise } = Promise.withResolvers<void>();

      const server = http.createServer();
      const sourcePort = await listenOn(server);

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;
      const destiny = new io.Server(server);

      function startSocketIo() {
        const client = ioClient("ws://127.0.0.1:" + proxyPort);
        client.on("connect", () => {
          client.disconnect();
        });
      }
      let count = 0;

      proxyServer.on("open", () => {
        count += 1;
      });

      proxyServer.on("close", () => {
        destiny.close();
        server.close();
        proxyServer.close(() => {});
        expect(count).toBe(1);
        resolve();
      });

      startSocketIo();
      await promise;
    });

    it("should pass all set-cookie headers to client", async () => {
      const { resolve, promise } = Promise.withResolvers<void>();

      const destiny = new ws.WebSocketServer({ port: 0 });
      await new Promise<void>((r) => destiny.on("listening", r));
      const sourcePort = (destiny.address() as AddressInfo).port;

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;

      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("upgrade", (res) => {
        expect(res.headers["set-cookie"]).toHaveLength(2);
      });

      client.on("open", () => {
        client.close();
        destiny.close();
        proxyServer.close(resolve);
      });

      destiny.on("headers", (headers) => {
        headers.push("Set-Cookie: test1=test1", "Set-Cookie: test2=test2");
      });

      await promise;
    });

    it("should detect a proxyReq event and modify headers", async () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      const destiny = new ws.WebSocketServer({ port: 0 });
      await new Promise<void>((r) => destiny.on("listening", r));
      const sourcePort = (destiny.address() as AddressInfo).port;

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });

      proxy.on("proxyReqWs", function (proxyReq, req, socket, options, head) {
        proxyReq.setHeader("X-Special-Proxy-Header", "foobar");
      });

      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;

      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send("hello there");
      });

      client.on("message", (msg: any) => {
        expect(msg.toString("utf8")).toBe("Hello over websockets");
        client.close();
        destiny.close();
        proxyServer.close(resolve);
      });

      destiny.on("connection", function (socket, upgradeReq) {
        expect(upgradeReq.headers["x-special-proxy-header"]).to.eql("foobar");

        socket.on("message", (msg: any) => {
          expect(msg.toString("utf8")).toBe("hello there");
          socket.send("Hello over websockets");
        });
      });

      await promise;
    });

    it("should forward frames with single frame payload (including on node 4.x)", async () => {
      const { resolve, promise } = await Promise.withResolvers<void>();
      const payload = Array.from({ length: 65_529 }).join("0");

      const destiny = new ws.WebSocketServer({ port: 0 });
      await new Promise<void>((r) => destiny.on("listening", r));
      const sourcePort = (destiny.address() as AddressInfo).port;

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;

      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send(payload);
      });

      client.on("message", (msg) => {
        expect(msg.toString("utf8")).toBe("Hello over websockets");
        client.close();
        destiny.close();
        proxyServer.close(resolve);
      });

      destiny.on("connection", (socket) => {
        socket.on("message", (msg) => {
          expect(msg.toString("utf8")).toBe(payload);
          socket.send("Hello over websockets");
        });
      });

      await promise;
    });

    it("should forward continuation frames with big payload (including on node 4.x)", async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const payload = Array.from({ length: 65_530 }).join("0");

      const destiny = new ws.WebSocketServer({ port: 0 });
      await new Promise<void>((r) => destiny.on("listening", r));
      const sourcePort = (destiny.address() as AddressInfo).port;

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });
      const proxyPort = await proxyListen(proxy);
      const proxyServer = proxy;

      const client = new ws.WebSocket("ws://127.0.0.1:" + proxyPort);

      client.on("open", () => {
        client.send(payload);
      });

      client.on("message", (msg) => {
        expect(msg.toString("utf8")).toBe("Hello over websockets");
        client.close();
        destiny.close();
        proxyServer.close(resolve);
      });

      destiny.on("connection", (socket) => {
        socket.on("message", (msg) => {
          expect(msg.toString("utf8")).toBe(payload);
          socket.send("Hello over websockets");
        });
      });

      await promise;
    });

    it("should not crash when client socket errors before upstream upgrade (issue #79)", async () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      // Backend that delays responding to the upgrade request
      const server = http.createServer();
      server.on("upgrade", (_req, socket) => {
        // Never respond — simulate a slow/hanging backend
        socket.on("error", () => {});
        setTimeout(() => socket.destroy(), 500);
      });
      const sourcePort = await listenOn(server);

      const proxy = httpProxy.createProxyServer({
        target: "ws://127.0.0.1:" + sourcePort,
        ws: true,
      });

      // Intercept the ws stream pass to inject an error on the client socket
      // before the upstream upgrade response arrives
      proxy.before("ws", "", ((_req: any, socket: any) => {
        // After the proxy sets up the upstream request but before the
        // upgrade callback fires, simulate a client disconnect (ECONNRESET)
        setTimeout(() => {
          socket.destroy(new Error("read ECONNRESET"));
        }, 50);
      }) as any);

      const proxyPort = await proxyListen(proxy);

      proxy.on("error", () => {
        // The error should be caught here, not crash the process
        proxy.close(() => {});
        server.close();
        resolve();
      });

      // Use a raw TCP socket to send a WebSocket upgrade request
      const client = net.connect(proxyPort, "127.0.0.1", () => {
        client.write(
          "GET / HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n" +
            "\r\n",
        );
      });
      client.on("error", () => {});

      await promise;
    });
  });
});
