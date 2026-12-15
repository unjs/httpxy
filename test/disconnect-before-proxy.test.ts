import { describe, it, expect, vi } from "vitest";
import { Agent, createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { createProxyServer } from "../src/index.ts";
import { listenOn } from "./_utils.ts";

function busySockets(agent: Agent) {
  return Object.values(agent.sockets).reduce((n, list) => n + (list?.length ?? 0), 0);
}

describe("client disconnects before proxy.web() runs", () => {
  it("skips the upstream request and settles the proxy promise", async () => {
    let upstreamRequests = 0;
    const upstream = createServer((req, res) => {
      upstreamRequests++;
      res.end("ok");
    });
    const upstreamPort = await listenOn(upstream);
    const agent = new Agent({ keepAlive: true });

    let outcome: "resolved" | "rejected" | undefined;
    let proxied = 0;
    const proxy = createProxyServer({ target: `http://127.0.0.1:${upstreamPort}`, agent });
    const front = createServer(async (req, res) => {
      // Simulate async auth/token work that outlives the client connection.
      await new Promise<void>((resolve) => res.once("close", () => resolve()));
      await sleep(20);
      await proxy.web(req, res).then(
        () => (outcome = "resolved"),
        () => (outcome = "rejected"),
      );
      proxied++;
    });
    const port = await listenOn(front);

    try {
      await new Promise<void>((resolve) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 10);
        });
      });

      await vi.waitFor(() => expect(proxied).toBe(1));

      expect(outcome).toBe("resolved");
      expect(upstreamRequests).toBe(0);
      expect(busySockets(agent)).toBe(0);
    } finally {
      agent.destroy();
      await new Promise<void>((resolve) => front.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
