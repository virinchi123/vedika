import assert from "node:assert/strict";
import { describe, it } from "node:test";

import pg from "pg";

import { HttpError } from "../src/auth/http-error.js";
import { hashPassword } from "../src/auth/password.js";
import type { StaffRole } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { getUniqueConstraintKey } from "../src/lib/prisma-errors.js";
import { lockUserAdministration } from "../src/user/user-admin-lock.js";
import { createUserRecord } from "../src/user/user.service.js";
import {
  api,
  authenticateAs,
  createTestUser,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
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

describe("deleting a user", () => {
  it("removes their roles, vendor assignments and sessions but keeps their audit events", async () => {
    await authenticateAs("MANAGER", "VIEWER");
    const { id: userId } = await prisma.user.findFirstOrThrow();

    await prisma.vendorAssignment.create({
      data: { user: { connect: { id: userId } }, serviceCategory: { create: { name: "Lighting" } } },
    });
    const auditEvent = await prisma.userAuditEvent.create({
      data: { action: "USER_CREATED", actorUserId: userId, actorName: "Test User", targetUserId: userId },
    });

    assert.equal(await prisma.userRole.count({ where: { userId } }), 2);
    assert.equal(await prisma.vendorAssignment.count({ where: { userId } }), 1);
    assert.equal(await prisma.session.count({ where: { userId } }), 1);

    await prisma.user.delete({ where: { id: userId } });

    assert.equal(await prisma.userRole.count(), 0);
    assert.equal(await prisma.vendorAssignment.count(), 0);
    assert.equal(await prisma.session.count(), 0);
    assert.equal(await prisma.serviceCategory.count(), 1);
    assert.deepEqual(await prisma.userAuditEvent.findMany(), [auditEvent]);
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

  it("can't be deleted while assigned to a vendor", async () => {
    const { id: userId } = await createTestUser();
    const { serviceCategoryId } = await prisma.vendorAssignment.create({
      data: { user: { connect: { id: userId } }, serviceCategory: { create: { name: "Lighting" } } },
    });

    await assert.rejects(prisma.serviceCategory.delete({ where: { id: serviceCategoryId } }), { code: "P2003" });
    assert.equal(await prisma.serviceCategory.count(), 1);
    assert.equal(await prisma.vendorAssignment.count(), 1);
  });
});

const deniedBody = { error: "You are not authorized to perform this action." };

const send = (method: "get" | "head" | "post" | "delete", url: string, accessToken: string) =>
  api[method](url).set("Authorization", `Bearer ${accessToken}`);

const listUsers = async (accessToken: string, query: Record<string, string> = {}) => {
  const response = await send("get", "/users", accessToken).query(query);

  assert.equal(response.status, 200, response.text);
  assert.equal(response.text.includes("passwordHash"), false);
  assert.deepEqual(Object.keys(response.body).sort(), ["pageInfo", "total", "users"]);

  return response.body as {
    users: Array<{ id: string; name: string | null; phoneNumber: string | null; roles: string[] }>;
    total: number;
    pageInfo: { limit: number; hasNextPage: boolean; nextCursor: string | null };
  };
};

const listNames = async (accessToken: string, query: Record<string, string>) => {
  const { users, total } = await listUsers(accessToken, query);

  assert.equal(total, users.length);

  return users.map(({ name }) => name).sort();
};

const listAllPages = async (accessToken: string, query: Record<string, string>) => {
  const pages: Array<Awaited<ReturnType<typeof listUsers>>> = [];
  let cursor: string | null = null;

  do {
    const page: Awaited<ReturnType<typeof listUsers>> = await listUsers(
      accessToken,
      cursor === null ? query : { ...query, cursor },
    );
    pages.push(page);
    cursor = page.pageInfo.nextCursor;
  } while (cursor !== null && pages.length < 20);

  return pages;
};

const makeVendor = async (userId: string, ...categoryNames: string[]) => {
  for (const name of categoryNames) {
    await prisma.vendorAssignment.create({
      data: { user: { connect: { id: userId } }, serviceCategory: { create: { name } } },
    });
  }
};

// Signs in someone who can use the Users API, and returns their id too.
const signInAdmin = async () => {
  const accessToken = await authenticateAs("ADMIN");

  return { accessToken, id: (await getMe(accessToken)).id as string };
};

const newUser = { name: "Satish Rao", phoneNumber: "9876543210", password: "Satish-pass-1!" };

// Holds the lock that creating and deleting need while the action runs, then lets the request go on.
const whileRequestWaitsForLock = async <T>(startRequest: () => Promise<T>, action: () => Promise<unknown>): Promise<T> => {
  let pendingRequest: Promise<T> | undefined;

  await prisma.$transaction(async (transactionClient) => {
    await lockUserAdministration(transactionClient);
    pendingRequest = startRequest();
    await waitForBlockedStatement("SELECT pg_advisory_xact_lock");
    await action();
  });

  return pendingRequest!;
};

describe("access to the users API", () => {
  const requests = (userId: string) =>
    [
      ["get", "/users", undefined],
      ["get", "/users?role=unknown", undefined],
      ["head", "/users", undefined],
      ["post", "/users", newUser],
      ["post", "/users", {}],
      ["delete", `/users/${userId}`, undefined],
      ["delete", "/users/unknown", undefined],
    ] as const;

  it("needs a token", async () => {
    const { id } = await createTestUser();

    for (const [method, url, body] of requests(id)) {
      const response = await api[method](url).send(body);

      assert.equal(response.status, 401, `${method} ${url}`);
      if (method !== "head") {
        assert.deepEqual(response.body, { error: "Invalid or missing access token." });
      }
    }

    assert.equal(await prisma.user.count(), 1);
  });

  for (const [caller, roles, isVendor] of [
    ["a Manager", ["MANAGER"], false],
    ["a Viewer", ["VIEWER"], false],
    ["a Vendor", [], true],
    ["a user without a role", [], false],
  ] as Array<[string, StaffRole[], boolean]>) {
    it(`is denied to ${caller}`, async () => {
      const { id } = await createTestUser({ name: "Someone Else" });
      const accessToken = await authenticateAs(...roles);
      if (isVendor) {
        await makeVendor((await getMe(accessToken)).id, "Lighting");
      }

      for (const [method, url, body] of requests(id)) {
        const response = await send(method, url, accessToken).send(body);

        assert.equal(response.status, 403, `${method} ${url}`);
        if (method !== "head") {
          assert.deepEqual(response.body, deniedBody);
        }
      }

      assert.equal(await prisma.user.count(), 2);
      assert.equal(await prisma.userAuditEvent.count(), 0);
    });
  }
});

describe("POST /users", () => {
  it("creates a user without a role, who can sign in but has no access", async () => {
    const { accessToken } = await signInAdmin();
    const response = await send("post", "/users", accessToken).send({
      name: "  Satish Rao ",
      phoneNumber: "+91 98765 43210",
      password: newUser.password,
    });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ["user"]);

    const { id, createdAt, updatedAt, ...user } = response.body.user;

    assert.deepEqual(user, { name: "Satish Rao", emailAddress: null, phoneNumber: "9876543210", roles: [] });
    assert.ok(id && createdAt && updatedAt);

    const signIn = await api
      .post("/auth/login")
      .send({ phoneNumber: newUser.phoneNumber, password: newUser.password });

    assert.equal(signIn.status, 200);
    assert.equal(signIn.body.user.id, id);

    const bookings = await send("get", "/event-bookings", signIn.body.accessToken);

    assert.equal(bookings.status, 403);
    assert.deepEqual(bookings.body, deniedBody);
  });

  it("rejects invalid details", async () => {
    const { accessToken } = await signInAdmin();
    const invalidPassword =
      "Password must be 8 to 128 characters and include a letter, a number and a special character.";

    for (const [body, error] of [
      [{ ...newUser, name: "   " }, "User name is required."],
      [{ ...newUser, name: "a".repeat(121) }, "User name must be 120 characters or fewer."],
      [{ ...newUser, name: 5 }, "User name must be a string."],
      [{ ...newUser, name: "Satish\u0000Rao" }, "User name must not contain control characters."],
      [{ ...newUser, phoneNumber: "12345" }, "Enter a valid 10-digit Indian mobile number."],
      [{ ...newUser, phoneNumber: undefined }, "Enter a valid 10-digit Indian mobile number."],
      [{ ...newUser, password: "password" }, invalidPassword],
      [{ ...newUser, password: undefined }, invalidPassword],
      [[], "body must be an object."],
    ] as const) {
      const response = await send("post", "/users", accessToken).send(body);

      assert.equal(response.status, 400, error);
      assert.deepEqual(response.body, { error });
    }

    assert.equal(await prisma.user.count(), 1);
    assert.equal(await prisma.userAuditEvent.count(), 0);
    assert.equal(
      (await send("post", "/users", accessToken).send({ ...newUser, name: ` ${"a".repeat(120)} ` })).status,
      201,
    );
  });

  it("creates one user when the same request arrives twice at once", async () => {
    const { accessToken } = await signInAdmin();
    const responses = await Promise.all([1, 2].map(() => send("post", "/users", accessToken).send(newUser)));

    assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 409]);
    assert.deepEqual(responses.find(({ status }) => status === 409)!.body, {
      error: "A user with this mobile number already exists.",
    });
    assert.equal(await prisma.user.count({ where: { phoneNumber: newUser.phoneNumber } }), 1);
    assert.equal(await prisma.userAuditEvent.count(), 1);
  });
});

describe("GET /users", () => {
  it("searches part of a name in any case, and digits in the number", async () => {
    const { accessToken } = await signInAdmin();
    await createTestUser({ name: "Satish Rao", phoneNumber: "9876543210" });
    await createTestUser({ name: "Priya 100%", phoneNumber: "8123456789" });
    await createTestUser({ name: "back\\slash_name", phoneNumber: "7123456700" });

    for (const [search, names] of [
      ["TISH r", ["Satish Rao"]],
      ["  satish  ", ["Satish Rao"]],
      ["98765 43210", ["Satish Rao"]],
      ["+91 98765", ["Satish Rao"]],
      ["+91 98765 43210", ["Satish Rao"]],
      ["919876543210", ["Satish Rao"]],
      ["09876543210", ["Satish Rao"]],
      ["0 98765 43210", ["Satish Rao"]],
      ["00919876543210", ["Satish Rao"]],
      ["543", ["Satish Rao"]],
      ["8123", ["Priya 100%"]],
      ["+91 987", ["Satish Rao"]],
      ["00000000000", []],
      ["%", ["Priya 100%"]],
      ["_", ["back\\slash_name"]],
      ["\\", ["back\\slash_name"]],
      ["s%h", []],
      ["Rao_", []],
      ["nobody", []],
    ] as Array<[string, string[]]>) {
      assert.deepEqual(await listNames(accessToken, { search }), names, search);
    }
  });

  it("searches numbers from the first digit when the text can only be a number", async () => {
    const { accessToken } = await signInAdmin();
    await createTestUser({ name: "Satish Rao", phoneNumber: "9876543210" });
    await createTestUser({ name: "Hall 98 +91", phoneNumber: "8123456777" });
    await createTestUser({ name: "Priya", phoneNumber: "7199456700" });

    for (const [search, names] of [
      ["98", ["Hall 98 +91", "Satish Rao"]],
      ["9-8", ["Satish Rao"]],
      ["(98)", ["Satish Rao"]],
      ["2", ["Hall 98 +91", "Satish Rao"]],
      ["32", ["Satish Rao"]],
      ["19", ["Priya"]],
      // The country code alone, even half typed, says nothing about the number.
      ["+", ["Hall 98 +91"]],
      ["+9", ["Hall 98 +91"]],
      ["+91", ["Hall 98 +91"]],
      ["+91 ", ["Hall 98 +91"]],
      ["(+91)", []],
      ["+ 91", []],
      ["-", []],
      ["( )", []],
      ["+91 2", ["Hall 98 +91", "Satish Rao"]],
      ["+91 98", ["Satish Rao"]],
      ["(+91) 98", ["Satish Rao"]],
      ["+91-98765-43210", ["Satish Rao"]],
      // Letters or other signs still need three digits.
      ["Hall 9", ["Hall 98 +91"]],
      ["no 98", []],
      ["no 987", ["Satish Rao"]],
      ["98%", []],
    ] as Array<[string, string[]]>) {
      // Leaves out the Admin, whose number differs from run to run.
      assert.deepEqual(await listNames(accessToken, { search, role: "NONE" }), names, search);
    }
  });

  it("treats a blank search as no search", async () => {
    const { accessToken } = await signInAdmin();
    await prisma.user.create({ data: { emailAddress: "person@example.com", passwordHash: "unused" } });

    for (const query of [{}, { search: "" }, { search: "   " }] as Array<Record<string, string>>) {
      const { users, total } = await listUsers(accessToken, query);

      assert.equal(total, 2);
      assert.deepEqual(
        users.map(({ name, phoneNumber }) => name === null && phoneNumber === null),
        [true, false],
      );
    }
  });

  it("leaves out everyone with the excluded role before it fills a page", async () => {
    const { accessToken, id: adminId } = await signInAdmin();
    const managers = Array.from({ length: 101 }, (_, index) => ({
      id: `manager-${index}`,
      name: `Manager ${index}`,
      passwordHash: "unused",
    }));
    await prisma.user.createMany({ data: managers });
    await prisma.userRole.createMany({ data: managers.map(({ id }) => ({ userId: id, role: "MANAGER" })) });

    const { users, total, pageInfo } = await listUsers(accessToken, { excludeRole: "MANAGER", limit: "100" });

    assert.deepEqual(users.map(({ id }) => id), [adminId]);
    assert.equal(total, 1);
    assert.deepEqual(pageInfo, { limit: 100, hasNextPage: false, nextCursor: null });
    assert.equal((await listUsers(accessToken, { search: "Manager 10", excludeRole: "MANAGER" })).total, 0);
    assert.equal((await listUsers(accessToken, { search: "Manager 10", excludeRole: "VIEWER" })).total, 2);
  });

  it("lists the people who hold a role, each once", async () => {
    const { accessToken } = await signInAdmin();
    await createTestUser({ name: "Viewer", roles: ["VIEWER"] });
    const { id: managerId } = await createTestUser({ name: "Manager and Vendor", roles: ["MANAGER"] });
    await makeVendor(managerId, "Lighting", "Catering");
    await createTestUser({ name: "No role" });

    for (const [role, name, roles] of [
      ["ADMIN", "Test User", ["ADMIN"]],
      ["VIEWER", "Viewer", ["VIEWER"]],
      ["MANAGER", "Manager and Vendor", ["MANAGER", "VENDOR"]],
      ["VENDOR", "Manager and Vendor", ["MANAGER", "VENDOR"]],
      ["NONE", "No role", []],
    ] as const) {
      const { users, total } = await listUsers(accessToken, { role });

      assert.deepEqual(users.map((user) => [user.name, user.roles]), [[name, roles]], role);
      assert.equal(total, 1, role);
    }

    // A Vendor without a staff role isn't in "No role yet" either.
    const { id: vendorId } = await createTestUser({ name: "Vendor" });
    await makeVendor(vendorId, "Flowers");

    assert.deepEqual(await listNames(accessToken, { role: "NONE" }), ["No role"]);
    assert.deepEqual(await listNames(accessToken, { role: "VENDOR", search: "and" }), ["Manager and Vendor"]);
    assert.deepEqual(await listNames(accessToken, { role: "VIEWER", search: "and" }), []);
  });

  it("pages through a role with the same total on every page, newest first", async () => {
    const { accessToken } = await signInAdmin();
    for (const name of ["First", "Second", "Third"]) {
      await createTestUser({ name, roles: ["MANAGER"] });
    }

    const pages = await listAllPages(accessToken, { role: "MANAGER", limit: "2" });

    assert.deepEqual(pages.map(({ total }) => total), [3, 3]);
    assert.deepEqual(
      pages.map(({ users }) => users.map(({ name }) => name)),
      [["Third", "Second"], ["First"]],
    );
  });

  it("returns users created at the same moment once each, with every filter", async () => {
    const { accessToken } = await signInAdmin();
    const createdAt = new Date("2026-12-27T10:00:00.123Z");
    const people = Array.from({ length: 5 }, (_, index) => ({
      id: `person-${index}`,
      name: `Person ${index}`,
      passwordHash: "unused",
      createdAt,
    }));
    await prisma.user.createMany({ data: people });
    await prisma.userRole.createMany({ data: people.map(({ id }) => ({ userId: id, role: "VIEWER" })) });

    for (const filter of [{ role: "VIEWER" }, { excludeRole: "ADMIN" }, {}] as Array<Record<string, string>>) {
      const pages = await listAllPages(accessToken, { search: "person", limit: "2", ...filter });

      assert.deepEqual(pages.map(({ total }) => total), [5, 5, 5]);
      assert.deepEqual(
        pages.flatMap(({ users }) => users.map(({ id }) => id)),
        ["person-4", "person-3", "person-2", "person-1", "person-0"],
      );
    }
  });

  it("shows one moment, even if a listed user is deleted while the list loads", async (context) => {
    const { accessToken } = await signInAdmin();
    const { id } = await createTestUser({ roles: ["MANAGER"] });
    await makeVendor(id, "Lighting");
    const { query } = pg.Client.prototype;
    let finishDeleting = (): void => undefined;
    const isDeleted = new Promise<void>((resolve) => {
      finishDeleting = resolve;
    });
    let hasListed = false;
    // Lets the statement that lists the users finish, deletes one from another connection, and only then
    // lets the statements that read roles and the total start.
    context.mock.method(pg.Client.prototype, "query", async function (this: pg.Client, ...args: unknown[]) {
      const { text = "" } = args[0] as { text?: string };
      const run = () => Reflect.apply(query, this, args) as unknown;

      if (!text.startsWith("SELECT ")) {
        return run();
      }

      if (hasListed || !text.startsWith('SELECT "public"."User"."id"')) {
        await isDeleted;
        return run();
      }

      hasListed = true;
      const deleteUser = async () => {
        await prisma.$executeRaw`DELETE FROM "User" WHERE id = ${id}`;
        finishDeleting();
      };
      const callback = args.at(-1);

      // A pool passes a callback. A transaction awaits the result.
      if (typeof callback === "function") {
        args[args.length - 1] = (...results: unknown[]) => void deleteUser().then(() => callback(...results));
        return run();
      }

      const result = await run();
      await deleteUser();
      return result;
    });

    const { users, total } = await listUsers(accessToken, { role: "MANAGER" });
    context.mock.restoreAll();

    assert.deepEqual(users.map((user) => [user.id, user.roles]), [[id, ["MANAGER", "VENDOR"]]]);
    assert.equal(total, 1);
    assert.equal(await prisma.user.count({ where: { id } }), 0);
  });

  it("rejects malformed and repeated query values", async () => {
    const { accessToken } = await signInAdmin();
    const invalidRole = "role must be ADMIN, MANAGER, VENDOR, VIEWER or NONE.";
    const invalidExcludeRole = "excludeRole must be ADMIN, MANAGER or VIEWER.";
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const createdAt = "2026-12-27T10:00:00.000Z";

    for (const [query, error] of [
      ["role=OWNER", invalidRole],
      ["role=admin", invalidRole],
      ["role=", invalidRole],
      ["role=ADMIN&role=ADMIN", invalidRole],
      ["excludeRole=VENDOR", invalidExcludeRole],
      ["excludeRole=NONE", invalidExcludeRole],
      ["excludeRole=ADMIN&excludeRole=ADMIN", invalidExcludeRole],
      ["role=ADMIN&excludeRole=MANAGER", "Use role or excludeRole, not both."],
      ["search=a&search=b", "search must be a string."],
      ["search=a%00b", "search must not contain control characters."],
      ["limit=0", "limit must be a positive integer."],
      ["limit=1&limit=2", "limit must be a string."],
      ["cursor=x&cursor=y", "cursor must be a string."],
      ["cursor=invalid", "cursor must be a valid cursor."],
      [`cursor=${encode(null)}`, "cursor must be a valid cursor."],
      [`cursor=${encode({ createdAt: "never", id: "a" })}`, "cursor must be a valid cursor."],
      [`cursor=${encode({ createdAt: "0000-01-01T00:00:00.000Z", id: "a" })}`, "cursor must be a valid cursor."],
      [`cursor=${encode({ createdAt, id: "a\0" })}`, "cursor must be a valid cursor."],
    ] as const) {
      const response = await send("get", `/users?${query}`, accessToken);

      assert.equal(response.status, 400, query);
      assert.deepEqual(response.body, { error }, query);
    }
  });
});

describe("DELETE /users/:id", () => {
  it("removes the account and everything that belongs to it, and frees the number", async () => {
    const { accessToken } = await signInAdmin();
    const user = await createTestUser({ roles: ["MANAGER", "VIEWER"], phoneNumber: newUser.phoneNumber });
    await makeVendor(user.id, "Lighting");
    const signIn = await api
      .post("/auth/login")
      .send({ phoneNumber: user.phoneNumber, password: user.password });
    assert.equal(signIn.status, 200);

    const response = await send("delete", `/users/${user.id}`, accessToken);

    assert.equal(response.status, 204);
    assert.equal(await prisma.user.count({ where: { id: user.id } }), 0);
    assert.equal(await prisma.session.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.userRole.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.vendorAssignment.count(), 0);
    assert.equal(await prisma.serviceCategory.count(), 1);
    assert.equal((await send("get", "/auth/me", signIn.body.accessToken)).status, 401);
    assert.equal((await api.post("/auth/refresh").send({ refreshToken: signIn.body.refreshToken })).status, 401);
    assert.equal((await send("post", "/users", accessToken).send(newUser)).status, 201);
  });

  it("refuses your own account and an unknown one", async () => {
    const { accessToken, id } = await signInAdmin();

    for (const [target, status, error] of [
      [id, 409, "You can't delete your own account."],
      ["unknown", 404, "User not found."],
      ["%00", 400, "userId must not contain control characters."],
    ] as const) {
      const response = await send("delete", `/users/${target}`, accessToken);

      assert.equal(response.status, status);
      assert.deepEqual(response.body, { error });
    }

    assert.equal(await prisma.user.count(), 1);
    assert.equal(await prisma.userAuditEvent.count(), 0);
  });

  it("deletes a user once when two requests arrive at once", async () => {
    const { accessToken } = await signInAdmin();
    const { id } = await createTestUser();

    const responses = await Promise.all([1, 2].map(() => send("delete", `/users/${id}`, accessToken)));

    assert.deepEqual(responses.map(({ status }) => status).sort(), [204, 404]);
    assert.equal(await prisma.userAuditEvent.count(), 1);
  });

  it("keeps one Admin when two delete each other at once", async () => {
    const first = await signInAdmin();
    const second = await signInAdmin();

    const statuses = (
      await Promise.all([
        send("delete", `/users/${second.id}`, first.accessToken),
        send("delete", `/users/${first.id}`, second.accessToken),
      ])
    ).map(({ status }) => status);

    assert.equal(statuses.filter((status) => status === 204).length, 1, String(statuses));
    assert.equal(statuses.filter((status) => status === 401 || status === 403).length, 1, String(statuses));
    assert.equal(await prisma.userRole.count({ where: { role: "ADMIN" } }), 1);
    assert.equal(await prisma.user.count(), 1);
    assert.equal(await prisma.userAuditEvent.count(), 1);
  });

  it("leaves bookings, call records and payments as they were", async () => {
    const { accessToken } = await signInAdmin();
    const user = await createTestUser({ phoneNumber: "9876543210", roles: ["MANAGER"] });
    const eventBooking = await prisma.eventBooking.create({
      data: {
        mode: "PHONE_IN",
        eventStatus: { create: { name: "Booked" } },
        eventType: { create: { name: "Wedding" } },
        bookingStart: new Date("2026-04-20T10:00:00.000Z"),
        bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
        customerName: "Priya Sharma",
        phoneNumber1: user.phoneNumber,
      },
    });
    await prisma.payment.create({
      data: {
        mode: "CASH",
        amount: "100.00",
        date: new Date("2026-04-12"),
        service: {
          create: {
            eventBooking: { connect: { id: eventBooking.id } },
            serviceProvider: { create: { name: "Lights", commissionRate: 10 } },
          },
        },
      },
    });
    await prisma.callRecord.create({
      data: {
        id: "existing-call",
        occurredAt: new Date("2026-04-12T10:00:00.000Z"),
        callerNumber: user.phoneNumber,
        receiverNumber: "9123456780",
      },
    });
    const readRecords = async () => ({
      eventBookings: await prisma.eventBooking.findMany(),
      services: await prisma.service.findMany(),
      payments: await prisma.payment.findMany(),
      callRecords: await prisma.callRecord.findMany(),
    });
    const before = await readRecords();

    assert.equal((await send("delete", `/users/${user.id}`, accessToken)).status, 204);
    assert.deepEqual(await readRecords(), before);
    assert.deepEqual(Object.values(before).map(({ length }) => length), [1, 1, 1, 1]);
  });
});

describe("creating and deleting users", () => {
  it("write one audit event each, naming the Admin as well as possible", async () => {
    const { accessToken, id: actorUserId } = await signInAdmin();

    for (const [actor, actorName] of [
      [{ name: "Asha", phoneNumber: "9000000001", emailAddress: "asha@example.com" }, "Asha"],
      [{ name: null, phoneNumber: "9000000001", emailAddress: "asha@example.com" }, "9000000001"],
      [{ name: null, phoneNumber: null, emailAddress: "asha@example.com" }, "asha@example.com"],
    ] as const) {
      await prisma.user.update({ where: { id: actorUserId }, data: actor });
      await prisma.userAuditEvent.deleteMany();
      const startedAt = Date.now();

      const created = await send("post", "/users", accessToken).send(newUser);
      assert.equal(created.status, 201);
      assert.equal((await send("delete", `/users/${created.body.user.id}`, accessToken)).status, 204);

      const events = await prisma.userAuditEvent.findMany({ orderBy: { createdAt: "asc" } });

      assert.deepEqual(events.map(({ action }) => action).sort(), ["USER_CREATED", "USER_DELETED"]);
      for (const { id: _id, action: _action, createdAt, ...event } of events) {
        assert.deepEqual(event, {
          actorUserId,
          actorName,
          targetUserId: created.body.user.id,
          targetName: newUser.name,
          targetPhoneNumber: newUser.phoneNumber,
          detail: null,
        });
        assert.ok(createdAt.getTime() >= startedAt - 1000 && createdAt.getTime() <= Date.now() + 1000);
      }
    }
  });

  it("change nothing when the audit event can't be written", async (context) => {
    const { accessToken } = await signInAdmin();
    const { id } = await createTestUser();
    const { query } = pg.Client.prototype;
    context.mock.method(console, "error", () => undefined);
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      const { text = "" } = args[0] as { text?: string };

      return text.startsWith('INSERT INTO "public"."UserAuditEvent"')
        ? Promise.reject(new Error("unreachable"))
        : (Reflect.apply(query, this, args) as unknown);
    });

    assert.equal((await send("post", "/users", accessToken).send(newUser)).status, 500);
    assert.equal((await send("delete", `/users/${id}`, accessToken)).status, 500);
    assert.equal(await prisma.user.count(), 2);
    assert.equal(await prisma.user.count({ where: { id } }), 1);
  });

  it("are refused when the Admin role is removed while the request waits", async () => {
    const { accessToken, id: adminId } = await signInAdmin();
    const { id } = await createTestUser();

    for (const startRequest of [
      async () => send("post", "/users", accessToken).send(newUser),
      async () => send("delete", `/users/${id}`, accessToken),
    ]) {
      await prisma.userRole.upsert({
        where: { userId_role: { userId: adminId, role: "ADMIN" } },
        create: { userId: adminId, role: "ADMIN" },
        update: {},
      });

      const response = await whileRequestWaitsForLock(startRequest, () => prisma.userRole.deleteMany());

      assert.equal(response.status, 403);
      assert.deepEqual(response.body, deniedBody);
    }

    assert.equal(await prisma.user.count(), 2);
    assert.equal(await prisma.userAuditEvent.count(), 0);
  });
});
