import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import { Prisma } from "../src/generated/prisma/client.js";
import { assertAmountsAsLoaded, changesAnAmount } from "../src/service/service-amounts.js";

const decimal = (value: string | null) => (value === null ? null : new Prisma.Decimal(value));
const amounts = (contractedAmount: string | null) => ({ contractedAmount: decimal(contractedAmount) });
const stored = (contractedAmount: string | null) => ({
  ...amounts(contractedAmount),
  grossCommission: null,
  deduction: null,
});

describe("changesAnAmount", () => {
  it("compares values, and keeps empty, 0 and left out apart", () => {
    assert.equal(changesAnAmount(stored("100.00"), {}), false);
    assert.equal(changesAnAmount(stored("100.00"), { contractedAmount: undefined }), false);
    assert.equal(changesAnAmount(stored("100.00"), amounts("100")), false);
    assert.equal(changesAnAmount(stored(null), amounts(null)), false);
    assert.equal(changesAnAmount(stored("100.00"), amounts("100.01")), true);
    assert.equal(changesAnAmount(stored(null), amounts("0")), true);
    assert.equal(changesAnAmount(stored("0.00"), amounts(null)), true);
  });
});

describe("assertAmountsAsLoaded", () => {
  const check = (now: string | null, next: string | null, was: string | null) => () =>
    assertAmountsAsLoaded(stored(now), amounts(next), amounts(was));

  it("accepts an amount that is still the loaded one, or already the one that is sent", () => {
    for (const [now, next, was] of [
      ["100.00", "200", "100"],
      [null, "200", null],
      ["200.00", "200", "100"],
      [null, null, "100"],
    ] as const) {
      assert.doesNotThrow(check(now, next, was));
    }
  });

  it("refuses to replace any other amount", () => {
    for (const [now, next, was] of [
      ["150.00", "200", "100"],
      ["0.00", "200", null],
      [null, "200", "0"],
      ["0.00", null, "100"],
    ] as const) {
      assert.throws(check(now, next, was), (error) => error instanceof HttpError && error.code === "SERVICE_CHANGED");
    }
  });

  it("compares nothing when the loaded amount isn't known", () => {
    assert.doesNotThrow(() => assertAmountsAsLoaded(stored("150.00"), amounts("200"), {}));
  });
});
