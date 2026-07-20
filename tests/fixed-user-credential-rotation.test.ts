import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildFixedUserCredentialRotationConfirmation,
  parseFixedUserCredentialRotationEnvironment,
} from "../src/auth/fixed-user-credential-rotation.js";

const targetEmail = "admin@example.com";
const validEnvironment = {
  NODE_ENV: "production",
  VEDIKA_ADMIN_EMAIL: " Admin@Example.com ",
  VEDIKA_MANAGER_EMAIL: "manager@example.com",
  VEDIKA_FIXED_USER_ROTATION_EMAIL: " ADMIN@example.com ",
  VEDIKA_FIXED_USER_NEW_PASSWORD: "new-admin-password",
  FIXED_USER_CREDENTIAL_ROTATION_CONFIRMATION:
    buildFixedUserCredentialRotationConfirmation(targetEmail),
};

describe("fixed-user credential rotation environment", () => {
  it("requires production and a target-bound destructive confirmation", () => {
    assert.throws(
      () => parseFixedUserCredentialRotationEnvironment({
        ...validEnvironment,
        NODE_ENV: "development",
      }),
      /only with NODE_ENV=production/,
    );
    assert.throws(
      () => parseFixedUserCredentialRotationEnvironment({
        ...validEnvironment,
        FIXED_USER_CREDENTIAL_ROTATION_CONFIRMATION:
          "rotate-one-fixed-vedika-user:manager@example.com:and-revoke-all-sessions",
      }),
      /must equal rotate-one-fixed-vedika-user:admin@example.com:and-revoke-all-sessions/,
    );
  });

  it("normalizes the configured and target emails", () => {
    const result = parseFixedUserCredentialRotationEnvironment(validEnvironment);
    assert.deepEqual(result.configuredEmailAddresses, [
      "admin@example.com",
      "manager@example.com",
    ]);
    assert.equal(result.targetEmailAddress, targetEmail);
    assert.equal(result.newPassword, "new-admin-password");
  });

  it("rejects an account outside the two configured fixed users and weak passwords", () => {
    assert.throws(
      () => parseFixedUserCredentialRotationEnvironment({
        ...validEnvironment,
        VEDIKA_FIXED_USER_ROTATION_EMAIL: "other@example.com",
      }),
      /must match the configured admin or manager email/,
    );
    assert.throws(
      () => parseFixedUserCredentialRotationEnvironment({
        ...validEnvironment,
        VEDIKA_FIXED_USER_NEW_PASSWORD: "short",
      }),
      /at least 8 characters/,
    );
  });
});
