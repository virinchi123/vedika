import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolvePublicRegistrationEnabled } from "../src/auth/registration-policy.js";

describe("public registration policy", () => {
  it("cannot be enabled in production", () => {
    assert.equal(resolvePublicRegistrationEnabled("production", undefined), false);
    assert.equal(resolvePublicRegistrationEnabled("production", "true"), false);
  });

  it("is disabled by default outside tests", () => {
    assert.equal(resolvePublicRegistrationEnabled("development", undefined), false);
  });

  it("supports test registration and an explicit non-production opt-in", () => {
    assert.equal(resolvePublicRegistrationEnabled("test", undefined), true);
    assert.equal(resolvePublicRegistrationEnabled("development", "TRUE"), true);
  });
});
