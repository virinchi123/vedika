import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { lockFor } from "../src/lib/advisory-locks.js";
import { prisma } from "../src/lib/prisma.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

describe("lockFor", () => {
  // During a release the previous version runs beside this one, and both have to take the same locks.
  it("takes the same number for each name as the previous versions, until the transaction ends", async () => {
    for (const [name, key] of [
      ["userAdministration", 1_920_001],
      ["eventStatusChanges", 1_920_002],
      ["eventTypeChanges", 1_920_003],
      ["servicePackageChanges", 1_920_004],
    ] as const) {
      const isFree = async () => {
        const [row] = await prisma.$queryRaw<Array<{ isFree: boolean }>>`
          SELECT pg_try_advisory_xact_lock(${key}::bigint) AS "isFree"
        `;

        return row!.isFree;
      };

      await prisma.$transaction(async (tx) => {
        await lockFor(tx, name);
        assert.equal(await isFree(), false, name);
      });
      assert.equal(await isFree(), true, name);
    }
  });
});
