import assert from "node:assert/strict";
import { describe, it } from "node:test";

import pg from "pg";

import type { StaffRole } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { lockUserAdministration } from "../src/user/user-admin-lock.js";
import {
  api,
  authenticateAs,
  createTestUser,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const deniedBody = { error: "You are not authorized to perform this action." };
const missingUserBody = { error: "One of the selected users no longer exists." };
const missingAssignmentBody = { error: "Role assignment not found." };
const missingCategoryBody = { error: "Service category not found." };
const disabledCategoryBody = { error: "This service category is disabled. Choose another." };

type UserSummary = { id: string; name: string | null; phoneNumber: string | null; emailAddress: string | null };
type VendorAssignment = {
  id: string;
  user: UserSummary;
  serviceCategory: { id: string; name: string; enabled: boolean };
};
type RoleAssignments = {
  roles: [
    { role: "ADMIN"; userCount: number; users: UserSummary[] },
    { role: "MANAGER"; userCount: number; users: UserSummary[] },
    { role: "VENDOR"; userCount: number; assignments: VendorAssignment[] },
    { role: "VIEWER"; userCount: number; users: UserSummary[] },
  ];
};

type Method = "get" | "head" | "post" | "put" | "patch" | "delete";

const send = (method: Method, url: string, accessToken: string, body?: object) =>
  api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

const toRoleAssignments = (response: { status: number; text: string; body: unknown }): RoleAssignments => {
  assert.equal(response.status, 200, response.text);

  return response.body as RoleAssignments;
};

const listRoleAssignments = async (accessToken: string) =>
  toRoleAssignments(await send("get", "/role-assignments", accessToken));

const namesOf = ({ roles }: RoleAssignments, role: StaffRole) => {
  const group = roles.find((candidate) => candidate.role === role);
  assert.ok(group && "users" in group);
  assert.equal(group.userCount, group.users.length);

  return group.users.map(({ name }) => name);
};

const vendorRowsOf = ({ roles }: RoleAssignments) =>
  roles[2].assignments.map(({ user, serviceCategory }) => [user.name, serviceCategory.name, serviceCategory.enabled]);

// Signs in with an existing account, whose roles the tests change.
const signIn = async (roles: StaffRole[] = [], name = "Test User") => {
  const accessToken = await authenticateAs(...roles);
  const me = await send("get", "/auth/me", accessToken);
  const id = me.body.user.id as string;
  await prisma.user.update({ where: { id }, data: { name } });

  return { accessToken, id };
};

const createCategory = (name: string, enabled = true) => prisma.serviceCategory.create({ data: { name, enabled } });

// Everything a role change may touch.
const readState = async () => ({
  roles: await prisma.userRole.findMany({ orderBy: [{ userId: "asc" }, { role: "asc" }] }),
  assignments: await prisma.vendorAssignment.findMany({ orderBy: { id: "asc" } }),
  categories: await prisma.serviceCategory.findMany({ orderBy: { id: "asc" } }),
  events: await prisma.userAuditEvent.findMany({ orderBy: { id: "asc" } }),
});

const readEvents = async () =>
  (await prisma.userAuditEvent.findMany())
    .map(({ action, targetName, detail }) => `${action} ${targetName} ${detail}`)
    .sort();

// Holds the lock that every change needs while the action runs, then lets the request go on.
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

describe("access to the role assignments API", () => {
  // One valid and one invalid request for every route.
  const createRequests = async () => {
    const { id: userId } = await createTestUser({ name: "Staff", roles: ["MANAGER"] });
    const lighting = await createCategory("Lighting");
    const sound = await createCategory("Sound");
    const { id } = await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: lighting.id } });

    return [
      ["get", "/role-assignments", undefined],
      ["head", "/role-assignments", undefined],
      ["post", "/role-assignments/staff", { role: "ADMIN", userIds: [userId] }],
      ["post", "/role-assignments/staff", {}],
      ["delete", `/role-assignments/staff/MANAGER/${userId}`, undefined],
      ["delete", "/role-assignments/staff/unknown/unknown", undefined],
      ["post", "/role-assignments/vendors", { assignments: [{ userId, serviceCategoryId: sound.id }] }],
      ["post", "/role-assignments/vendors", {}],
      ["patch", `/role-assignments/vendors/${id}`, { serviceCategoryId: sound.id }],
      ["patch", "/role-assignments/vendors/unknown", {}],
      ["delete", `/role-assignments/vendors/${id}`, undefined],
      ["delete", "/role-assignments/vendors/unknown", undefined],
    ] as const;
  };

  it("needs a token", async () => {
    const requests = await createRequests();
    const before = await readState();

    for (const [method, url, body] of requests) {
      assert.equal((await api[method](url).send(body)).status, 401, `${method} ${url}`);
    }

    assert.deepEqual(await readState(), before);
  });

  for (const [caller, roles, isVendor] of [
    ["a Manager", ["MANAGER"], false],
    ["a Viewer", ["VIEWER"], false],
    ["a Vendor", [], true],
    ["a user without a role", [], false],
  ] as const) {
    it(`is denied to ${caller}`, async () => {
      const { accessToken, id } = await signIn([...roles]);
      const requests = await createRequests();

      if (isVendor) {
        const { id: serviceCategoryId } = await createCategory("Flowers");
        await prisma.vendorAssignment.create({ data: { userId: id, serviceCategoryId } });
      }

      const before = await readState();

      for (const [method, url, body] of requests) {
        const response = await send(method, url, accessToken, body);

        assert.equal(response.status, 403, `${method} ${url}`);

        if (method !== "head") {
          assert.deepEqual(response.body, deniedBody);
        }
      }

      assert.deepEqual(await readState(), before);
    });
  }
});

describe("GET /role-assignments", () => {
  it("lists every role in order, with only what the screen shows of each person", async () => {
    const { accessToken, id: adminId } = await signIn(["ADMIN"], "Asha");
    const { id, phoneNumber } = await createTestUser({ name: "Bala", roles: ["MANAGER"] });
    const category = await createCategory("Lighting", false);
    const assignment = await prisma.vendorAssignment.create({ data: { userId: id, serviceCategoryId: category.id } });
    await createTestUser({ name: "No role" });
    const admin = await prisma.user.findUniqueOrThrow({
      where: { id: adminId },
      select: { id: true, name: true, phoneNumber: true, emailAddress: true },
    });
    const bala = { id, name: "Bala", phoneNumber, emailAddress: null };

    assert.deepEqual(await listRoleAssignments(accessToken), {
      roles: [
        { role: "ADMIN", userCount: 1, users: [admin] },
        { role: "MANAGER", userCount: 1, users: [bala] },
        {
          role: "VENDOR",
          userCount: 1,
          assignments: [
            { id: assignment.id, user: bala, serviceCategory: { id: category.id, name: "Lighting", enabled: false } },
          ],
        },
        { role: "VIEWER", userCount: 0, users: [] },
      ],
    });
  });

  it("sorts people by name in any case, and people with the same name in one fixed order", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const categories = [await createCategory("sound"), await createCategory("Lighting")];
    const people = [
      ["person-3", "chitra"],
      ["person-2", "Bala"],
      ["person-1", "bala"],
      ["person-0", "Deepa"],
      ["person-4", "asha"],
    ] as const;
    await prisma.user.createMany({ data: people.map(([id, name]) => ({ id, name, passwordHash: "unused" })) });
    await prisma.userRole.createMany({ data: people.map(([userId]) => ({ userId, role: "VIEWER" })) });
    await prisma.vendorAssignment.createMany({
      data: categories.flatMap(({ id }) => people.map(([userId]) => ({ userId, serviceCategoryId: id }))),
    });

    const { roles } = await listRoleAssignments(accessToken);
    const sortedIds = ["person-4", "person-1", "person-2", "person-3", "person-0"];

    assert.deepEqual(roles[3].users.map(({ id }) => id), sortedIds);
    assert.equal(roles[2].userCount, 5);
    assert.deepEqual(
      roles[2].assignments.map(({ user, serviceCategory }) => [user.id, serviceCategory.name]),
      sortedIds.flatMap((id) => [
        [id, "Lighting"],
        [id, "sound"],
      ]),
    );
  });

  it("takes the same few queries for thousands of people as for one", async (context) => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const people = Array.from({ length: 3000 }, (_, index) => ({
      id: `person-${index}`,
      name: `Person ${index}`,
      passwordHash: "unused",
    }));
    const { query } = pg.Client.prototype;
    let queryCount = 0;
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      queryCount += 1;
      return Reflect.apply(query, this, args) as unknown;
    });
    const countQueries = async (expectedPeople: number) => {
      queryCount = 0;
      const { roles } = await listRoleAssignments(accessToken);
      assert.equal(roles[1].userCount, expectedPeople);
      assert.equal(roles[2].userCount, expectedPeople);

      return queryCount;
    };
    const addPeople = async (added: typeof people) => {
      await prisma.user.createMany({ data: added });
      await prisma.userRole.createMany({ data: added.map(({ id }) => ({ userId: id, role: "MANAGER" })) });
      await prisma.vendorAssignment.createMany({ data: added.map(({ id }) => ({ userId: id, serviceCategoryId })) });
    };

    await addPeople(people.slice(0, 1));
    const queriesForOne = await countQueries(1);
    await addPeople(people.slice(1));

    assert.equal(await countQueries(people.length), queriesForOne);
  });

  it("shows one moment, even if a listed user is deleted while the list loads", async (context) => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTestUser({ name: "Bala", roles: ["MANAGER"] });
    const { id: serviceCategoryId } = await createCategory("Lighting");
    await prisma.vendorAssignment.create({ data: { userId: id, serviceCategoryId } });
    const { query } = pg.Client.prototype;
    let hasDeleted = false;
    // Lets the first statement of the list finish, then deletes the user from another connection.
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      const { text = "" } = args[0] as { text?: string };
      const result = Reflect.apply(query, this, args) as Promise<unknown>;

      if (hasDeleted || !text.startsWith('SELECT "public"."UserRole"')) {
        return result;
      }

      hasDeleted = true;
      return result.then(async (rows) => {
        await prisma.$executeRaw`DELETE FROM "User" WHERE id = ${id}`;
        return rows;
      });
    });

    const listed = await listRoleAssignments(accessToken);
    context.mock.restoreAll();

    assert.equal(hasDeleted, true);
    assert.deepEqual(namesOf(listed, "MANAGER"), ["Bala"]);
    assert.deepEqual(vendorRowsOf(listed), [["Bala", "Lighting", true]]);
    assert.equal(await prisma.user.count({ where: { id } }), 0);
  });
});

describe("POST /role-assignments/staff", () => {
  it("gives a role to several people, whose existing tokens then work", async () => {
    const { accessToken, id: actorUserId } = await signIn(["ADMIN"], "Asha");
    const bala = await signIn([], "Bala");
    const chitra = await signIn([], "Chitra");
    const deepa = await signIn([], "Deepa");
    const readBookings = async (token: string) => (await send("get", "/event-bookings", token)).status;

    for (const person of [bala, chitra, deepa]) {
      assert.equal(await readBookings(person.accessToken), 403);
    }

    const managers = toRoleAssignments(
      await send("post", "/role-assignments/staff", accessToken, { role: "MANAGER", userIds: [chitra.id, bala.id] }),
    );
    const viewers = toRoleAssignments(
      await send("post", "/role-assignments/staff", accessToken, { role: "VIEWER", userIds: [deepa.id] }),
    );

    assert.deepEqual(namesOf(managers, "MANAGER"), ["Bala", "Chitra"]);
    assert.deepEqual(namesOf(viewers, "VIEWER"), ["Deepa"]);
    assert.deepEqual(viewers, await listRoleAssignments(accessToken));

    for (const person of [bala, chitra, deepa]) {
      assert.equal(await readBookings(person.accessToken), 200);
    }

    // An empty booking is invalid for someone who may create one.
    assert.equal((await send("post", "/event-bookings", bala.accessToken, {})).status, 400);
    assert.equal((await send("post", "/event-bookings", deepa.accessToken, {})).status, 403);

    assert.deepEqual(await readEvents(), [
      "ROLE_ADDED Bala MANAGER",
      "ROLE_ADDED Chitra MANAGER",
      "ROLE_ADDED Deepa VIEWER",
    ]);
    const event = await prisma.userAuditEvent.findFirstOrThrow({ where: { targetUserId: bala.id } });
    const { phoneNumber } = await prisma.user.findUniqueOrThrow({ where: { id: bala.id } });
    assert.deepEqual(
      [event.actorUserId, event.actorName, event.targetPhoneNumber],
      [actorUserId, "Asha", phoneNumber],
    );
  });

  it("makes someone an Admin, whose existing token can then manage roles", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const bala = await signIn([], "Bala");
    assert.equal((await send("get", "/role-assignments", bala.accessToken)).status, 403);

    const listed = toRoleAssignments(
      await send("post", "/role-assignments/staff", accessToken, { role: "ADMIN", userIds: [bala.id] }),
    );

    assert.deepEqual(namesOf(listed, "ADMIN"), ["Bala", "Test User"]);
    assert.deepEqual(await listRoleAssignments(bala.accessToken), listed);
    assert.deepEqual(await readEvents(), ["ROLE_ADDED Bala ADMIN"]);
  });

  it("changes nothing for people who already hold the role", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const bala = await createTestUser({ name: "Bala" });
    const chitra = await createTestUser({ name: "Chitra" });
    const assign = async (...userIds: string[]) =>
      toRoleAssignments(await send("post", "/role-assignments/staff", accessToken, { role: "MANAGER", userIds }));

    await assign(bala.id);
    const before = await readState();
    assert.deepEqual(namesOf(await assign(bala.id), "MANAGER"), ["Bala"]);
    assert.deepEqual(await readState(), before);

    assert.deepEqual(namesOf(await assign(bala.id, chitra.id), "MANAGER"), ["Bala", "Chitra"]);
    assert.deepEqual(await readEvents(), ["ROLE_ADDED Bala MANAGER", "ROLE_ADDED Chitra MANAGER"]);
  });

  it("treats a repeated id, and the same request twice at once, as one", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTestUser({ name: "Bala" });
    const body = { role: "VIEWER", userIds: [id, id, ` ${id} `] };

    const responses = await Promise.all([1, 2].map(() => send("post", "/role-assignments/staff", accessToken, body)));

    for (const response of responses) {
      assert.deepEqual(namesOf(toRoleAssignments(response), "VIEWER"), ["Bala"]);
    }
    assert.deepEqual(await readEvents(), ["ROLE_ADDED Bala VIEWER"]);
  });

  it("assigns nobody when one of several people was deleted", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTestUser();
    const deleted = await createTestUser();
    const before = await readState();
    const response = await whileRequestWaitsForLock(
      async () =>
        send("post", "/role-assignments/staff", accessToken, { role: "MANAGER", userIds: [id, deleted.id] }),
      () => prisma.user.delete({ where: { id: deleted.id } }),
    );

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, missingUserBody);
    assert.deepEqual(await readState(), before);
  });

  it("accepts 100 ids and rejects invalid input", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTestUser();
    const people = Array.from({ length: 101 }, (_, index) => ({ id: `person-${index}`, passwordHash: "unused" }));
    await prisma.user.createMany({ data: people });
    const ids = people.map((person) => person.id);
    const before = await readState();
    const invalidRole = "role must be ADMIN, MANAGER or VIEWER.";
    const invalidCount = "Select between 1 and 100 users.";

    for (const [body, error] of [
      [{ userIds: [id] }, invalidRole],
      [{ role: "OWNER", userIds: [id] }, invalidRole],
      [{ role: "VENDOR", userIds: [id] }, invalidRole],
      [{ role: ["ADMIN"], userIds: [id] }, invalidRole],
      [{ role: "ADMIN" }, "userIds must be an array."],
      [{ role: "ADMIN", userIds: id }, "userIds must be an array."],
      [{ role: "ADMIN", userIds: [] }, invalidCount],
      [{ role: "ADMIN", userIds: ids }, invalidCount],
      [{ role: "ADMIN", userIds: [id, 7] }, "userId must be a string."],
      [{ role: "ADMIN", userIds: [id, null] }, "userId must be a string."],
      [{ role: "ADMIN", userIds: [id, " "] }, "userId is required."],
      [{ role: "ADMIN", userIds: [id, "a\0b"] }, "userId must not contain control characters."],
      [[], "body must be an object."],
    ] as const) {
      const response = await send("post", "/role-assignments/staff", accessToken, body);

      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(response.body, { error });
    }

    assert.deepEqual(await readState(), before);

    const response = await send("post", "/role-assignments/staff", accessToken, {
      role: "VIEWER",
      userIds: ids.slice(0, 100),
    });

    assert.equal(toRoleAssignments(response).roles[3].userCount, 100);
    assert.equal(await prisma.userAuditEvent.count(), 100);
  });
});

describe("DELETE /role-assignments/staff/:role/:userId", () => {
  it("removes one role and keeps the account and its other roles", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const bala = await signIn(["MANAGER", "VIEWER"], "Bala");

    const response = await send("delete", `/role-assignments/staff/MANAGER/${bala.id}`, accessToken);

    assert.equal(response.status, 204);
    const me = await send("get", "/auth/me", bala.accessToken);
    assert.deepEqual(me.body.user.roles, ["VIEWER"]);
    assert.equal((await send("post", "/event-bookings", bala.accessToken, {})).status, 403);
    assert.deepEqual(await readEvents(), ["ROLE_REMOVED Bala MANAGER"]);
  });

  it("refuses a role the person doesn't hold and malformed values", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTestUser({ roles: ["VIEWER"] });
    const before = await readState();
    const invalidRole = { error: "role must be ADMIN, MANAGER or VIEWER." };

    for (const [path, status, body] of [
      [`MANAGER/${id}`, 404, missingAssignmentBody],
      [`ADMIN/${id}`, 404, missingAssignmentBody],
      ["MANAGER/unknown", 404, missingAssignmentBody],
      [`VENDOR/${id}`, 400, invalidRole],
      [`viewer/${id}`, 400, invalidRole],
      ["VIEWER/a%00b", 400, { error: "userId must not contain control characters." }],
    ] as const) {
      const response = await send("delete", `/role-assignments/staff/${path}`, accessToken);

      assert.equal(response.status, status, path);
      assert.deepEqual(response.body, body);
    }

    assert.deepEqual(await readState(), before);
  });

  it("lets an Admin remove their own role, but never the last one", async () => {
    const asha = await signIn(["ADMIN"], "Asha");
    const bala = await signIn(["ADMIN"], "Bala");
    const removeOwnRole = ({ accessToken, id }: { accessToken: string; id: string }) =>
      send("delete", `/role-assignments/staff/ADMIN/${id}`, accessToken);

    assert.equal((await removeOwnRole(asha)).status, 204);
    const denied = await send("get", "/role-assignments", asha.accessToken);
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body, deniedBody);

    const before = await readState();
    const refused = await removeOwnRole(bala);
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.body, { error: "At least one Admin is required." });
    assert.deepEqual(await readState(), before);
  });

  for (const [title, targetOf] of [
    ["each other", (index: number) => 1 - index],
    ["themselves", (index: number) => index],
  ] as const) {
    it(`keeps one Admin when two remove ${title} at once`, async () => {
      const admins = [await signIn(["ADMIN"]), await signIn(["ADMIN"])];

      const statuses = (
        await Promise.all(
          admins.map(({ accessToken }, index) =>
            send("delete", `/role-assignments/staff/ADMIN/${admins[targetOf(index)]!.id}`, accessToken),
          ),
        )
      ).map(({ status }) => status);

      assert.equal(statuses.filter((status) => status === 204).length, 1, String(statuses));
      assert.equal(statuses.filter((status) => status === 403 || status === 409).length, 1, String(statuses));
      assert.equal(await prisma.userRole.count({ where: { role: "ADMIN" } }), 1);
      assert.equal(await prisma.userAuditEvent.count(), 1);
    });
  }
});

describe("POST /role-assignments/vendors", () => {
  it("makes one person a Vendor in several categories, counted once", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const bala = await signIn([], "Bala");
    const chitra = await createTestUser({ name: "Chitra" });
    const lighting = await createCategory("Lighting");
    const sound = await createCategory("Sound");

    const listed = toRoleAssignments(
      await send("post", "/role-assignments/vendors", accessToken, {
        assignments: [
          { userId: chitra.id, serviceCategoryId: sound.id },
          { userId: bala.id, serviceCategoryId: sound.id },
          { userId: bala.id, serviceCategoryId: lighting.id },
        ],
      }),
    );

    assert.deepEqual(vendorRowsOf(listed), [
      ["Bala", "Lighting", true],
      ["Bala", "Sound", true],
      ["Chitra", "Sound", true],
    ]);
    assert.equal(listed.roles[2].userCount, 2);
    assert.deepEqual(listed, await listRoleAssignments(accessToken));
    assert.deepEqual((await send("get", "/auth/me", bala.accessToken)).body.user.roles, ["VENDOR"]);
    assert.deepEqual(await readEvents(), [
      "VENDOR_CATEGORY_ADDED Bala Lighting",
      "VENDOR_CATEGORY_ADDED Bala Sound",
      "VENDOR_CATEGORY_ADDED Chitra Sound",
    ]);
  });

  it("changes nothing for a pair that exists, even in a disabled category", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await createTestUser({ name: "Bala" });
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const assign = () =>
      send("post", "/role-assignments/vendors", accessToken, { assignments: [{ userId, serviceCategoryId }] });

    toRoleAssignments(await assign());
    const before = await readState();
    assert.deepEqual(vendorRowsOf(toRoleAssignments(await assign())), [["Bala", "Lighting", true]]);
    assert.deepEqual(await readState(), before);

    await prisma.serviceCategory.update({ where: { id: serviceCategoryId }, data: { enabled: false } });
    assert.deepEqual(vendorRowsOf(toRoleAssignments(await assign())), [["Bala", "Lighting", false]]);
    assert.deepEqual((await readState()).assignments, before.assignments);
    assert.deepEqual((await readState()).events, before.events);
  });

  it("treats a repeated pair, and the same request twice at once, as one", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await createTestUser({ name: "Bala" });
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const pair = { userId, serviceCategoryId };

    const responses = await Promise.all(
      [1, 2].map(() => send("post", "/role-assignments/vendors", accessToken, { assignments: [pair, pair] })),
    );

    for (const response of responses) {
      assert.deepEqual(vendorRowsOf(toRoleAssignments(response)), [["Bala", "Lighting", true]]);
    }
    assert.deepEqual(await readEvents(), ["VENDOR_CATEGORY_ADDED Bala Lighting"]);
  });

  it("assigns nobody when a user or category is missing, or a category is disabled", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await createTestUser();
    const { id: otherUserId } = await createTestUser();
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const disabled = await createCategory("Sound", false);
    const before = await readState();

    for (const [assignment, status, body] of [
      [{ userId: "deleted", serviceCategoryId }, 404, missingUserBody],
      [{ userId: otherUserId, serviceCategoryId: "unknown" }, 404, missingCategoryBody],
      [{ userId: otherUserId, serviceCategoryId: disabled.id }, 409, disabledCategoryBody],
    ] as const) {
      const response = await send("post", "/role-assignments/vendors", accessToken, {
        assignments: [{ userId, serviceCategoryId }, assignment],
      });

      assert.equal(response.status, status);
      assert.deepEqual(response.body, body);
    }

    assert.deepEqual(await readState(), before);
  });

  it("rejects invalid input", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await createTestUser();
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const pair = { userId, serviceCategoryId };
    const missingCategory = "Select a service category for every Vendor.";
    const before = await readState();

    for (const [body, error] of [
      [{}, "assignments must be an array."],
      [{ assignments: pair }, "assignments must be an array."],
      [{ assignments: [] }, "Select between 1 and 100 Vendor assignments."],
      [{ assignments: Array.from({ length: 101 }, () => pair) }, "Select between 1 and 100 Vendor assignments."],
      [{ assignments: [pair, null] }, "assignment must be an object."],
      [{ assignments: [pair, { userId }] }, missingCategory],
      [{ assignments: [pair, { userId, serviceCategoryId: null }] }, missingCategory],
      [{ assignments: [pair, { userId, serviceCategoryId: " " }] }, missingCategory],
      [{ assignments: [pair, { userId, serviceCategoryId: 7 }] }, "serviceCategoryId must be a string."],
      [
        { assignments: [pair, { userId, serviceCategoryId: "a\0b" }] },
        "serviceCategoryId must not contain control characters.",
      ],
      [{ assignments: [pair, { serviceCategoryId }] }, "userId must be a string."],
      [{ assignments: [pair, { userId: "a\0b", serviceCategoryId }] }, "userId must not contain control characters."],
    ] as const) {
      const response = await send("post", "/role-assignments/vendors", accessToken, body);

      assert.equal(response.status, 400, JSON.stringify(body).slice(0, 200));
      assert.deepEqual(response.body, { error });
    }

    assert.deepEqual(await readState(), before);
  });
});

describe("PATCH /role-assignments/vendors/:id", () => {
  const createVendor = async () => {
    const { id: userId } = await createTestUser({ name: "Bala" });
    const lighting = await createCategory("Lighting");
    const assignment = await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: lighting.id } });

    return { userId, lighting, assignment, url: `/role-assignments/vendors/${assignment.id}` };
  };

  it("changes the category, keeps the row's id and records both categories", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { assignment, url } = await createVendor();
    const sound = await createCategory("Sound");

    const listed = toRoleAssignments(await send("patch", url, accessToken, { serviceCategoryId: sound.id }));

    assert.deepEqual(vendorRowsOf(listed), [["Bala", "Sound", true]]);
    assert.deepEqual((await readState()).assignments, [{ ...assignment, serviceCategoryId: sound.id }]);
    assert.deepEqual(await readEvents(), ["VENDOR_CATEGORY_ADDED Bala Sound", "VENDOR_CATEGORY_REMOVED Bala Lighting"]);
  });

  it("accepts the row's own category, even a disabled one, and changes nothing", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { lighting, url } = await createVendor();

    for (const enabled of [true, false]) {
      await prisma.serviceCategory.update({ where: { id: lighting.id }, data: { enabled } });
      const before = await readState();

      const listed = toRoleAssignments(await send("patch", url, accessToken, { serviceCategoryId: lighting.id }));

      assert.deepEqual(vendorRowsOf(listed), [["Bala", "Lighting", enabled]]);
      assert.deepEqual(await readState(), before);
    }
  });

  it("refuses a category that is held in another row, disabled, unknown or missing", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { userId, lighting, url } = await createVendor();
    const sound = await createCategory("Sound");
    await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: sound.id } });
    const disabled = await createCategory("Flowers", false);
    const missingCategory = { error: "Select a service category for every Vendor." };
    const before = await readState();

    for (const [target, body, status, error] of [
      [url, { serviceCategoryId: sound.id }, 409, { error: "This user is already assigned to that service category." }],
      [url, { serviceCategoryId: disabled.id }, 409, disabledCategoryBody],
      [url, { serviceCategoryId: "unknown" }, 404, missingCategoryBody],
      [url, {}, 400, missingCategory],
      [url, { serviceCategoryId: "a\0b" }, 400, { error: "serviceCategoryId must not contain control characters." }],
      ["/role-assignments/vendors/unknown", { serviceCategoryId: lighting.id }, 404, missingAssignmentBody],
      [
        "/role-assignments/vendors/a%00b",
        { serviceCategoryId: lighting.id },
        400,
        { error: "vendorAssignmentId must not contain control characters." },
      ],
    ] as const) {
      const response = await send("patch", target, accessToken, body);

      assert.equal(response.status, status, JSON.stringify(body));
      assert.deepEqual(response.body, error);
    }

    assert.deepEqual(await readState(), before);
  });
});

describe("DELETE /role-assignments/vendors/:id", () => {
  it("removes one category at a time, and the Vendor role with the last", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const bala = await signIn([], "Bala");

    for (const name of ["Lighting", "Sound"]) {
      const { id: serviceCategoryId } = await createCategory(name);
      await prisma.vendorAssignment.create({ data: { userId: bala.id, serviceCategoryId } });
    }

    const [first, second] = (await listRoleAssignments(accessToken)).roles[2].assignments;
    const rolesOfBala = async () => (await send("get", "/auth/me", bala.accessToken)).body.user.roles;
    const remove = (id: string) => send("delete", `/role-assignments/vendors/${id}`, accessToken);

    assert.equal((await remove(first!.id)).status, 204);
    assert.deepEqual(await rolesOfBala(), ["VENDOR"]);
    assert.equal((await remove(second!.id)).status, 204);
    assert.deepEqual(await rolesOfBala(), []);
    assert.deepEqual(await readEvents(), [
      "VENDOR_CATEGORY_REMOVED Bala Lighting",
      "VENDOR_CATEGORY_REMOVED Bala Sound",
    ]);

    const repeated = await remove(second!.id);
    assert.equal(repeated.status, 404);
    assert.deepEqual(repeated.body, missingAssignmentBody);

    const malformed = await remove("a%00b");
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, { error: "vendorAssignmentId must not contain control characters." });
    assert.equal(await prisma.userAuditEvent.count(), 2);
  });
});

describe("every role change", () => {
  // One successful request for every route that changes something.
  const createChanges = async (accessToken: string) => {
    const { id: userId } = await createTestUser({ name: "Bala", roles: ["MANAGER"] });
    const lighting = await createCategory("Lighting");
    const sound = await createCategory("Sound");
    const { id } = await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: lighting.id } });
    const pair = { userId, serviceCategoryId: sound.id };

    return [
      async () => send("post", "/role-assignments/staff", accessToken, { role: "VIEWER", userIds: [userId] }),
      async () => send("delete", `/role-assignments/staff/MANAGER/${userId}`, accessToken),
      async () => send("post", "/role-assignments/vendors", accessToken, { assignments: [pair] }),
      async () => send("patch", `/role-assignments/vendors/${id}`, accessToken, { serviceCategoryId: sound.id }),
      async () => send("delete", `/role-assignments/vendors/${id}`, accessToken),
    ];
  };

  it("records the Admin who removed a role, or changed or removed a category", async () => {
    const { accessToken, id: actorUserId } = await signIn(["ADMIN"], "Asha");
    const { id: userId } = await createTestUser({ name: "Bala", roles: ["MANAGER"] });
    const lighting = await createCategory("Lighting");
    const sound = await createCategory("Sound");
    const { id } = await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: lighting.id } });

    for (const [method, url, body, actions] of [
      ["delete", `/role-assignments/staff/MANAGER/${userId}`, undefined, ["ROLE_REMOVED"]],
      [
        "patch",
        `/role-assignments/vendors/${id}`,
        { serviceCategoryId: sound.id },
        ["VENDOR_CATEGORY_ADDED", "VENDOR_CATEGORY_REMOVED"],
      ],
      ["delete", `/role-assignments/vendors/${id}`, undefined, ["VENDOR_CATEGORY_REMOVED"]],
    ] as const) {
      await prisma.userAuditEvent.deleteMany();
      assert.ok((await send(method, url, accessToken, body)).ok, url);

      const events = await prisma.userAuditEvent.findMany({
        select: { action: true, actorUserId: true, actorName: true, targetUserId: true },
      });
      assert.deepEqual(
        events.sort((first, second) => first.action.localeCompare(second.action)),
        actions.map((action) => ({ action, actorUserId, actorName: "Asha", targetUserId: userId })),
        url,
      );
    }
  });

  it("is undone when its audit event can't be written", async (context) => {
    const changes = await createChanges(await authenticateAs("ADMIN"));
    const before = await readState();
    const { query } = pg.Client.prototype;
    context.mock.method(console, "error", () => undefined);
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      const { text = "" } = args[0] as { text?: string };

      return text.startsWith('INSERT INTO "public"."UserAuditEvent"')
        ? Promise.reject(new Error("unreachable"))
        : (Reflect.apply(query, this, args) as unknown);
    });

    for (const change of changes) {
      assert.equal((await change()).status, 500);
    }

    assert.deepEqual(await readState(), before);
  });

  it("writes all its audit events in one statement, one for each new role or category", async (context) => {
    const { accessToken, id: actorUserId } = await signIn(["ADMIN"], "Asha");
    const { id: serviceCategoryId } = await createCategory("Lighting");
    const people = Array.from({ length: 100 }, (_, index) => ({
      id: `person-${index}`,
      name: `Person ${index}`,
      phoneNumber: String(9_100_000_000 + index),
      passwordHash: "unused",
    }));
    const userIds = people.map(({ id }) => id);
    await prisma.user.createMany({ data: people });
    // These two already have what everyone is about to get.
    await prisma.userRole.create({ data: { userId: userIds[0]!, role: "VIEWER" } });
    await prisma.vendorAssignment.create({ data: { userId: userIds[1]!, serviceCategoryId } });
    const { query } = pg.Client.prototype;
    let insertCount = 0;
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      const { text = "" } = args[0] as { text?: string };
      insertCount += text.startsWith('INSERT INTO "public"."UserAuditEvent"') ? 1 : 0;

      return Reflect.apply(query, this, args) as unknown;
    });

    for (const [url, body, unchangedUserId, action, detail] of [
      ["/role-assignments/staff", { role: "VIEWER", userIds }, userIds[0], "ROLE_ADDED", "VIEWER"],
      [
        "/role-assignments/vendors",
        { assignments: userIds.map((userId) => ({ userId, serviceCategoryId })) },
        userIds[1],
        "VENDOR_CATEGORY_ADDED",
        "Lighting",
      ],
    ] as const) {
      insertCount = 0;
      toRoleAssignments(await send("post", url, accessToken, body));

      assert.equal(insertCount, 1, url);
      const events = await prisma.userAuditEvent.findMany({
        where: { action },
        omit: { id: true, createdAt: true },
        orderBy: { targetPhoneNumber: "asc" },
      });
      assert.deepEqual(
        events,
        people
          .filter(({ id }) => id !== unchangedUserId)
          .map(({ id, name, phoneNumber }) => ({
            action,
            actorUserId,
            actorName: "Asha",
            targetUserId: id,
            targetName: name,
            targetPhoneNumber: phoneNumber,
            detail,
          })),
      );
    }

    assert.equal(await prisma.userAuditEvent.count(), 198);
  });

  it("is refused when the Admin role is removed while the request waits", async () => {
    const { accessToken, id: adminId } = await signIn(["ADMIN"]);
    const changes = await createChanges(accessToken);
    const adminRole = { userId: adminId, role: "ADMIN" } as const;
    const before = await readState();

    for (const change of changes) {
      const response = await whileRequestWaitsForLock(change, () => prisma.userRole.deleteMany({ where: adminRole }));

      assert.equal(response.status, 403);
      assert.deepEqual(response.body, deniedBody);
      await prisma.userRole.create({
        data: { ...adminRole, createdAt: before.roles.find(({ userId }) => userId === adminId)!.createdAt },
      });
    }

    assert.deepEqual(await readState(), before);
  });
});

describe("disabling a service category", () => {
  it("waits for a role change that is running", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createCategory("Lighting");
    const response = await whileRequestWaitsForLock(
      async () => send("put", `/service-categories/${id}`, accessToken, { name: "Lighting", enabled: false }),
      async () => {
        assert.equal((await prisma.serviceCategory.findUniqueOrThrow({ where: { id } })).enabled, true);
      },
    );

    assert.equal(response.status, 200);
    assert.equal(response.body.serviceCategory.enabled, false);
  });

  it("stops assignments that were waiting for it", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: userId } = await createTestUser();
    const lighting = await createCategory("Lighting");
    const sound = await createCategory("Sound");
    const { id } = await prisma.vendorAssignment.create({ data: { userId, serviceCategoryId: lighting.id } });

    for (const startRequest of [
      async () =>
        send("post", "/role-assignments/vendors", accessToken, {
          assignments: [{ userId, serviceCategoryId: sound.id }],
        }),
      async () => send("patch", `/role-assignments/vendors/${id}`, accessToken, { serviceCategoryId: sound.id }),
    ]) {
      await prisma.serviceCategory.update({ where: { id: sound.id }, data: { enabled: true } });

      const response = await whileRequestWaitsForLock(startRequest, () =>
        prisma.serviceCategory.update({ where: { id: sound.id }, data: { enabled: false } }),
      );

      assert.equal(response.status, 409);
      assert.deepEqual(response.body, disabledCategoryBody);
    }

    assert.equal((await readState()).assignments.length, 1);
    assert.equal(await prisma.userAuditEvent.count(), 0);
  });
});
