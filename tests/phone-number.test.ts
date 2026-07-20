import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import { normalizeIndianPhoneNumber } from "../src/lib/phone-number.js";

describe("normalizeIndianPhoneNumber", () => {
  it("keeps canonical numbers and normalizes common Indian formats", () => {
    assert.equal(normalizeIndianPhoneNumber("9876543210", "phoneNumber"), "9876543210");
    assert.equal(normalizeIndianPhoneNumber("+91 98765-43210", "phoneNumber"), "9876543210");
    assert.equal(normalizeIndianPhoneNumber("0 (91234) 56780", "phoneNumber"), "9123456780");
    assert.equal(normalizeIndianPhoneNumber("0091 99887 76655", "phoneNumber"), "9988776655");
  });

  it("rejects values that cannot become exactly ten digits", () => {
    for (const value of ["", "12345", "+1 415 555 0100", "91 98765 43210 ext 2"]) {
      assert.throws(
        () => normalizeIndianPhoneNumber(value, "phoneNumber1"),
        (error: unknown) => {
          assert.ok(error instanceof HttpError);
          assert.equal(error.statusCode, 400);
          assert.equal(error.message, "phoneNumber1 must be a valid Indian phone number.");
          return true;
        },
      );
    }
  });
});
