import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  auditStoredUserEmails,
  FIXED_USER_PROVISION_CONFIRMATION,
  parseFixedUserProvisioningEnvironment,
} from "../src/auth/fixed-user-provisioning.js";

const validEnvironment = {
  NODE_ENV: "production",
  FIXED_USER_PROVISION_CONFIRMATION,
  VEDIKA_ADMIN_EMAIL: " Admin@Example.com ",
  VEDIKA_ADMIN_PASSWORD: "admin-password",
  VEDIKA_MANAGER_EMAIL: "manager@example.com",
  VEDIKA_MANAGER_PASSWORD: "manager-password",
};

describe("fixed-user provisioning environment", () => {
  it("requires production and an exact destructive-intent confirmation", () => {
    assert.throws(
      () => parseFixedUserProvisioningEnvironment({
        ...validEnvironment,
        NODE_ENV: "development",
      }),
      /only with NODE_ENV=production/,
    );
    assert.throws(
      () => parseFixedUserProvisioningEnvironment({
        ...validEnvironment,
        FIXED_USER_PROVISION_CONFIRMATION: "yes",
      }),
      /must equal provision-exactly-two-vedika-users/,
    );
  });

  it("normalizes distinct account emails and validates passwords", () => {
    const result = parseFixedUserProvisioningEnvironment(validEnvironment);
    assert.equal(result.accounts[0].emailAddress, "admin@example.com");
    assert.equal(result.accounts[1].emailAddress, "manager@example.com");
    assert.throws(
      () => parseFixedUserProvisioningEnvironment({
        ...validEnvironment,
        VEDIKA_MANAGER_EMAIL: "admin@example.com",
      }),
      /must be different/,
    );
    assert.throws(
      () => parseFixedUserProvisioningEnvironment({
        ...validEnvironment,
        VEDIKA_MANAGER_PASSWORD: "short",
      }),
      /at least 8 characters/,
    );
  });

  it("rejects duplicate normalized and noncanonical stored account emails", () => {
    assert.throws(
      () => auditStoredUserEmails(["admin@example.com", "Admin@example.com"]),
      /duplicate normalized email addresses/,
    );
    assert.throws(
      () => auditStoredUserEmails([" Admin@example.com "]),
      /noncanonical email addresses/,
    );
    assert.deepEqual(
      auditStoredUserEmails(["admin@example.com", "manager@example.com"]),
      ["admin@example.com", "manager@example.com"],
    );
  });
});
