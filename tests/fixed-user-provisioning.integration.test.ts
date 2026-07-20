import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { provisionFixedUsers } from "../src/auth/fixed-user-provisioning.js";
import { verifyPassword } from "../src/auth/password.js";
import { prisma } from "../src/lib/prisma.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const input = {
  accounts: [
    {
      label: "ADMIN" as const,
      emailAddress: "admin@example.com",
      password: "admin-password",
    },
    {
      label: "MANAGER" as const,
      emailAddress: "manager@example.com",
      password: "manager-password",
    },
  ] as const,
};

describe("fixed-user provisioning", () => {
  it("atomically creates exactly two accounts and is create-only on replay", async () => {
    const first = await provisionFixedUsers(prisma, input);
    assert.deepEqual(first.createdLabels, ["ADMIN", "MANAGER"]);
    assert.deepEqual(first.existingLabels, []);

    const admin = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: "admin@example.com" },
    });
    assert.equal(await verifyPassword("admin-password", admin.passwordHash), true);
    const firstHash = admin.passwordHash;

    const second = await provisionFixedUsers(prisma, {
      accounts: [
        { ...input.accounts[0], password: "different-admin-password" },
        { ...input.accounts[1], password: "different-manager-password" },
      ],
    });
    assert.deepEqual(second.createdLabels, []);
    assert.deepEqual(second.existingLabels, ["ADMIN", "MANAGER"]);
    const unchangedAdmin = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: "admin@example.com" },
    });
    assert.equal(unchangedAdmin.passwordHash, firstHash);
    assert.equal(await prisma.user.count(), 2);
  });

  it("refuses an unexpected third account without creating either fixed account", async () => {
    await prisma.user.create({
      data: {
        emailAddress: "unexpected@example.com",
        passwordHash: "not-used",
      },
    });
    await assert.rejects(
      provisionFixedUsers(prisma, input),
      /contains accounts outside the configured admin and manager emails/,
    );
    assert.equal(await prisma.user.count(), 1);
    assert.equal(
      await prisma.user.count({
        where: { emailAddress: { in: ["admin@example.com", "manager@example.com"] } },
      }),
      0,
    );
  });
});
