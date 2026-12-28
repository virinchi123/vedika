import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const args = [
  "--import",
  "tsx",
  "--input-type=module",
  "--eval",
  'const { appConfig } = await import("./src/config/app.ts"); console.log(appConfig.trustProxyHops);',
];

const optionsFor = (environment: Record<string, string>) => ({
  cwd: new URL("..", import.meta.url),
  encoding: "utf8" as const,
  timeout: 20_000,
  env: {
    PATH: process.env.PATH,
    DATABASE_URL: "postgresql://unused@localhost:1/unused",
    JWT_SECRET: "unused",
    ...environment,
  },
});

const readTrustProxyHops = (environment: Record<string, string>): string =>
  execFileSync(process.execPath, args, optionsFor(environment)).trim();

describe("TRUST_PROXY_HOPS", () => {
  it("defaults to 1 in production and 0 elsewhere", () => {
    assert.equal(readTrustProxyHops({ NODE_ENV: "production" }), "1");
    assert.equal(readTrustProxyHops({ NODE_ENV: "development" }), "0");
    assert.equal(readTrustProxyHops({}), "0");
  });

  it("uses the value it is given", () => {
    assert.equal(readTrustProxyHops({ NODE_ENV: "production", TRUST_PROXY_HOPS: "0" }), "0");
    assert.equal(readTrustProxyHops({ TRUST_PROXY_HOPS: "2" }), "2");
  });

  it("stops startup unless it is a non-negative integer", () => {
    for (const value of ["", " ", "-1", "1.5", "true", "1e1", "99999999999999999999"]) {
      const { status, stderr } = spawnSync(process.execPath, args, optionsFor({ TRUST_PROXY_HOPS: value }));

      assert.equal(status, 1, value);
      assert.match(stderr, /TRUST_PROXY_HOPS must be a non-negative integer\./, value);
    }
  });
});
