import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { isAllowed } from "../src/access/permissions.js";
import { HttpError } from "../src/auth/http-error.js";
import { databaseConfig } from "../src/config/database.js";
import { prisma } from "../src/lib/prisma.js";
import { bootstrapAdmin } from "../src/user/bootstrap-admin.js";
import { lockUserAdministration, withUserAdminLock } from "../src/user/user-admin-lock.js";
import { recordUserAudit } from "../src/user/user-audit.js";
import {
  api,
  createTestUser,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const newAdmin = { name: "First Admin", phoneNumber: "9876543210", password: "New-pass-456!" };
const existingEmail = "person@example.com";

const signIn = ({ phoneNumber, password }: { phoneNumber: string; password: string }) =>
  api.post("/auth/login").send({ phoneNumber, password });

const createUserWithEmail = async (options: Parameters<typeof createTestUser>[0] = {}) => {
  const user = await createTestUser(options);
  await prisma.user.update({ where: { id: user.id }, data: { emailAddress: existingEmail } });

  return user;
};

const readUserData = async () => ({
  users: await prisma.user.findMany({
    include: { roles: true, sessions: true, vendorAssignments: true },
    orderBy: { id: "asc" },
  }),
  auditEvents: await prisma.userAuditEvent.findMany(),
});

const assertRejectsWithoutChanges = async (
  input: Parameters<typeof bootstrapAdmin>[0],
  message: string,
): Promise<void> => {
  const before = await readUserData();

  await assert.rejects(bootstrapAdmin(input), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.message, message);
    return true;
  });
  assert.deepEqual(await readUserData(), before);
};

const assertSessionEnded = async ({ accessToken, refreshToken }: { accessToken: string; refreshToken: string }) => {
  assert.equal((await api.get("/auth/me").set("Authorization", `Bearer ${accessToken}`)).status, 401);
  assert.equal((await api.post("/auth/refresh").send({ refreshToken })).status, 401);
};

const readAuditEvents = async () => {
  const auditEvents = await prisma.userAuditEvent.findMany({ orderBy: { action: "asc" } });

  return auditEvents.map(({ id: _id, createdAt: _createdAt, ...auditEvent }) => auditEvent);
};

const auditEventFor = (
  action: string,
  target: { id: string; name: string; phoneNumber: string },
  detail: string | null = null,
) => ({
  action,
  actorUserId: null,
  actorName: "bootstrap command",
  targetUserId: target.id,
  targetName: target.name,
  targetPhoneNumber: target.phoneNumber,
  detail,
});

describe("bootstrapAdmin without an Admin", () => {
  it("creates one who can sign in", async () => {
    const { userId } = await bootstrapAdmin({ ...newAdmin, name: "  First Admin ", phoneNumber: "+91 98765 43210" });
    const response = await signIn(newAdmin);

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, userId);
    assert.equal(response.body.user.name, "First Admin");
    assert.deepEqual(response.body.user.roles, ["ADMIN"]);
    assert.equal(await prisma.user.count(), 1);

    const target = { id: userId, name: "First Admin", phoneNumber: "9876543210" };

    assert.deepEqual(await readAuditEvents(), [
      auditEventFor("USER_CREATED", target),
      auditEventFor("ROLE_ADDED", target, "ADMIN"),
    ]);
  });

  it("upgrades the account with existingEmail and ends its sessions", async () => {
    const { id, password } = await createUserWithEmail();
    await prisma.user.update({ where: { id }, data: { name: null, phoneNumber: null } });
    const oldSession = await api.post("/auth/login").send({ emailAddress: existingEmail, password });

    assert.equal(oldSession.status, 200);
    assert.deepEqual(await bootstrapAdmin({ ...newAdmin, existingEmail: "  PERSON@Example.com " }), { userId: id });
    await assertSessionEnded(oldSession.body);
    assert.equal((await api.post("/auth/login").send({ emailAddress: existingEmail, password })).status, 401);

    const response = await signIn(newAdmin);

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, id);
    assert.equal(response.body.user.name, "First Admin");
    assert.equal(response.body.user.emailAddress, existingEmail);
    assert.deepEqual(response.body.user.roles, ["ADMIN"]);
    assert.equal(await prisma.user.count(), 1);
    assert.deepEqual(await readAuditEvents(), [
      auditEventFor("ROLE_ADDED", { ...newAdmin, id }, "ADMIN"),
      auditEventFor("PASSWORD_CHANGED", { ...newAdmin, id }),
    ]);
  });

  it("keeps the other roles of the account and replaces its phone number", async () => {
    const { id } = await createUserWithEmail({ phoneNumber: "9123456789", roles: ["MANAGER", "VIEWER"] });
    await prisma.vendorAssignment.create({
      data: { user: { connect: { id } }, serviceCategory: { create: { name: "Lighting" } } },
    });

    await bootstrapAdmin({ ...newAdmin, existingEmail });

    const { body } = await signIn(newAdmin);

    assert.equal(body.user.id, id);
    assert.equal(body.user.phoneNumber, newAdmin.phoneNumber);
    assert.deepEqual(body.user.roles, ["ADMIN", "MANAGER", "VENDOR", "VIEWER"]);
  });

  it("upgrades an account that already has the phone number", async () => {
    const { id } = await createUserWithEmail({ phoneNumber: newAdmin.phoneNumber });

    assert.deepEqual(await bootstrapAdmin({ ...newAdmin, existingEmail }), { userId: id });
    assert.equal((await signIn(newAdmin)).status, 200);
  });

  it("rejects an email address nobody has", async () => {
    await createTestUser();
    await assertRejectsWithoutChanges(
      { ...newAdmin, existingEmail: "nobody@example.com" },
      "No user has that email address.",
    );
  });

  it("rejects a phone number that belongs to someone else", async () => {
    await createTestUser({ phoneNumber: newAdmin.phoneNumber });
    await assertRejectsWithoutChanges(newAdmin, "That mobile number belongs to another user.");

    await createUserWithEmail();
    await assertRejectsWithoutChanges({ ...newAdmin, existingEmail }, "That mobile number belongs to another user.");
  });

  it("rejects invalid input", async () => {
    await assertRejectsWithoutChanges({ ...newAdmin, name: "  " }, "name is required.");
    for (const name of ["First\u0000Admin", "First\nAdmin"]) {
      await assertRejectsWithoutChanges({ ...newAdmin, name }, "name must not contain control characters.");
    }
    await assertRejectsWithoutChanges(
      { ...newAdmin, phoneNumber: "12345" },
      "Enter a valid 10-digit Indian mobile number.",
    );
    await assertRejectsWithoutChanges(
      { ...newAdmin, password: "password" },
      "Password must be 8 to 128 characters and include a letter, a number and a special character.",
    );
    await assertRejectsWithoutChanges(
      { ...newAdmin, existingEmail: "person" },
      "existingEmail must be a valid email address.",
    );
  });

  it("lets only one of two simultaneous runs create an Admin", async () => {
    const results = await Promise.allSettled([
      bootstrapAdmin(newAdmin),
      bootstrapAdmin({ ...newAdmin, phoneNumber: "9123456789" }),
    ]);
    const failures = results.filter((result) => result.status === "rejected");

    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.reason.message, "An Admin already exists.");
    assert.equal(await prisma.user.count(), 1);
    assert.equal(await prisma.userRole.count({ where: { role: "ADMIN" } }), 1);
  });
});

describe("bootstrapAdmin with an Admin", () => {
  it("rejects another person", async () => {
    await createTestUser({ roles: ["ADMIN"] });
    await assertRejectsWithoutChanges(newAdmin, "An Admin already exists.");

    await createUserWithEmail({ phoneNumber: newAdmin.phoneNumber, roles: ["MANAGER"] });
    await assertRejectsWithoutChanges(newAdmin, "An Admin already exists.");
    await assertRejectsWithoutChanges({ ...newAdmin, existingEmail }, "An Admin already exists.");
  });

  it("rejects an email address and a phone number of two different people", async () => {
    await createTestUser({ phoneNumber: newAdmin.phoneNumber, roles: ["ADMIN"] });
    await createUserWithEmail();
    await assertRejectsWithoutChanges({ ...newAdmin, existingEmail }, "That mobile number belongs to another user.");
  });

  for (const [foundBy, input] of [
    ["phoneNumber", { phoneNumber: "+91 91234 56789" }],
    ["existingEmail", { existingEmail: " Person@EXAMPLE.com" }],
  ] as const) {
    it(`resets only the password and sessions of the Admin found by ${foundBy}`, async () => {
      const admin = await createUserWithEmail({ phoneNumber: "9123456789", roles: ["ADMIN", "MANAGER"] });
      const other = await createTestUser();
      const oldSession = await signIn(admin);
      const otherSession = await signIn(other);

      assert.equal(oldSession.status, 200);
      assert.deepEqual(await bootstrapAdmin({ ...newAdmin, ...input }), { userId: admin.id });
      await assertSessionEnded(oldSession.body);
      assert.equal((await signIn(admin)).status, 401);

      const response = await signIn({ ...admin, password: newAdmin.password });

      assert.equal(response.status, 200);
      assert.equal(response.body.user.id, admin.id);
      assert.equal(response.body.user.name, "Test User");
      assert.deepEqual(response.body.user.roles, ["ADMIN", "MANAGER"]);
      assert.equal(
        (await api.get("/auth/me").set("Authorization", `Bearer ${otherSession.body.accessToken}`)).status,
        200,
      );
      assert.deepEqual(await readAuditEvents(), [
        auditEventFor("PASSWORD_CHANGED", { id: admin.id, name: "Test User", phoneNumber: "9123456789" }),
      ]);
    });
  }
});

describe("bootstrapAdmin while the same person signs in or refreshes", () => {
  // Statements as Prisma and src/auth write them.
  const insertAuditEvent = 'INSERT INTO "public"."UserAuditEvent"';
  const insertSession = 'INSERT INTO "public"."Session"';
  const updateSession = 'UPDATE "public"."Session"';
  const updateUser = 'UPDATE "public"."User"';
  const deleteSessions = 'DELETE FROM "public"."Session"';
  const recheckPassword = 'SELECT 1 FROM "User" WHERE';

  // Pauses the command after it has changed the password and deleted the sessions, but before it commits.
  const whileCommandIsUncommitted = async (work: () => Promise<void>): Promise<void> => {
    let command: Promise<unknown> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "UserAuditEvent" IN SHARE MODE`;
      command = bootstrapAdmin(newAdmin);
      await waitForBlockedStatement(insertAuditEvent);
      await work();
    });
    await command;
  };

  it("refuses a sign-in that checked the old password before the command committed", async () => {
    const admin = await createTestUser({ phoneNumber: newAdmin.phoneNumber, roles: ["ADMIN"] });
    let response: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;

    await whileCommandIsUncommitted(async () => {
      response = signIn(admin).then((result) => result);
      await waitForBlockedStatement(recheckPassword);
    });

    const { status, body } = await response!;

    assert.equal(status, 401);
    assert.deepEqual(body, { error: "Invalid sign-in details." });
    assert.equal(await prisma.session.count(), 0);
    assert.equal((await signIn(newAdmin)).status, 200);
  });

  it("waits for a sign-in that is creating its session, then deletes that session", async () => {
    const admin = await createTestUser({ phoneNumber: newAdmin.phoneNumber, roles: ["ADMIN"] });
    let response: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;
    let command: Promise<unknown> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "Session" IN SHARE MODE`;
      response = signIn(admin).then((result) => result);
      await waitForBlockedStatement(insertSession);
      command = bootstrapAdmin(newAdmin);
      await waitForBlockedStatement(updateUser);
    });
    await command;

    const { status, body } = await response!;

    assert.equal(status, 200);
    await assertSessionEnded(body);
    assert.equal(await prisma.session.count(), 0);
  });

  it("leaves no session when a refresh read it before the command deleted it", async (context) => {
    const admin = await createTestUser({ phoneNumber: newAdmin.phoneNumber, roles: ["ADMIN"] });
    const { body: session } = await signIn(admin);
    let response: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;
    context.mock.method(console, "error", () => undefined);

    await whileCommandIsUncommitted(async () => {
      response = api.post("/auth/refresh").send({ refreshToken: session.refreshToken }).then((result) => result);
      await waitForBlockedStatement(updateSession);
    });

    const { status, body } = await response!;

    assert.notEqual(status, 200);
    assert.deepEqual(Object.keys(body), ["error"]);
    await assertSessionEnded(session);
    assert.equal(await prisma.session.count(), 0);
  });

  it("deletes a session that a refresh renewed just before", async () => {
    const admin = await createTestUser({ phoneNumber: newAdmin.phoneNumber, roles: ["ADMIN"] });
    const { body: session } = await signIn(admin);
    let response: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;
    let command: Promise<unknown> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`SELECT 1 FROM "Session" FOR UPDATE`;
      response = api.post("/auth/refresh").send({ refreshToken: session.refreshToken }).then((result) => result);
      await waitForBlockedStatement(updateSession);
      command = bootstrapAdmin(newAdmin);
      await waitForBlockedStatement(deleteSessions);
    });
    await command;

    const { status, body } = await response!;

    assert.equal(status, 200);
    await assertSessionEnded(body);
    assert.equal(await prisma.session.count(), 0);
  });
});

describe("withUserAdminLock", () => {
  const forbidden = { statusCode: 403, message: "You are not authorized to perform this action." };

  it("returns the result of the work for an Admin", async () => {
    const { id } = await createTestUser({ roles: ["ADMIN"] });

    assert.equal(await withUserAdminLock(id, (transactionClient) => transactionClient.user.count()), 1);
  });

  it("undoes the work when it fails", async () => {
    const { id } = await createTestUser({ roles: ["ADMIN"] });

    await assert.rejects(
      withUserAdminLock(id, async (transactionClient) => {
        await transactionClient.user.update({ where: { id }, data: { name: "Changed" } });
        throw new Error("stop");
      }),
      /^Error: stop$/,
    );
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id } })).name, "Test User");
  });

  it("throws 403 without running the work for anyone else", async () => {
    const { id } = await createTestUser({ roles: ["MANAGER"] });

    for (const actorUserId of [id, "unknown"]) {
      await assert.rejects(
        withUserAdminLock(actorUserId, async () => assert.fail("must not run")),
        forbidden,
      );
    }
  });

  it("lets in the same roles as the users.manage permission", async () => {
    const category = await prisma.serviceCategory.create({ data: { name: "Lighting" } });

    for (const role of ["ADMIN", "MANAGER", "VENDOR", "VIEWER"] as const) {
      const { id } = await createTestUser({ roles: role === "VENDOR" ? [] : [role] });

      if (role === "VENDOR") {
        await prisma.vendorAssignment.create({ data: { userId: id, serviceCategoryId: category.id } });
      }

      const result = withUserAdminLock(id, async () => "done");

      if (isAllowed([role], "users.manage")) {
        assert.equal(await result, "done", role);
      } else {
        await assert.rejects(result, forbidden, role);
      }
    }
  });

  it("throws 403 when the Admin role was removed while waiting for the lock", async () => {
    const { id } = await createTestUser({ roles: ["ADMIN"] });
    let waiting: Promise<void> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await lockUserAdministration(transactionClient);
      waiting = assert.rejects(
        withUserAdminLock(id, async () => assert.fail("must not run")),
        forbidden,
      );
      await waitForBlockedStatement("SELECT pg_advisory_xact_lock");
      await transactionClient.userRole.deleteMany({ where: { userId: id } });
    });

    await waiting;
  });
});

describe("recordUserAudit", () => {
  it("stores the actor, the target and the detail", async () => {
    const target = { id: "target-id", name: null, phoneNumber: null };
    await prisma.$transaction((transactionClient) =>
      recordUserAudit(transactionClient, {
        action: "ROLE_REMOVED",
        actor: { id: "actor-id", name: "Test Admin" },
        target,
        detail: "MANAGER",
      }),
    );

    assert.deepEqual(await readAuditEvents(), [
      {
        action: "ROLE_REMOVED",
        actorUserId: "actor-id",
        actorName: "Test Admin",
        targetUserId: "target-id",
        targetName: null,
        targetPhoneNumber: null,
        detail: "MANAGER",
      },
    ]);
  });
});

describe("the bootstrap-admin command", () => {
  const commandArguments = ["--import", "tsx", "src/commands/bootstrap-admin.ts"];

  // Runs as in production, with nothing but the settings src/config requires, against this test's own database.
  const commandOptions = (environment: Record<string, string | undefined> = {}) => ({
    cwd: new URL("..", import.meta.url),
    encoding: "utf8" as const,
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      DATABASE_URL: databaseConfig.connectionUrl,
      JWT_SECRET: "unused-jwt-secret",
      BOOTSTRAP_ADMIN_JSON: JSON.stringify(newAdmin),
      ...environment,
    },
  });

  const runCommand = (environment?: Record<string, string | undefined>) =>
    spawnSync(process.execPath, commandArguments, commandOptions(environment));

  // Runs without blocking this process, which holds a transaction open meanwhile.
  const startCommand = () =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(process.execPath, commandArguments, commandOptions(), (_error, stdout, stderr) =>
        resolve({ status: child.exitCode, stdout, stderr }),
      );
    });

  const assertFails = (
    environment: Record<string, string | undefined>,
    expectedMessage: RegExp,
    secrets: string[] = [],
  ): void => {
    const { status, stdout, stderr } = runCommand(environment);

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, expectedMessage);
    assert.equal(stderr.trim().split("\n").length, 1, stderr);
    for (const secret of [newAdmin.password, newAdmin.phoneNumber, newAdmin.name, "unused-jwt-secret", ...secrets]) {
      assert.equal(stderr.includes(secret), false, `the output contains ${secret}`);
    }
  };

  it("prints only the user id", async () => {
    const { status, stdout, stderr } = runCommand();
    const user = await prisma.user.findFirstOrThrow();

    assert.equal(stderr, "");
    assert.equal(stdout, `${user.id}\n`);
    assert.equal(status, 0);
    assert.equal((await signIn(newAdmin)).status, 200);
  });

  it("exits 1 without echoing missing or malformed JSON", async () => {
    const json = JSON.stringify(newAdmin);

    for (const value of [undefined, "", json.slice(0, -1), `${json}}`, `'${json}'`, `[${json}]`, "null", `"text"`]) {
      assertFails({ BOOTSTRAP_ADMIN_JSON: value }, /^BOOTSTRAP_ADMIN_JSON must be a JSON object with name, /);
    }

    assert.equal(await prisma.user.count(), 0);
  });

  it("exits 1 and explains input it can't accept", async () => {
    assertFails({ BOOTSTRAP_ADMIN_JSON: JSON.stringify({ ...newAdmin, phoneNumber: 98765 }) }, /valid 10-digit/, [
      "98765",
    ]);
    await createTestUser({ roles: ["ADMIN"] });
    assertFails({}, /^An Admin already exists\.$/m);
  });

  it("exits 1 and explains missing or invalid settings", () => {
    assertFails({ DATABASE_URL: undefined }, /DATABASE_URL must be set/);
    assertFails({ JWT_SECRET: undefined }, /JWT_SECRET must be set/);
    assertFails({ DATABASE_URL: "db-user:db-secret" }, /DATABASE_URL/, ["db-secret"]);
  });

  it("exits 1 for a key it doesn't know, without printing it", async () => {
    for (const key of ["existingemail", "Name", "__proto__"]) {
      const json = JSON.stringify(newAdmin).replace("{", `{"${key}":"${existingEmail}",`);

      assertFails(
        { BOOTSTRAP_ADMIN_JSON: json },
        /^BOOTSTRAP_ADMIN_JSON has a key other than name, phoneNumber, password and existingEmail\./,
        ["existingemail", "Name", "__proto__", existingEmail],
      );
    }

    assert.equal(await prisma.user.count(), 0);
  });

  it("exits 1 without printing a database error's own text", () => {
    const missingDatabase = new URL(databaseConfig.connectionUrl);
    missingDatabase.pathname = "/private_test_database";

    for (const url of [missingDatabase.href, "postgresql://db-user:db-secret@127.0.0.1:1/vedika_test"]) {
      assertFails(
        { DATABASE_URL: url },
        /unexpected error.*DATABASE_URL/,
        ["private_test_database", "db-user", "db-secret", "127.0.0.1"],
      );
    }
  });

  it("exits 1 and says to try again when the database accepts the connection but never answers", async (context) => {
    // Its connections are accepted by the system, but nothing ever reads them.
    const silentServer = createServer().listen(0, "127.0.0.1");
    await once(silentServer, "listening");
    context.after(() => silentServer.close());
    const { port } = silentServer.address() as AddressInfo;

    assertFails(
      { DATABASE_URL: `postgresql://db-user:db-secret@127.0.0.1:${port}/vedika_test` },
      /Try again\./,
      ["db-user", "db-secret", "127.0.0.1"],
    );
  });

  it("exits 1 and says to try again when someone else holds the lock too long", async () => {
    // The command gives up after 5 seconds, but only notices once the lock is released.
    const holder = prisma.$transaction(
      async (transactionClient) => {
        await lockUserAdministration(transactionClient);
        const command = startCommand();
        await waitForBlockedStatement("SELECT pg_advisory_xact_lock");
        await delay(5_500);
        return { command };
      },
      { timeout: 15_000 },
    );
    const { status, stdout, stderr } = await (await holder).command;

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /Try again\./);
    assert.equal(await prisma.user.count(), 0);
  });
});
