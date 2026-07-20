import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { rotateFixedUserCredential } from "../src/auth/fixed-user-credential-rotation.js";
import { provisionFixedUsers } from "../src/auth/fixed-user-provisioning.js";
import { verifyPassword } from "../src/auth/password.js";
import { hashRefreshToken } from "../src/auth/tokens.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const adminEmail = "admin@example.com";
const managerEmail = "manager@example.com";
const oldAdminPassword = "admin-password";
const newAdminPassword = "new-admin-password";
const managerPassword = "manager-password";

const provisioningInput = {
  accounts: [
    { label: "ADMIN" as const, emailAddress: adminEmail, password: oldAdminPassword },
    { label: "MANAGER" as const, emailAddress: managerEmail, password: managerPassword },
  ] as const,
};

const rotationInput = {
  configuredEmailAddresses: [adminEmail, managerEmail] as const,
  targetEmailAddress: adminEmail,
  newPassword: newAdminPassword,
};

const login = (emailAddress: string, password: string) => api.post("/auth/login").send({
  emailAddress,
  password,
  deviceName: "Credential rotation test",
});

describe("fixed-user credential rotation", () => {
  it("updates exactly the selected password and atomically revokes all of that user's sessions", async () => {
    await provisionFixedUsers(prisma, provisioningInput);
    const originalManager = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: managerEmail },
    });

    const firstAdminLogin = await login(adminEmail, oldAdminPassword);
    const secondAdminLogin = await login(adminEmail, oldAdminPassword);
    const managerLogin = await login(managerEmail, managerPassword);
    assert.deepEqual(
      [firstAdminLogin.status, secondAdminLogin.status, managerLogin.status],
      [200, 200, 200],
    );

    const refresh = await api.post("/auth/refresh").send({
      refreshToken: firstAdminLogin.body.refreshToken,
      refreshRequestId: randomUUID(),
      sessionGeneration: firstAdminLogin.body.sessionGeneration,
    });
    assert.equal(refresh.status, 200);

    const result = await rotateFixedUserCredential(prisma, rotationInput);
    assert.deepEqual(result, {
      emailAddress: adminEmail,
      revokedSessionCount: 2,
    });

    const admin = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: adminEmail },
    });
    const manager = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: managerEmail },
    });
    assert.equal(await verifyPassword(oldAdminPassword, admin.passwordHash), false);
    assert.equal(await verifyPassword(newAdminPassword, admin.passwordHash), true);
    assert.equal(manager.passwordHash, originalManager.passwordHash);
    assert.equal(await verifyPassword(managerPassword, manager.passwordHash), true);

    assert.equal(
      await prisma.session.count({
        where: { userId: admin.id, revokedAt: null },
      }),
      0,
    );
    assert.equal(
      await prisma.session.count({
        where: { userId: manager.id, revokedAt: null },
      }),
      1,
    );
    assert.equal(
      await prisma.refreshTokenReplay.count({
        where: { session: { userId: admin.id } },
      }),
      0,
    );

    const oldAccess = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${refresh.body.accessToken}`);
    const oldPasswordLogin = await login(adminEmail, oldAdminPassword);
    const newPasswordLogin = await login(adminEmail, newAdminPassword);
    const managerStillWorks = await login(managerEmail, managerPassword);
    assert.equal(oldAccess.status, 401);
    assert.equal(oldPasswordLogin.status, 401);
    assert.equal(newPasswordLogin.status, 200);
    assert.equal(managerStillWorks.status, 200);
  });

  it("refuses a non-exact fixed-user database without changing credentials or sessions", async () => {
    await provisionFixedUsers(prisma, provisioningInput);
    const adminLogin = await login(adminEmail, oldAdminPassword);
    assert.equal(adminLogin.status, 200);
    const adminBefore = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: adminEmail },
    });
    await prisma.user.create({
      data: {
        emailAddress: "unexpected@example.com",
        passwordHash: "not-used",
      },
    });

    await assert.rejects(
      rotateFixedUserCredential(prisma, rotationInput),
      /does not contain exactly the configured admin and manager accounts/,
    );

    const adminAfter = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: adminEmail },
    });
    assert.equal(adminAfter.passwordHash, adminBefore.passwordHash);
    assert.equal(
      await prisma.session.count({
        where: { userId: adminAfter.id, revokedAt: null },
      }),
      1,
    );
  });

  it("does not miss a session committed by a login already holding the credential row lock", async () => {
    await provisionFixedUsers(prisma, provisioningInput);
    const admin = await prisma.user.findUniqueOrThrow({
      where: { emailAddress: adminEmail },
    });

    let rotationPromise: ReturnType<typeof rotateFixedUserCredential> | undefined;
    let insertedSessionId = "";
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "User" WHERE "id" = ${admin.id} FOR SHARE
      `;
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      assert.ok(pid);
      rotationPromise = rotateFixedUserCredential(prisma, rotationInput);
      await waitForBlockedByBackendPid(pid);

      const session = await tx.session.create({
        data: {
          userId: admin.id,
          refreshTokenHash: hashRefreshToken(randomBytes(32).toString("base64url")),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      insertedSessionId = session.id;
    });

    assert.ok(rotationPromise);
    const result = await rotationPromise;
    assert.equal(result.revokedSessionCount, 1);
    const insertedSession = await prisma.session.findUniqueOrThrow({
      where: { id: insertedSessionId },
    });
    assert.ok(insertedSession.revokedAt);
  });
});
