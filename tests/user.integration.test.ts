import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import { hashPassword } from "../src/auth/password.js";
import { prisma } from "../src/lib/prisma.js";
import { getUniqueConstraintKey } from "../src/lib/prisma-errors.js";
import { createUserRecord } from "../src/user/user.service.js";
import {
  api,
  authenticateAs,
  createTestUser,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const getMe = async (accessToken: string) => {
  const response = await api.get("/auth/me").set("Authorization", `Bearer ${accessToken}`);

  assert.equal(response.status, 200);
  assert.equal("passwordHash" in response.body.user, false);

  return response.body.user;
};

describe("createUserRecord", () => {
  it("stores a user without an email address", async () => {
    const passwordHash = await hashPassword("abcd123!");
    const user = await prisma.$transaction((transactionClient) =>
      createUserRecord(transactionClient, { name: "Satish Rao", phoneNumber: "9876543210", passwordHash }),
    );

    assert.deepEqual(Object.keys(user).sort(), [
      "createdAt",
      "emailAddress",
      "id",
      "name",
      "phoneNumber",
      "roles",
      "updatedAt",
    ]);
    assert.equal(user.name, "Satish Rao");
    assert.equal(user.emailAddress, null);
    assert.equal(user.phoneNumber, "9876543210");
    assert.deepEqual(user.roles, []);

    const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

    assert.equal(storedUser.emailAddress, null);
    assert.equal(storedUser.passwordHash, passwordHash);
  });

  it("rejects a mobile number that is already used", async () => {
    await createTestUser({ phoneNumber: "9876543210" });

    await assert.rejects(createTestUser({ phoneNumber: "9876543210" }), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.message, "A user with this mobile number already exists.");
      return true;
    });
    assert.equal(await prisma.user.count(), 1);
  });
});

describe("user roles", () => {
  it("returns no roles for a new user", async () => {
    const user = await getMe(await authenticateAs());

    assert.equal(user.name, "Test User");
    assert.deepEqual(user.roles, []);
  });

  it("returns VENDOR once for a user with several vendor categories", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await prisma.user.findFirstOrThrow();

    for (const name of ["Lighting", "Catering"]) {
      await prisma.vendorAssignment.create({
        data: { user: { connect: { id: userId } }, serviceCategory: { create: { name } } },
      });
    }

    assert.deepEqual((await getMe(accessToken)).roles, ["ADMIN", "VENDOR"]);
  });

  it("returns every role in one fixed order", async () => {
    const accessToken = await authenticateAs("VIEWER", "MANAGER", "ADMIN");
    const { id: userId } = await prisma.user.findFirstOrThrow();

    await prisma.vendorAssignment.create({
      data: { user: { connect: { id: userId } }, serviceCategory: { create: { name: "Lighting" } } },
    });

    assert.deepEqual((await getMe(accessToken)).roles, ["ADMIN", "MANAGER", "VENDOR", "VIEWER"]);
  });
});

describe("service categories", () => {
  it("rejects names that differ only by case", async () => {
    await prisma.serviceCategory.create({ data: { name: "Lighting" } });

    await assert.rejects(prisma.serviceCategory.create({ data: { name: "lighting" } }), (error: unknown) => {
      assert.notEqual(getUniqueConstraintKey(error), null);
      return true;
    });
    assert.equal(await prisma.serviceCategory.count(), 1);
  });
});
