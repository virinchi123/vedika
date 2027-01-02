import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";

const script = `
  const { deriveNextRefreshToken } = await import("./src/auth/tokens.ts");
  console.log(deriveNextRefreshToken("a-refresh-token"));
`;

const nextTokenFrom = (jwtSecret: string): string =>
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgresql://unused@localhost:1/unused",
      JWT_SECRET: jwtSecret,
    },
  }).trim();

describe("the next refresh token", () => {
  it("is the same on every server with the same secret, and another one with another secret", () => {
    const nextToken = nextTokenFrom("first");

    assert.match(nextToken, /^[\w-]{43}$/);
    assert.equal(nextTokenFrom("first"), nextToken);
    assert.notEqual(nextTokenFrom("second"), nextToken);
  });
});
