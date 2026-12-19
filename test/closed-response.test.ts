import { Agent, createServer, request, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createProxyServer } from "../src/index.ts";
import { listenOn } from "./_utils.ts";

let upstream: Server;
let upstreamPort: number;
let upstreamHits = 0;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    upstreamHits++;
    res.end("ok");
  });
  upstreamPort = await listenOn(upstream);
});

afterAll(async () => {
  upstream.closeAllConnections();
  await new Promise<void>((r) => upstream.close(() => r()));
});

describe("web() after the client response is closed", () => {
  it("does not send the upstream request and resolves", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const proxy = createProxyServer({ target: `http://127.0.0.1:${upstreamPort}`, agent });
    let webResult: Promise<void> | undefined;
    const proxyServer = createServer((req, res) => {
      // Simulate async work (auth, token refresh, ...) that outlives the client
      res.once("close", () => {
        webResult = proxy.web(req, res);
      });
    });
    const proxyPort = await listenOn(proxyServer);

    upstreamHits = 0;
    await new Promise<void>((resolve) => {
      const clientReq = request({ port: proxyPort, path: "/" });
      clientReq.on("error", () => resolve());
      clientReq.end();
      setTimeout(() => clientReq.destroy(), 50);
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(webResult).toBeDefined();
    const settled = await Promise.race([
      webResult!.then(() => "resolved"),
      new Promise((r) => setTimeout(() => r("pending"), 500)),
    ]);
    expect(settled).toBe("resolved");
    expect(upstreamHits).toBe(0);
    // No socket is left busy in the keep-alive agent
    expect(Object.keys(agent.sockets)).toHaveLength(0);

    agent.destroy();
    await new Promise<void>((r) => proxyServer.close(() => r()));
  });
});
