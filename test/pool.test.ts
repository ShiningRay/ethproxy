import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { UpstreamPool } from "../src/pool.js";
import type { HealthConfig } from "../src/config.js";

const health: HealthConfig = {
  pollIntervalMs: 60000, // manual polling in tests
  requestTimeoutMs: 2000,
  maxBlockLag: 5,
  failureThreshold: 2,
  maxRetries: 2,
  retryBaseDelayMs: 0,
  retryMaxDelayMs: 0,
  wsHeads: true,
  wsPingIntervalMs: 30000,
};

interface MockNode {
  url: string;
  close: () => Promise<void>;
  set: (state: {
    syncing?: boolean;
    block?: number;
    fail?: boolean;
    chainId?: number;
  }) => void;
}

const servers: Server[] = [];
const pools: UpstreamPool[] = [];

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function startMockNode(initial: {
  syncing?: boolean;
  block?: number;
  fail?: boolean;
  chainId?: number;
  /** Simulate a provider that does not serve eth_syncing (e.g. fullsend). */
  noSyncing?: boolean;
}): Promise<MockNode> {
  let state = {
    syncing: false,
    block: 100,
    fail: false,
    chainId: 1,
    noSyncing: false,
    ...initial,
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (state.fail) {
        res.writeHead(500).end("boom");
        return;
      }
      // WS probes against the derived wsUrl hit this plain HTTP port with a
      // GET upgrade request (no body) — don't choke on it.
      let calls: { id: number; method: string }[];
      try {
        calls = JSON.parse(body) as { id: number; method: string }[];
      } catch {
        res.writeHead(400).end("bad request");
        return;
      }
      const list = Array.isArray(calls) ? calls : [calls];
      const replies = list.map((c) => {
        if (c.method === "eth_syncing") {
          if (state.noSyncing) {
            return { jsonrpc: "2.0", id: null, error: { code: -32601, message: "method not supported: eth_syncing" } };
          }
          return { jsonrpc: "2.0", id: c.id, result: state.syncing ? { startingBlock: "0x0" } : false };
        }
        if (c.method === "eth_blockNumber") {
          return { jsonrpc: "2.0", id: c.id, result: `0x${state.block.toString(16)}` };
        }
        if (c.method === "eth_chainId") {
          return { jsonrpc: "2.0", id: c.id, result: `0x${state.chainId.toString(16)}` };
        }
        return { jsonrpc: "2.0", id: c.id, error: { code: -32601, message: "not found" } };
      });
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(Array.isArray(calls) ? replies : replies[0]));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
    set: (s) => {
      state = { ...state, ...s };
    },
  };
}

afterEach(async () => {
  for (const p of pools.splice(0)) p.stop();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe("UpstreamPool", () => {
  it("marks responsive nodes healthy and selects them", async () => {
    const node = await startMockNode({});
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(true);
    expect(pool.chainHead).toBe(100);
    expect(pool.select(1)[0]?.name).toBe("a");
  });

  it("estimates upstream latency from the poll round-trip time", async () => {
    const node = await startMockNode({});
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    const status = pool.status().upstreams[0]!;
    expect(typeof status.latencyMs).toBe("number");
    expect(status.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("excludes nodes that are still syncing", async () => {
    const node = await startMockNode({ syncing: true });
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(false);
    expect(pool.status().upstreams[0]?.syncing).toBe(true);
  });

  it("excludes nodes lagging behind the pool head", async () => {
    const ahead = await startMockNode({ block: 1000 });
    const behind = await startMockNode({ block: 980 }); // lag 20 > maxBlockLag 5
    const pool = new UpstreamPool(
      [
        { name: "ahead", url: ahead.url, weight: 1 },
        { name: "behind", url: behind.url, weight: 1 },
      ],
      health,
    );
    await pool.pollAll();
    expect(pool.chainHead).toBe(1000);
    expect(pool.select(10).map((u) => u.name)).toEqual(["ahead"]);

    // it recovers automatically once caught up
    behind.set({ block: 1000 });
    await pool.pollAll();
    expect(new Set(pool.select(10).map((u) => u.name))).toEqual(
      new Set(["ahead", "behind"]),
    );
  });

  it("marks failing nodes unhealthy after the threshold and recovers them", async () => {
    const node = await startMockNode({});
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(true);

    node.set({ fail: true });
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(true); // 1 failure < threshold 2
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(false);

    node.set({ fail: false });
    await pool.pollAll();
    expect(pool.hasEligible()).toBe(true);
  });

  it("weights selection round-robin by node weight", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 2 },
        { name: "b", url: b.url, weight: 1 },
      ],
      health,
    );
    await pool.pollAll();
    const counts = new Map<string, number>();
    for (let i = 0; i < 30; i++) {
      const pick = pool.select(1)[0]!;
      counts.set(pick.name, (counts.get(pick.name) ?? 0) + 1);
    }
    expect(counts.get("a")).toBe(20);
    expect(counts.get("b")).toBe(10);
  });

  it("weights selection by fractional weights", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0.5 },
      ],
      health,
    );
    await pool.pollAll();
    // Slots 100 vs 50 → selection cycle of 150; iterate exactly one full
    // cycle so the split is deterministic: 100 vs 50.
    const counts = new Map<string, number>();
    for (let i = 0; i < 150; i++) {
      const pick = pool.select(1)[0]!;
      counts.set(pick.name, (counts.get(pick.name) ?? 0) + 1);
    }
    expect(counts.get("a")).toBe(100);
    expect(counts.get("b")).toBe(50);
  });

  it("keeps weight-0 upstreams standby: skipped while regulars work, used when none do", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0 },
      ],
      health,
    );
    await pool.pollAll();
    expect(
      pool.status().upstreams.find((u) => u.name === "b")!.healthy,
    ).toBe(true);
    // While the regular upstream is eligible the standby is never picked,
    // neither as primary nor as failover.
    for (let i = 0; i < 10; i++) {
      expect(pool.select(1).map((u) => u.name)).toEqual(["a"]);
      expect(pool.select(5).map((u) => u.name)).toEqual(["a"]);
    }
    // Once nothing regular is selectable the standby takes over.
    a.set({ fail: true });
    await pool.pollAll();
    await pool.pollAll(); // failureThreshold 2
    expect(
      pool.status().upstreams.find((u) => u.name === "a")!.healthy,
    ).toBe(false);
    for (let i = 0; i < 5; i++) {
      expect(pool.select(1).map((u) => u.name)).toEqual(["b"]);
    }
    // Recovery hands traffic back to the regular pool.
    a.set({ fail: false });
    await pool.pollAll();
    expect(pool.select(1).map((u) => u.name)).toEqual(["a"]);
  });

  it("treats positive weights below the 0.01 granularity as standby", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0.004 },
      ],
      health,
    );
    await pool.pollAll();
    for (let i = 0; i < 10; i++) {
      expect(pool.select(1).map((u) => u.name)).toEqual(["a"]);
    }
    a.set({ fail: true });
    await pool.pollAll();
    await pool.pollAll(); // failureThreshold 2
    expect(pool.select(1).map((u) => u.name)).toEqual(["b"]);
  });

  it("standby upstreams skip the maxBlockLag check so slow polls stay takeover-capable", async () => {
    const a = await startMockNode({ block: 100 });
    const b = await startMockNode({ block: 50 });
    const c = await startMockNode({ block: 50 });
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 1 },
        { name: "c", url: c.url, weight: 0 },
      ],
      health,
    );
    await pool.pollAll();
    // chainHead is 100: b lags 50 blocks (> maxBlockLag 5) and is excluded
    // as a regular; the standby c at the same height stays takeover-capable
    // while a regular upstream still works.
    expect(pool.select(1).map((u) => u.name)).toEqual(["a"]);
    a.set({ fail: true });
    await pool.pollAll();
    await pool.pollAll(); // failureThreshold 2
    expect(pool.select(1).map((u) => u.name)).toEqual(["c"]);
  });

  it("polls standby upstreams on the slower standbyPollIntervalMs cadence", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0 },
      ],
      { ...health, pollIntervalMs: 30, standbyPollIntervalMs: 10000 },
    );
    const poll = vi.spyOn(
      pool as unknown as { poll: (u: { name: string }) => Promise<void> },
      "poll",
    );
    pool.start();
    await new Promise((r) => setTimeout(r, 200));
    pool.stop();
    const calls = (name: string) =>
      poll.mock.calls.filter(([u]) => u.name === name).length;
    // Initial pollAll plus several regular ticks; the standby only got its
    // initial poll — its next tick is due at 10s.
    expect(calls("a")).toBeGreaterThanOrEqual(4);
    expect(calls("b")).toBe(1);
  });

  it("defaults the standby cadence to pollIntervalMs when standbyPollIntervalMs is unset", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0 },
      ],
      { ...health, pollIntervalMs: 30 },
    );
    const poll = vi.spyOn(
      pool as unknown as { poll: (u: { name: string }) => Promise<void> },
      "poll",
    );
    pool.start();
    await new Promise((r) => setTimeout(r, 200));
    pool.stop();
    const calls = (name: string) =>
      poll.mock.calls.filter(([u]) => u.name === name).length;
    expect(calls("a")).toBeGreaterThanOrEqual(4);
    expect(calls("b")).toBeGreaterThanOrEqual(3);
  });

  it("selectStandby picks only weight-0 upstreams and honors exclude/minBlock", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const c = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 0 },
        { name: "c", url: c.url, weight: 0 },
      ],
      health,
    );
    await pool.pollAll();
    // Only standby candidates, deduped, in round-robin order.
    expect(pool.selectStandby(5).map((u) => u.name)).toEqual(["b", "c"]);
    // Already-tried names are excluded.
    expect(
      pool.selectStandby(5, undefined, undefined, new Set(["b", "c"])),
    ).toEqual([]);
    // Regular pool untouched: select() never returns standby while a works.
    expect(pool.select(5).map((u) => u.name)).toEqual(["a"]);
    // minBlock applies to the standby pool as well.
    b.set({ block: 97 });
    c.set({ block: 97 });
    await pool.pollAll();
    expect(pool.selectStandby(5, 99).map((u) => u.name)).toEqual([]);
    expect(pool.selectStandby(5, 97).map((u) => u.name)).toEqual(["b", "c"]);
  });

  it("spreads failover picks so neighbouring upstreams are not retried back to back", async () => {
    const a = await startMockNode({});
    const b = await startMockNode({});
    const c = await startMockNode({});
    const d = await startMockNode({});
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 1 },
        { name: "c", url: c.url, weight: 1 },
        { name: "d", url: d.url, weight: 1 },
      ],
      health,
    );
    await pool.pollAll();

    // With maxRetries = 2 the failover set must never be two neighbours:
    // providers that share a method-level restriction (e.g. returning 403
    // for the same methods) are commonly configured adjacent, and retrying
    // them back to back fails the request outright.
    for (let i = 0; i < 12; i++) {
      const picks = pool.select(2).map((u) => u.name);
      expect(picks).toHaveLength(2);
      const idx = picks.map((n) => ["a", "b", "c", "d"].indexOf(n));
      const adjacent =
        (idx[0]! + 1) % 4 === idx[1] || (idx[1]! + 1) % 4 === idx[0];
      expect(adjacent).toBe(false);
    }
  });

  it("excludes nodes on a different chain than the configured chainId", async () => {
    const mainnet = await startMockNode({ chainId: 1 });
    const bsc = await startMockNode({ chainId: 56 });
    const pool = new UpstreamPool(
      [
        { name: "mainnet", url: mainnet.url, weight: 1 },
        { name: "bsc", url: bsc.url, weight: 1 },
      ],
      health,
      undefined,
      1, // expected chainId
    );
    await pool.pollAll();
    expect(pool.chainId).toBe(1);
    expect(pool.select(10).map((u) => u.name)).toEqual(["mainnet"]);
  });

  it("adopts the majority chainId when none is configured", async () => {
    const a = await startMockNode({ chainId: 1 });
    const b = await startMockNode({ chainId: 1 });
    const rogue = await startMockNode({ chainId: 56 });
    const pool = new UpstreamPool(
      [
        { name: "a", url: a.url, weight: 1 },
        { name: "b", url: b.url, weight: 1 },
        { name: "rogue", url: rogue.url, weight: 1 },
      ],
      health,
    );
    await pool.pollAll();
    expect(pool.chainId).toBe(1);
    expect(new Set(pool.select(10).map((u) => u.name))).toEqual(
      new Set(["a", "b"]),
    );
  });

  it("exposes per-node chainId in status", async () => {
    const node = await startMockNode({ chainId: 1 });
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    expect(pool.status().chainId).toBe(1);
    expect(pool.status().upstreams[0]?.chainId).toBe(1);
  });

  it("tracks WS availability via the newHeads subscription and selects WS-healthy nodes for forwarding", async () => {
    const http = await startMockNode({});

    // No wsUrl configured: derived from the HTTP url, which is a plain HTTP
    // port — the subscription fails fast and the node is excluded from selectWs.
    const noWs = new UpstreamPool([{ name: "a", url: http.url, weight: 1 }], health);
    pools.push(noWs);
    await noWs.pollAll();
    expect(noWs.status().upstreams[0]?.wsHealthy).toBe(false);
    expect(noWs.selectWs(1)).toEqual([]);

    // With a working wsUrl the node becomes WS-healthy and selectable.
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.on("listening", r));
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const req = JSON.parse(data.toString()) as { id: number };
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "0x1" }));
      });
    });
    const wsPort = (wss.address() as AddressInfo).port;

    const withWs = new UpstreamPool(
      [{ name: "b", url: http.url, wsUrl: `ws://127.0.0.1:${wsPort}`, weight: 1 }],
      health,
    );
    pools.push(withWs);
    await withWs.pollAll();
    expect(withWs.status().upstreams[0]?.wsHealthy).toBe(true);
    expect(withWs.selectWs(1).map((u) => u.name)).toEqual(["b"]);

    // WS endpoint dies -> the persistent connection drops and marks it down;
    // it stays down on the next poll because reconnects are refused.
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await waitFor(() => withWs.status().upstreams[0]?.wsHealthy === false);
    await withWs.pollAll();
    expect(withWs.status().upstreams[0]?.wsHealthy).toBe(false);
  });

  it("keeps an upstream healthy when it does not support eth_syncing", async () => {
    const node = await startMockNode({ noSyncing: true, block: 100 });
    const pool = new UpstreamPool([{ name: "a", url: node.url, weight: 1 }], health);
    await pool.pollAll();
    // The poll batch answers eth_blockNumber but rejects eth_syncing; the
    // node is still usable and must not be counted as failed.
    expect(pool.status().upstreams[0]?.consecutiveFailures).toBe(0);
    expect(pool.status().upstreams[0]?.healthy).toBe(true);
    expect(pool.status().upstreams[0]?.blockNumber).toBe(100);
    expect(pool.select(1)[0]?.name).toBe("a");
  });

  it("aggregates syncing status: any syncing upstream makes the pool report syncing", async () => {
    const synced = await startMockNode({});
    const syncing = await startMockNode({ syncing: true });
    const pool = new UpstreamPool(
      [
        { name: "synced", url: synced.url, weight: 1 },
        { name: "syncing", url: syncing.url, weight: 1 },
      ],
      health,
      undefined,
      undefined,
      { mirror: false },
      { mirror: true },
    );
    pools.push(pool);
    const statuses: unknown[] = [];
    pool.onSyncingStatus((s) => statuses.push(s));
    await pool.pollAll();
    // One upstream is still syncing -> the aggregate is its progress object.
    expect(statuses.at(-1)).toEqual({ startingBlock: "0x0" });

    // Once it finishes, the aggregate flips to false.
    syncing.set({ syncing: false });
    await pool.pollAll();
    expect(statuses.at(-1)).toBe(false);

    // A dead upstream's last known status must not pin the aggregate:
    // while it was syncing, killing it (and the other node reporting
    // not-syncing) drops the pool back to false.
    syncing.set({ syncing: true });
    await pool.pollAll();
    expect(statuses.at(-1)).toEqual({ startingBlock: "0x0" });
    syncing.set({ fail: true });
    await pool.pollAll();
    expect(statuses.at(-1)).toBe(false);
  });
});
