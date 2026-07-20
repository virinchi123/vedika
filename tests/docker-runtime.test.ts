import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

describe("Docker runtime Prisma configuration", () => {
  it("copies every source-only dependency loaded by prisma.config.ts", async () => {
    const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
    assert.match(dockerfile, /COPY --from=build \/app\/src\/config \.\/src\/config/);
    assert.match(
      dockerfile,
      /COPY --from=build \/app\/src\/auth\/registration-policy\.ts \.\/src\/auth\/registration-policy\.ts/,
    );
  });

  it("includes the compiled one-shot fixed-user administration commands", async () => {
    const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts?: Record<string, string> };

    assert.match(dockerfile, /COPY --from=build \/app\/dist \.\/dist/);
    assert.equal(
      packageJson.scripts?.["provision:fixed-users"],
      "node dist/scripts/provision-fixed-users.js",
    );
    assert.equal(
      packageJson.scripts?.["rotate:fixed-user-credential"],
      "node dist/scripts/rotate-fixed-user-credential.js",
    );
  });
});
