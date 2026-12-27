import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import { loginFailures } from "../src/auth/rate-limit.js";

const windowMs = 15 * 60 * 1000;

const fail = (identifier: string, times: number): void => {
  for (let attempt = 0; attempt < times; attempt += 1) {
    loginFailures.recordFailure(identifier);
  }
};

const assertBlocked = (identifier: string): void => {
  assert.throws(
    () => loginFailures.assertAllowed(identifier),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 429);
      assert.equal(error.message, "Too many authentication attempts. Please try again later.");
      return true;
    },
  );
};

describe("loginFailures", () => {
  beforeEach(() => loginFailures.reset());

  it("blocks an identifier after 10 failures, and no other", () => {
    fail("9876543210", 9);
    loginFailures.assertAllowed("9876543210");

    fail("9876543210", 1);
    assertBlocked("9876543210");
    loginFailures.assertAllowed("9876543211");
  });

  it("allows it again 15 minutes after the first failure", (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 0 });
    fail("9876543210", 1);
    context.mock.timers.setTime(windowMs - 1);
    fail("9876543210", 9);
    assertBlocked("9876543210");

    context.mock.timers.setTime(windowMs);
    loginFailures.assertAllowed("9876543210");
    fail("9876543210", 9);
    loginFailures.assertAllowed("9876543210");
    fail("9876543210", 1);
    assertBlocked("9876543210");
  });

  it("forgets one identifier with clear and all of them with reset", () => {
    fail("9876543210", 10);
    fail("9876543211", 10);

    loginFailures.clear("9876543210");
    loginFailures.assertAllowed("9876543210");
    assertBlocked("9876543211");

    loginFailures.reset();
    loginFailures.assertAllowed("9876543211");
  });

  it("holds 10,000 identifiers and drops the oldest", () => {
    fail("oldest", 10);
    fail("second", 10);

    for (let index = 0; index < 9_998; index += 1) {
      fail(`filler-${index}`, 1);
    }

    // Counting again for an identifier it already holds drops nothing.
    fail("filler-0", 1);
    assertBlocked("oldest");

    fail("one more", 1);
    loginFailures.assertAllowed("oldest");
    assertBlocked("second");
  });
});
