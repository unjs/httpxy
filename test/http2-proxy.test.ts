import * as http from "node:http";
import * as https from "node:https";
import * as http2 from "node:http2";
import * as httpProxy from "../src/index.ts";
import * as path from "node:path";
import * as fs from "node:fs";
import { describe, it, expect, afterAll, beforeAll, onTestFinished } from "vitest";

import { Agent, fetch } from "undici";
import { listenOn, proxyListen } from "./_utils.ts";

import { inspect } from "node:util";

const http1Agent = new Agent({
  allowH2: false,
  connect: {
    // Allow to use SSL self signed
    rejectUnauthorized: false,
  },
});
const http2Agent = new Agent({
  allowH2: true,
  connect: {
    // Allow to use SSL self signed
    rejectUnauthorized: false,
  },
});

describe("http/2 listener", () => {
  describe("http2 -> http", () => {
    let source: http.Server;
    let sourcePort: number;
    let proxy: httpProxy.ProxyServer;
    let proxyPort: number;

    beforeAll(async () => {
      source = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Hello from " + sourcePort);
      });
      sourcePort = await listenOn(source);

      proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
        ssl: {
          key: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-key.pem")),
          cert: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-cert.pem")),
        },
        http2: true,
        // Allow to use SSL self signed
        secure: false,
      });
      proxyPort = await proxyListen(proxy);
    });

    it("target http server should be working", async () => {
      try {
        const r = await (
          await fetch(`http://127.0.0.1:${sourcePort}`, { dispatcher: http1Agent })
        ).text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    it("fetch proxy server over http1", async () => {
      try {
        const r = await (
          await fetch(`https://127.0.0.1:${proxyPort}`, { dispatcher: http1Agent })
        ).text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    it("fetch proxy server over http2", async () => {
      try {
        const resp = await fetch(`https://127.0.0.1:${proxyPort}`, { dispatcher: http2Agent });
        const r = await resp.text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    afterAll(async () => {
      // cleans up
      await new Promise<void>((resolve) => proxy.close(resolve));
      source.close();
    });
  });

  describe("http2 -> https", () => {
    let source: https.Server;
    let sourcePort: number;
    let proxy: httpProxy.ProxyServer;
    let proxyPort: number;

    beforeAll(async () => {
      source = https.createServer(
        {
          key: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-key.pem")),
          cert: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-cert.pem")),
          ciphers: "AES128-GCM-SHA256",
        },
        function (req, res) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("Hello from " + sourcePort);
        },
      );

      sourcePort = await listenOn(source);

      proxy = httpProxy.createProxyServer({
        target: "https://127.0.0.1:" + sourcePort,
        ssl: {
          key: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-key.pem")),
          cert: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-cert.pem")),
        },
        http2: true,
        // Allow to use SSL self signed
        secure: false,
      });

      proxyPort = await proxyListen(proxy);
    });

    it("target https server should be working", async () => {
      try {
        const r = await (
          await fetch(`https://127.0.0.1:${sourcePort}`, { dispatcher: http1Agent })
        ).text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    it("fetch proxy server over http1", async () => {
      try {
        const r = await (
          await fetch(`https://127.0.0.1:${proxyPort}`, { dispatcher: http1Agent })
        ).text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    it("fetch proxy server over http2", async () => {
      try {
        const resp = await fetch(`https://127.0.0.1:${proxyPort}`, { dispatcher: http2Agent });
        const r = await resp.text();
        expect(r).to.eql("Hello from " + sourcePort);
      } catch (err) {
        expect.fail("Failed to fetch target server: " + inspect(err));
      }
    });

    afterAll(async () => {
      // cleans up
      await new Promise<void>((resolve) => proxy.close(resolve));
      source.close();
    });
  });

  describe("timeout", () => {
    it("should not add a timeout listener per request on one session", async () => {
      const source = http.createServer((_req, res) => {
        res.end("ok");
      });
      const sourcePort = await listenOn(source);
      onTestFinished(() => new Promise<void>((resolve) => source.close(() => resolve())));

      const proxy = httpProxy.createProxyServer({
        target: "http://127.0.0.1:" + sourcePort,
        ssl: {
          key: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-key.pem")),
          cert: fs.readFileSync(path.join(__dirname, "fixtures", "agent2-cert.pem")),
        },
        http2: true,
        timeout: 10_000,
      });
      // With HTTP/2, `req.socket.setTimeout()` is forwarded to the session,
      // so that is where the listener lands.
      const sessions = new Set<http2.Http2Session>();
      proxy.on("start", (req) => {
        sessions.add((req as unknown as http2.Http2ServerRequest).stream.session!);
      });
      const proxyPort = await proxyListen(proxy);
      onTestFinished(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

      const client = http2.connect(`https://127.0.0.1:${proxyPort}`, {
        rejectUnauthorized: false,
      });
      // Registered after the proxy's close, so it runs first: hooks run in
      // reverse order and the proxy waits for open sessions before it closes.
      onTestFinished(() => {
        client.destroy();
      });
      const get = () =>
        new Promise<void>((resolve, reject) => {
          const req = client.request({ ":path": "/" });
          req.on("error", reject);
          req.resume();
          req.on("end", resolve);
          req.end();
        });
      // A stream's `close` can arrive after the client has seen `end`.
      const settle = () => new Promise((r) => setTimeout(r, 10));

      await get();
      await settle();
      const [session] = sessions;
      const baseline = session!.listenerCount("timeout");

      for (let i = 0; i < 20; i++) {
        await get();
      }
      await settle();

      expect(sessions.size).toBe(1);
      expect(session!.listenerCount("timeout")).toBe(baseline);
    });
  });
});
