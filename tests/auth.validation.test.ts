import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import {
  parseIndianMobileNumber,
  parseNewPassword,
  parseOptionalString,
} from "../src/auth/auth.validation.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";

const assertBadRequest = (run: () => unknown, message: string): void => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.message, message);
    return true;
  });
};

describe("parseOptionalString", () => {
  it("returns null for missing values and blank strings", () => {
    assert.equal(parseOptionalString(undefined, { fieldName: "nickname" }), null);
    assert.equal(parseOptionalString(null, { fieldName: "nickname" }), null);
    assert.equal(parseOptionalString("   ", { fieldName: "nickname" }), null);
  });

  it("trims values by default", () => {
    assert.equal(parseOptionalString("  Pixel 9  ", { fieldName: "deviceName" }), "Pixel 9");
  });

  it("can preserve whitespace when trim is disabled", () => {
    assert.equal(parseOptionalString("  padded  ", { fieldName: "notes", trim: false }), "  padded  ");
  });

  it("enforces string input", () => {
    assert.throws(() => parseOptionalString(42, { fieldName: "nickname" }), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.message, "nickname must be a string.");
      return true;
    });
  });

  it("supports field-specific limits", () => {
    assert.equal(parseOptionalString("abcdef", { fieldName: "nickname", maxLength: 4 }), "abcd");
  });

  it("supports device-name style caps without a field-specific wrapper", () => {
    const longDeviceName = "x".repeat(150);

    assert.equal(parseOptionalString(longDeviceName, { fieldName: "deviceName", maxLength: 120 }), "x".repeat(120));
  });
});

describe("parseIndianMobileNumber", () => {
  it("returns the 10 digits without a country code or leading zero", () => {
    for (const raw of ["9876543210", "+91 98765 43210", "09876543210"]) {
      assert.equal(parseIndianMobileNumber(raw), "9876543210");
    }
  });

  it("rejects anything that is not an Indian mobile number", () => {
    for (const raw of ["1234567890", "5876543210", "98765", "+1 555 521 5570", "", undefined, null, 9876543210]) {
      assertBadRequest(() => parseIndianMobileNumber(raw), "Enter a valid 10-digit Indian mobile number.");
    }
  });
});

describe("parseNewPassword", () => {
  it("accepts 8 to 128 characters and never trims", () => {
    assert.equal(parseNewPassword("abcd123!"), "abcd123!");
    assert.equal(parseNewPassword(" abcd123!"), " abcd123!");
    assert.equal(parseNewPassword("a1!" + "x".repeat(125)).length, 128);
  });

  it("rejects passwords that break the rule", () => {
    for (const bad of [
      "abc12!",
      "abcdefg!",
      "1234567!",
      "abcd1234",
      "abcd 1234",
      "a1!" + "x".repeat(126),
      "",
      undefined,
      12345678,
    ]) {
      assertBadRequest(
        () => parseNewPassword(bad),
        "Password must be 8 to 128 characters and include a letter, a number and a special character.",
      );
    }
  });
});

describe("password hashing", () => {
  it("hashes with scrypt parameters N=16384, r=8, p=5", async () => {
    const hash = await hashPassword("abcd123!");

    assert.match(hash, /^scrypt\$v1\$16384\$8\$5\$/);
    assert.equal(await verifyPassword("abcd123!", hash), true);
    assert.equal(await verifyPassword("abcd123?", hash), false);
  });

  it("still accepts hashes made with p=1", async () => {
    const salt = randomBytes(16).toString("base64url");
    const derivedKey = scryptSync("abcd123!", salt, 64, { N: 16_384, r: 8, p: 1 }).toString("base64url");
    const oldHash = ["scrypt", "v1", 16_384, 8, 1, salt, derivedKey].join("$");

    assert.equal(await verifyPassword("abcd123!", oldHash), true);
    assert.equal(await verifyPassword("abcd123?", oldHash), false);
  });
});
