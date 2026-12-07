import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

function writeConfig(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ethproxy-config-"));
  const path = join(dir, "config.yaml");
  writeFileSync(path, body);
  return path;
}

const BASE = `
upstreams:
  - name: a
    url: http://127.0.0.1:8545
`;

describe("config cross-field validation", () => {
  it("rejects reorg.windowSize below cache.finalityDepth when detection is on", () => {
    const path = writeConfig(
      `${BASE}cache:\n  finalityDepth: 64\nreorg:\n  enabled: true\n  windowSize: 32\n`,
    );
    expect(() => loadConfig(path)).toThrow(/windowSize/);
  });

  it("accepts a window covering finalityDepth", () => {
    const path = writeConfig(
      `${BASE}cache:\n  finalityDepth: 64\nreorg:\n  enabled: true\n  windowSize: 128\n`,
    );
    const config = loadConfig(path);
    expect(config.reorg.windowSize).toBe(128);
    expect(config.cache.unfinalizedTtlMs).toBe(900000);
  });

  it("allows a small window when detection is disabled", () => {
    const path = writeConfig(
      `${BASE}cache:\n  finalityDepth: 64\nreorg:\n  enabled: false\n  windowSize: 32\n`,
    );
    expect(() => loadConfig(path)).not.toThrow();
  });
});

describe("upstream weight", () => {
  it("defaults to 1", () => {
    const config = loadConfig(writeConfig(BASE));
    expect(config.upstreams[0]!.weight).toBe(1);
  });

  it("accepts fractional and zero weights", () => {
    const path = writeConfig(
      `upstreams:\n  - name: a\n    url: http://127.0.0.1:8545\n    weight: 0.5\n  - name: b\n    url: http://127.0.0.1:8546\n    weight: 0\n`,
    );
    const config = loadConfig(path);
    expect(config.upstreams[0]!.weight).toBe(0.5);
    expect(config.upstreams[1]!.weight).toBe(0);
  });

  it("rejects negative weights with a downweight hint", () => {
    const path = writeConfig(
      `upstreams:\n  - name: a\n    url: http://127.0.0.1:8545\n    weight: -1\n`,
    );
    expect(() => loadConfig(path)).toThrow(/downweight/);
  });

  it("rejects weights above 100", () => {
    const path = writeConfig(
      `upstreams:\n  - name: a\n    url: http://127.0.0.1:8545\n    weight: 101\n`,
    );
    expect(() => loadConfig(path)).toThrow(/upstreams\.0\.weight/);
  });
});

describe("status output config", () => {
  it("exposes upstream URLs by default", () => {
    const config = loadConfig(writeConfig(BASE));
    expect(config.hideUpstreamUrls).toBe(false);
  });

  it("parses hideUpstreamUrls", () => {
    const config = loadConfig(writeConfig(`${BASE}hideUpstreamUrls: true\n`));
    expect(config.hideUpstreamUrls).toBe(true);
  });
});

describe("auth config", () => {
  it("defaults to disabled with /healthz exempt", () => {
    const path = writeConfig(BASE);
    const config = loadConfig(path);
    expect(config.auth.enabled).toBe(false);
    expect(config.auth.realm).toBe("ethproxy");
    expect(config.auth.exemptPaths).toEqual(["/healthz"]);
  });

  it("treats empty credentials as unset so the example config loads", () => {
    const path = writeConfig(`${BASE}auth:\n  enabled: false\n  username: ""\n  password: ""\n`);
    const config = loadConfig(path);
    expect(config.auth.enabled).toBe(false);
    expect(config.auth.username).toBeUndefined();
    expect(config.auth.password).toBeUndefined();
  });

  it("still rejects enabled auth with empty credentials", () => {
    const path = writeConfig(`${BASE}auth:\n  enabled: true\n  username: ""\n  password: ""\n`);
    expect(() => loadConfig(path)).toThrow(/auth\.enabled/);
  });

  it("loads the shipped example config", () => {
    const example = fileURLToPath(new URL("../config.example.yaml", import.meta.url));
    const config = loadConfig(example);
    expect(config.auth.enabled).toBe(false);
  });

  it("rejects enabled without username/password", () => {
    const path = writeConfig(`${BASE}auth:\n  enabled: true\n  username: user\n`);
    expect(() => loadConfig(path)).toThrow(/auth\.enabled/);
  });

  it("accepts enabled with credentials", () => {
    const path = writeConfig(
      `${BASE}auth:\n  enabled: true\n  username: user\n  password: pass\n`,
    );
    const config = loadConfig(path);
    expect(config.auth.enabled).toBe(true);
  });

  it("defaults tokens to empty and tokenParam to \"token\"", () => {
    const config = loadConfig(writeConfig(BASE));
    expect(config.auth.tokens).toEqual([]);
    expect(config.auth.tokenParam).toBe("token");
  });

  it("accepts enabled with tokens and no Basic credentials", () => {
    const path = writeConfig(
      `${BASE}auth:\n  enabled: true\n  tokens:\n    - "8f3a7b2e5c1d9406ab3f7e2d81c5b60a"\n    - "d91c4f60b7a23e58c0fd1b24ae697d33"\n`,
    );
    const config = loadConfig(path);
    expect(config.auth.username).toBeUndefined();
    expect(config.auth.tokens).toHaveLength(2);
  });

  it("rejects tokens shorter than 16 characters", () => {
    const path = writeConfig(`${BASE}auth:\n  tokens:\n    - "short"\n`);
    expect(() => loadConfig(path)).toThrow(/at least 16 characters/);
  });

  it("parses a custom tokenParam", () => {
    const path = writeConfig(`${BASE}auth:\n  tokenParam: key\n`);
    const config = loadConfig(path);
    expect(config.auth.tokenParam).toBe("key");
  });

  it("rejects a non-ASCII realm", () => {
    const path = writeConfig(`${BASE}auth:\n  enabled: true\n  username: u\n  password: p\n  realm: "以大坊"\n`);
    expect(() => loadConfig(path)).toThrow(/printable ASCII/);
  });
});

describe("inbound rateLimit default", () => {
  it("disables limiting when the rateLimit key is absent", () => {
    const config = loadConfig(writeConfig(BASE));
    expect(config.rateLimit.enabled).toBe(false);
    // The disabled fallback still fills the numeric defaults so consumers
    // see a complete RateLimitConfig.
    expect(config.rateLimit.requestsPerSecond).toBe(50);
    expect(config.rateLimit.burst).toBe(100);
    expect(config.rateLimit.maxSubscriptionsPerIp).toBe(20);
  });

  it("keeps enabled=true default when the block is present", () => {
    const path = writeConfig(`${BASE}rateLimit:\n  requestsPerSecond: 10\n`);
    const config = loadConfig(path);
    expect(config.rateLimit.enabled).toBe(true);
    expect(config.rateLimit.requestsPerSecond).toBe(10);
    expect(config.rateLimit.burst).toBe(100);
  });

  it("honours explicit enabled=false in a present block", () => {
    const path = writeConfig(`${BASE}rateLimit:\n  enabled: false\n`);
    const config = loadConfig(path);
    expect(config.rateLimit.enabled).toBe(false);
  });
});
