import assert from "node:assert/strict";
import crypto, {randomUUID, scryptSync, type ScryptOptions} from "node:crypto";
import {syncBuiltinESMExports} from "node:module";
import {afterEach, beforeEach, describe, it, type TestContext} from "node:test";

import pg from "pg";

import {appConfig} from "../src/config/app.js";
import {hashPassword} from "../src/auth/password.js";
import {signAccessToken} from "../src/auth/tokens.js";
import {app} from "../src/app.js";
import {prisma} from "../src/lib/prisma.js";
import {
    api,
    authenticateAs,
    createTestUser,
    defaultPassword,
    setupIntegrationTestLifecycle,
    waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const accessTokenTtlMs = appConfig.accessTokenTtlMinutes * 60 * 1000;
const accessTokenClockSkewMs = 1000;

const tooManyAttempts = { error: "Too many authentication attempts. Please try again later." };
const invalidDetails = { error: "Invalid sign-in details." };
const incorrectCurrentPassword = { error: "Current password is incorrect." };
const newPassword = "New-pass-456!";

const signIn = ({ phoneNumber, password }: { phoneNumber: string; password: string }) =>
  api.post("/auth/login").send({ phoneNumber, password });

const changePassword = (accessToken: string, currentPassword: unknown, newPassword: unknown) =>
  api
    .post("/auth/change-password")
    .set("Authorization", `Bearer ${accessToken}`)
    .send({ currentPassword, newPassword });

const replaceScrypt = (context: TestContext, replacement: (...args: Parameters<typeof crypto.scrypt>) => void) => {
  const spy = context.mock.method(crypto, "scrypt", replacement);
  syncBuiltinESMExports();
  context.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
};

// Lists the scrypt parameters of every password check.
const spyOnPasswordChecks = (context: TestContext): ScryptOptions[] => {
  const checks: ScryptOptions[] = [];
  const { scrypt } = crypto;
  replaceScrypt(context, (...args) => {
    checks.push(args[3]);
    scrypt(...args);
  });

  return checks;
};

const startsWith = (args: unknown[], statementStart: string): boolean =>
  (args[0] as { text?: string }).text?.startsWith(statementStart) ?? false;

// Prisma loads a session and its user in separate queries. Runs the action once, between the two.
const afterSessionLoads = (context: TestContext, action: () => Promise<unknown>): void => {
  const { query } = pg.Pool.prototype;
  let isPending = true;
  context.mock.method(pg.Pool.prototype, "query", async function (this: pg.Pool, ...args: unknown[]) {
    const result: unknown = await Reflect.apply(query, this, args);

    if (isPending && startsWith(args, 'SELECT "public"."Session"')) {
      isPending = false;
      await action();
    }

    return result;
  });
};

// Runs the action once, just before the first statement that reads this table.
const beforeTableIsRead = (context: TestContext, table: string, action: () => Promise<unknown>) => {
  const { query } = pg.Pool.prototype;
  let isPending = true;

  return context.mock.method(pg.Pool.prototype, "query", async function (this: pg.Pool, ...args: unknown[]) {
    const { text = "" } = args[0] as { text?: string };

    if (isPending && text.includes(`"${table}"`)) {
      isPending = false;
      await action();
    }

    return Reflect.apply(query, this, args) as unknown;
  });
};

// Runs the action before each statement in which Prisma updates a session.
const beforeSessionUpdates = (context: TestContext, action: () => Promise<unknown>) => {
  const { query } = pg.Client.prototype;

  return context.mock.method(pg.Client.prototype, "query", async function (this: pg.Client, ...args: unknown[]) {
    if (startsWith(args, 'UPDATE "public"."Session"')) {
      await action();
    }

    return Reflect.apply(query, this, args) as unknown;
  });
};

// Runs the action before each query that loads a user's password hash outside a transaction.
const beforeCredentialsLoad = (context: TestContext, action: () => Promise<unknown>) => {
  const { query } = pg.Pool.prototype;

  return context.mock.method(pg.Pool.prototype, "query", async function (this: pg.Pool, ...args: unknown[]) {
    if (startsWith(args, 'SELECT "public"."User"')) {
      await action();
    }

    return Reflect.apply(query, this, args) as unknown;
  });
};

// Makes every transaction fail to start. Prisma calls connect without a callback for transactions only.
const failTransactions = (context: TestContext) => {
  const { connect } = pg.Pool.prototype;

  return context.mock.method(pg.Pool.prototype, "connect", function (this: pg.Pool, ...args: unknown[]) {
    return args.length === 0 ? Promise.reject(new Error("unreachable")) : Reflect.apply(connect, this, args);
  });
};

describe("auth routes", () => {
  it("logs in with valid credentials", async () => {
    const user = await prisma.user.create({
      data: {
        emailAddress: "person@example.com",
        passwordHash: await hashPassword(defaultPassword),
      },
    });

    const startedAt = Date.now();
    const response = await api.post("/auth/login").send({
      emailAddress: " PERSON@Example.com ",
      password: defaultPassword,
      deviceName: "iPhone 16",
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, user.id);
    assert.equal(typeof response.body.accessToken, "string");
    assert.equal(typeof response.body.accessTokenExpiresAtMs, "number");
    assert.equal(typeof response.body.refreshToken, "string");
    assert.equal(typeof response.body.refreshTokenExpiresAtMs, "number");
    assert.ok(response.body.accessTokenExpiresAtMs > startedAt);
    assert.ok(response.body.refreshTokenExpiresAtMs > startedAt);
    assert.equal(response.body.accessTokenExpiresAtMs % 1000, 0);
    assert.ok(response.body.accessTokenExpiresAtMs - startedAt <= accessTokenTtlMs + accessTokenClockSkewMs);

    const session = await prisma.session.findFirst({
      where: {
        userId: user.id,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    assert.ok(session);
    assert.notEqual(session.refreshTokenHash, response.body.refreshToken);
    assert.equal(session.deviceName, "iPhone 16");
    assert.equal(session.expiresAt.getTime(), response.body.refreshTokenExpiresAtMs);
  });

  it("rejects invalid login credentials", async () => {
    await prisma.user.create({
      data: {
        emailAddress: "person@example.com",
        passwordHash: await hashPassword(defaultPassword),
      },
    });

    const response = await api.post("/auth/login").send({
      emailAddress: "person@example.com",
      password: "wrong-pass-1",
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid sign-in details.");
  });

  it("returns the current user for a valid access token", async () => {
    const user = await createTestUser();
    await prisma.user.update({ where: { id: user.id }, data: { emailAddress: "person@example.com" } });
    const signedIn = await signIn(user);

    const response = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${signedIn.body.accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.user.emailAddress, "person@example.com");
    assert.equal("sessionId" in response.body.user, false);
  });

  it("rejects requests without a bearer token", async () => {
    const response = await api.get("/auth/me");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects invalid access tokens", async () => {
    const response = await api.get("/auth/me").set("Authorization", "Bearer not-a-real-token");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or expired access token.");
  });

  it("rejects access tokens that are expired or signed another way", async () => {
    const user = await createTestUser();
    const claims = { userId: user.id, sessionId: randomUUID() };
    const issuedAtMs = Date.now() - 60_000;
    const expired = await signAccessToken({ ...claims, issuedAtMs, expiresAtMs: issuedAtMs + 1000 });
    const valid = await signAccessToken({ ...claims, issuedAtMs, expiresAtMs: Date.now() + 60_000 });
    const [, payload, signature] = valid.split(".");
    const withHeader = (header: object) =>
      [Buffer.from(JSON.stringify(header)).toString("base64url"), payload, signature].join(".");

    for (const accessToken of [
      expired,
      valid.slice(0, -4),
      withHeader({ alg: "RS256" }),
      withHeader({ alg: "HS512" }),
      withHeader({ alg: "none" }),
      withHeader({ alg: "HS256", crit: ["b64"], b64: false }),
      withHeader({}),
      "a.b.c",
      valid.replace(`.${payload}.`, `.${payload}é.`),
      `é${valid}`,
      `${valid}é`,
      `${valid}.${signature}`,
      // Its session doesn't exist.
      valid,
    ]) {
      const response = await api.get("/auth/me").set("Authorization", `Bearer ${accessToken}`);

      assert.equal(response.status, 401, accessToken);
      assert.equal(response.body.error, "Invalid or expired access token.");
    }
  });

  it("reports a database failure as a server error, not an expired session", async (context) => {
    const accessToken = await authenticateAs();
    const logError = context.mock.method(console, "error", () => undefined);
    context.mock.method(pg.Pool.prototype, "query", () => Promise.reject(new Error("vedika-db is unreachable")));

    const response = await api.get("/auth/me").set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: "Internal server error." });
    assert.equal(logError.mock.callCount(), 1);

    const logged = JSON.stringify(logError.mock.calls[0]?.arguments);

    assert.equal(logged.includes(accessToken), false);
    assert.equal(logged.includes("vedika-db"), false);
  });

  it("reports a database failure while refreshing or signing out as a server error", async (context) => {
    const { body } = await signIn(await createTestUser());
    context.mock.method(console, "error", () => undefined);
    // Prisma uses "query" for single statements and "connect" for transactions.
    const outages = (["query", "connect"] as const).map((method) =>
      context.mock.method(pg.Pool.prototype, method, () => Promise.reject(new Error("unreachable"))),
    );

    for (const path of ["/auth/refresh", "/auth/logout"]) {
      const response = await api.post(path).send({ refreshToken: body.refreshToken });

      assert.equal(response.status, 500, path);
      assert.deepEqual(response.body, { error: "Internal server error." });
    }

    outages.forEach(({ mock }) => mock.restore());
    assert.equal((await api.post("/auth/refresh").send({ refreshToken: body.refreshToken })).status, 200);
  });

  it("rotates refresh tokens and rejects reuse of the old token", async () => {
    const signedIn = await signIn(await createTestUser({ roles: ["MANAGER"] }));
    const refreshStartedAt = Date.now();

    const refreshResponse = await api.post("/auth/refresh").send({
      refreshToken: signedIn.body.refreshToken,
      deviceName: "Updated Device",
    });

    assert.equal(refreshResponse.status, 200);
    assert.deepEqual(refreshResponse.body.user.roles, ["MANAGER"]);
    assert.equal(refreshResponse.text.includes("passwordHash"), false);
    assert.notEqual(refreshResponse.body.refreshToken, signedIn.body.refreshToken);
    assert.equal(typeof refreshResponse.body.accessToken, "string");
    assert.equal(typeof refreshResponse.body.accessTokenExpiresAtMs, "number");
    assert.equal(typeof refreshResponse.body.refreshTokenExpiresAtMs, "number");
    assert.ok(refreshResponse.body.accessTokenExpiresAtMs > refreshStartedAt);
    assert.ok(refreshResponse.body.refreshTokenExpiresAtMs > refreshStartedAt);
    assert.equal(refreshResponse.body.accessTokenExpiresAtMs % 1000, 0);
    assert.ok(
      refreshResponse.body.accessTokenExpiresAtMs - refreshStartedAt <= accessTokenTtlMs + accessTokenClockSkewMs,
    );
    assert.ok(refreshResponse.body.refreshTokenExpiresAtMs >= signedIn.body.refreshTokenExpiresAtMs);

    const session = await prisma.session.findFirstOrThrow({
      where: {
        userId: signedIn.body.user.id,
      },
    });

    assert.equal(session.deviceName, "Updated Device");
    assert.equal(session.expiresAt.getTime(), refreshResponse.body.refreshTokenExpiresAtMs);

    const reusedRefreshResponse = await api.post("/auth/refresh").send({
      refreshToken: signedIn.body.refreshToken,
    });

    assert.equal(reusedRefreshResponse.status, 401);
    assert.equal(reusedRefreshResponse.body.error, "Invalid refresh token.");
  });

  it("lets only one of two simultaneous refreshes with one token succeed", async (context) => {
    const { body } = await signIn(await createTestUser({ roles: ["MANAGER"] }));
    let waitingUpdates = 0;
    let releaseUpdates = (): void => undefined;
    const bothArrived = new Promise<void>((resolve) => {
      releaseUpdates = resolve;
    });
    // Holds the first update until the second arrives, so both requests have loaded the same session.
    const updates = beforeSessionUpdates(context, () => {
      waitingUpdates += 1;
      if (waitingUpdates === 2) {
        releaseUpdates();
      }

      return bothArrived;
    });

    const responses = await Promise.all(
      [1, 2].map(() => api.post("/auth/refresh").send({ refreshToken: body.refreshToken })),
    );
    updates.mock.restore();

    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401]);
    assert.equal(waitingUpdates, 2);

    const winner = responses.find(({ status }) => status === 200)!;
    const loser = responses.find(({ status }) => status === 401)!;

    assert.deepEqual(loser.body, { error: "Invalid refresh token." });

    const me = await api.get("/auth/me").set("Authorization", `Bearer ${winner.body.accessToken}`);

    assert.equal(me.status, 200);
    assert.equal((await api.post("/auth/refresh").send({ refreshToken: winner.body.refreshToken })).status, 200);
  });

  it("answers 401 when the session is signed out during a refresh", async (context) => {
    const { body } = await signIn(await createTestUser());
    beforeSessionUpdates(context, () => prisma.$executeRaw`UPDATE "Session" SET "revokedAt" = now()`);

    const response = await api.post("/auth/refresh").send({ refreshToken: body.refreshToken });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: "Invalid refresh token." });
  });

  it("answers 401 when the user is deleted during a refresh", async (context) => {
    for (const interrupt of [afterSessionLoads, beforeSessionUpdates]) {
      const user = await createTestUser();
      const { body } = await signIn(user);
      interrupt(context, () => prisma.user.delete({ where: { id: user.id } }));

      const response = await api.post("/auth/refresh").send({ refreshToken: body.refreshToken });
      context.mock.restoreAll();

      assert.equal(response.status, 401, interrupt.name);
      assert.deepEqual(response.body, { error: "Invalid refresh token." });
      assert.equal(await prisma.user.count(), 0);
    }
  });

  it("answers 401 on protected routes when the user is deleted before any part of their record loads", async (context) => {
    for (const table of ["Session", "User", "UserRole", "VendorAssignment"]) {
      for (const path of ["/auth/me", "/event-bookings"]) {
        const accessToken = await authenticateAs("ADMIN");
        beforeTableIsRead(context, table, () => prisma.user.deleteMany());

        const response = await api.get(path).set("Authorization", `Bearer ${accessToken}`);
        context.mock.restoreAll();

        assert.equal(response.status, 401, `${path}, before ${table}`);
        assert.deepEqual(response.body, { error: "Invalid or expired access token." });
        assert.equal(await prisma.user.count(), 0);
      }
    }
  });

  it("reports a database failure while storing a refreshed session as a server error", async (context) => {
    const { body } = await signIn(await createTestUser());
    context.mock.method(console, "error", () => undefined);
    const outage = beforeSessionUpdates(context, () => Promise.reject(new Error("unreachable")));

    const response = await api.post("/auth/refresh").send({ refreshToken: body.refreshToken });

    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: "Internal server error." });
    outage.mock.restore();
    assert.equal((await api.post("/auth/refresh").send({ refreshToken: body.refreshToken })).status, 200);
  });

  it("rejects invalid refresh tokens", async () => {
    const response = await api.post("/auth/refresh").send({
      refreshToken: "not-a-real-refresh-token",
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid refresh token.");
  });

  it("revokes the current session on logout", async () => {
    const signedIn = await signIn(await createTestUser({ roles: ["MANAGER"] }));

    const logoutResponse = await api.post("/auth/logout").send({
      refreshToken: signedIn.body.refreshToken,
    });

    assert.equal(logoutResponse.status, 204);

    const refreshResponse = await api.post("/auth/refresh").send({
      refreshToken: signedIn.body.refreshToken,
    });

    assert.equal(refreshResponse.status, 401);
    assert.equal(refreshResponse.body.error, "Invalid refresh token.");

    const meResponse = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${signedIn.body.accessToken}`);

    assert.equal(meResponse.status, 401);
    assert.equal(meResponse.body.error, "Invalid or expired access token.");
  });
});

describe("POST /auth/login", () => {
  it("signs in by phone, however the number is written", async () => {
    const user = await createTestUser({ phoneNumber: "9876543210", roles: ["MANAGER"] });
    const response = await signIn({ ...user, phoneNumber: "+91 98765 43210" });

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, user.id);
    assert.equal(response.body.user.phoneNumber, "9876543210");
    assert.deepEqual(response.body.user.roles, ["MANAGER"]);
    assert.equal(response.text.includes("passwordHash"), false);
  });

  it("answers a wrong password and an unknown account alike", async () => {
    const { phoneNumber } = await createTestUser();

    for (const identifier of [{ phoneNumber }, { phoneNumber: "9999999999" }, { emailAddress: "nobody@example.com" }]) {
      const response = await api.post("/auth/login").send({ ...identifier, password: "wrong-pass-1" });

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, invalidDetails);
    }
  });

  it("needs exactly one of phoneNumber and emailAddress", async () => {
    const { phoneNumber, password } = await createTestUser();

    for (const identifiers of [
      { phoneNumber, emailAddress: "person@example.com" },
      { phoneNumber: null, emailAddress: null },
      {},
    ]) {
      const response = await api.post("/auth/login").send({ ...identifiers, password });

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: "Provide either phoneNumber or emailAddress." });
    }

    assert.equal((await api.post("/auth/login").send({ phoneNumber, emailAddress: null, password })).status, 200);
  });

  it("rejects a phone number that isn't an Indian mobile number", async () => {
    const response = await signIn({ phoneNumber: "12345", password: defaultPassword });

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "Enter a valid 10-digit Indian mobile number." });
  });

  it("rejects an email address with control characters", async () => {
    for (const emailAddress of ["per\u0000son@example.com", "person@exam\u0000ple.com", "person@example.c\u007fom"]) {
      const response = await api.post("/auth/login").send({ emailAddress, password: defaultPassword });

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: "emailAddress must be a valid email address." });
    }
  });

  it("answers 401 when the account is deleted during the password check", async (context) => {
    const user = await createTestUser();
    const { scrypt } = crypto;
    replaceScrypt(context, (...args) => {
      void prisma.user.delete({ where: { id: user.id } }).then(() => scrypt(...args));
    });

    const response = await signIn(user);

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, invalidDetails);
    assert.equal(await prisma.session.count(), 0);
  });

  it("answers 401 when the password changes during the password check", async (context) => {
    const user = await createTestUser();
    const { scrypt } = crypto;
    replaceScrypt(context, (...args) => {
      void prisma.user
        .update({ where: { id: user.id }, data: { passwordHash: "changed" } })
        .then(() => scrypt(...args));
    });

    const response = await signIn(user);

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, invalidDetails);
    assert.equal(await prisma.session.count(), 0);
  });

  it("does the same password work whether or not the account exists", async (context) => {
    const salt = "legacy-salt";
    const legacyKey = scryptSync(defaultPassword, salt, 64, { N: 16_384, r: 8, p: 1 }).toString("base64url");
    const current = await createTestUser();
    const legacy = await createTestUser();
    await prisma.user.update({
      where: { id: legacy.id },
      data: { passwordHash: `scrypt$v1$16384$8$1$${salt}$${legacyKey}` },
    });
    const checks = spyOnPasswordChecks(context);

    for (const phoneNumber of [current.phoneNumber, legacy.phoneNumber, "9999999999"]) {
      checks.length = 0;
      assert.equal((await signIn({ phoneNumber, password: "wrong-pass-1" })).status, 401);
      assert.ok(checks.every(({ N, r }) => N === 16_384 && r === 8), phoneNumber);
      assert.equal(checks.reduce((total, { p = 0 }) => total + p, 0), 5, phoneNumber);
    }

    assert.equal((await signIn({ phoneNumber: legacy.phoneNumber, password: defaultPassword })).status, 200);
  });
});

describe("POST /auth/device-phone-whitelist", () => {
  const checkPhone = (body: object) => api.post("/auth/device-phone-whitelist").send(body);

  it("finds a user's number, however it is written and whatever their roles", async () => {
    await createTestUser({ phoneNumber: "9876543210", roles: [] });

    for (const phoneNumber of ["+91 98765 43210", "9876543210", "09876543210"]) {
      const response = await checkPhone({ phoneNumber });

      assert.equal(response.status, 200, phoneNumber);
      assert.deepEqual(response.body, { whitelisted: true }, phoneNumber);
    }
  });

  it("answers false for an unknown number and for text that isn't an Indian mobile number", async () => {
    // The digits of the Singapore number below.
    await createTestUser({ phoneNumber: "6591234567" });

    for (const phoneNumber of ["9876543210", "+1 555 521 5570", "+65 9123 4567", "12345", ""]) {
      const response = await checkPhone({ phoneNumber });

      assert.equal(response.status, 200, phoneNumber);
      assert.deepEqual(response.body, { whitelisted: false }, phoneNumber);
    }
  });

  it("rejects a number that is missing or isn't text", async () => {
    for (const body of [{}, { phoneNumber: null }, { phoneNumber: 9876543210 }, { phoneNumber: ["9876543210"] }]) {
      const response = await checkPhone(body);

      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(response.body, { error: "phoneNumber must be a string." });
    }
  });

  it("allows 10 checks a minute from one address, counted apart from sign-ins", async (context) => {
    const user = await createTestUser();
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await checkPhone({ phoneNumber: user.phoneNumber })).status, 200);
    }

    context.mock.timers.tick(59_999);
    const response = await checkPhone({ phoneNumber: user.phoneNumber });

    assert.equal(response.status, 429);
    assert.deepEqual(response.body, tooManyAttempts);
    assert.equal((await signIn(user)).status, 200);

    context.mock.timers.tick(1);
    assert.equal((await checkPhone({ phoneNumber: user.phoneNumber })).status, 200);
  });
});

describe("POST /auth/change-password", () => {
  const isSignedIn = async ({ accessToken }: { accessToken: string }): Promise<boolean> => {
    const { status } = await api.get("/auth/me").set("Authorization", `Bearer ${accessToken}`);
    assert.ok(status === 200 || status === 401, String(status));

    return status === 200;
  };

  it("changes the password, whatever the user's roles, and ends only their other sessions", async () => {
    const { body: bystander } = await signIn(await createTestUser());

    for (const roles of [[], ["VIEWER" as const]]) {
      const user = await createTestUser({ name: "Asha", roles });
      const { body: session } = await signIn(user);
      const { body: otherSession } = await signIn(user);

      const response = await changePassword(session.accessToken, user.password, newPassword);

      assert.equal(response.status, 204);
      assert.equal(response.text, "");
      assert.equal(await isSignedIn(session), true);
      assert.equal(await isSignedIn(otherSession), false);
      assert.equal(await isSignedIn(bystander), true);
      assert.equal((await api.post("/auth/refresh").send({ refreshToken: session.refreshToken })).status, 200);
      assert.equal((await api.post("/auth/refresh").send({ refreshToken: otherSession.refreshToken })).status, 401);
      assert.equal((await signIn(user)).status, 401);
      assert.equal((await signIn({ ...user, password: newPassword })).status, 200);

      const auditEvents = await prisma.userAuditEvent.findMany({
        where: { targetUserId: user.id },
        omit: { id: true, createdAt: true },
      });

      assert.deepEqual(auditEvents, [
        {
          action: "PASSWORD_CHANGED",
          actorUserId: user.id,
          actorName: "Asha",
          targetUserId: user.id,
          targetName: "Asha",
          targetPhoneNumber: user.phoneNumber,
          detail: null,
        },
      ]);
    }
  });

  it("answers 400 to a wrong current password and changes nothing", async () => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    const { body: otherSession } = await signIn(user);

    for (const wrongPassword of ["wrong-pass-1", "short", ` ${user.password} `]) {
      const response = await changePassword(session.accessToken, wrongPassword, newPassword);

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, incorrectCurrentPassword);
    }

    assert.equal(await isSignedIn(session), true);
    assert.equal(await isSignedIn(otherSession), true);
    assert.equal((await signIn(user)).status, 200);
    assert.equal(await prisma.userAuditEvent.count(), 0);
  });

  it("rejects a missing current password and a weak new one, without counting them as failures", async () => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);

    for (const [currentPassword, error] of [
      [undefined, "currentPassword must be a string."],
      [12345678, "currentPassword must be a string."],
      ["", "currentPassword is required."],
    ]) {
      const response = await changePassword(session.accessToken, currentPassword, newPassword);

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error });
    }

    for (const weakPassword of [undefined, "Short1!", "letters-only", "12345678!", "NoSpecial123", `Aa1!${"x".repeat(125)}`]) {
      const response = await changePassword(session.accessToken, user.password, weakPassword);

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, {
        error: "Password must be 8 to 128 characters and include a letter, a number and a special character.",
      });
    }

    assert.equal((await changePassword(session.accessToken, "wrong-pass-1", "weak")).status, 400);
    assert.equal((await changePassword(session.accessToken, user.password, newPassword)).status, 204);
  });

  it("needs a signed-in user", async () => {
    const response = await api
      .post("/auth/change-password")
      .send({ currentPassword: defaultPassword, newPassword });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: "Invalid or missing access token." });
  });

  it("answers 401 when the account is deleted before its password is checked", async (context) => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    beforeCredentialsLoad(context, () => prisma.user.deleteMany());

    const response = await changePassword(session.accessToken, user.password, newPassword);

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: "Invalid or expired access token." });
  });

  it("lets only one of two simultaneous changes with the same current password succeed", async () => {
    const user = await createTestUser();
    const newPasswords = ["First-pass-1!", "Second-pass-2!"];
    const sessions = [(await signIn(user)).body, (await signIn(user)).body];
    let pending: Promise<Array<Awaited<ReturnType<typeof changePassword>>>> | undefined;

    // Holds the first change before it commits, until the second has checked the same password and waits for it.
    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "UserAuditEvent" IN SHARE MODE`;
      pending = Promise.all(
        sessions.map(({ accessToken }, index) => changePassword(accessToken, user.password, newPasswords[index])),
      );
      await waitForBlockedStatement('INSERT INTO "public"."UserAuditEvent"');
      await waitForBlockedStatement('UPDATE "public"."User"');
    });

    const responses = await pending!;
    const winner = responses.findIndex(({ status }) => status === 204);
    const loser = 1 - winner;

    assert.deepEqual(responses.map(({ status }) => status).sort(), [204, 400]);
    assert.deepEqual(responses[loser]!.body, incorrectCurrentPassword);
    assert.equal(await isSignedIn(sessions[winner]), true);
    assert.equal(await isSignedIn(sessions[loser]), false);
    assert.equal(await prisma.userAuditEvent.count(), 1);
    assert.equal((await signIn({ ...user, password: newPasswords[loser]! })).status, 401);
    assert.equal((await signIn({ ...user, password: newPasswords[winner]! })).status, 200);
  });

  it("refuses a sign-in that checked the old password before the change was saved", async () => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    let change: Promise<Awaited<ReturnType<typeof changePassword>>> | undefined;
    let lateSignIn: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "UserAuditEvent" IN SHARE MODE`;
      change = changePassword(session.accessToken, user.password, newPassword).then((result) => result);
      await waitForBlockedStatement('INSERT INTO "public"."UserAuditEvent"');
      lateSignIn = signIn(user).then((result) => result);
      await waitForBlockedStatement('SELECT 1 FROM "User" WHERE');
    });

    assert.equal((await change!).status, 204);
    assert.equal((await lateSignIn!).status, 401);
    assert.equal(await prisma.session.count(), 1);
    assert.equal(await isSignedIn(session), true);
  });

  it("waits for a sign-in that is creating its session, then ends that session", async () => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    let change: Promise<Awaited<ReturnType<typeof changePassword>>> | undefined;
    let earlySignIn: Promise<Awaited<ReturnType<typeof signIn>>> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "Session" IN SHARE MODE`;
      earlySignIn = signIn(user).then((result) => result);
      await waitForBlockedStatement('INSERT INTO "public"."Session"');
      change = changePassword(session.accessToken, user.password, newPassword).then((result) => result);
      await waitForBlockedStatement('UPDATE "public"."User"');
    });

    const signedIn = await earlySignIn!;

    assert.equal(signedIn.status, 200);
    assert.equal((await change!).status, 204);
    assert.equal(await isSignedIn(signedIn.body), false);
    assert.equal(await isSignedIn(session), true);
  });

  it("changes nothing when the audit record can't be written", async (context) => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    const { body: otherSession } = await signIn(user);
    const { query } = pg.Client.prototype;
    context.mock.method(console, "error", () => undefined);
    const outage = context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      return startsWith(args, 'INSERT INTO "public"."UserAuditEvent"')
        ? Promise.reject(new Error("unreachable"))
        : Reflect.apply(query, this, args);
    });

    assert.equal((await changePassword(session.accessToken, user.password, newPassword)).status, 500);

    outage.mock.restore();
    assert.equal(await isSignedIn(otherSession), true);
    assert.equal((await signIn(user)).status, 200);
  });
});

describe("oversized and malformed sign-in input", () => {
  it("rejects a device name with control characters when signing in and refreshing", async () => {
    const user = await createTestUser();
    const deviceName = "Pixel\u0000 9";
    const { body } = await signIn(user);

    for (const response of [
      await api.post("/auth/login").send({ phoneNumber: user.phoneNumber, password: user.password, deviceName }),
      await api.post("/auth/refresh").send({ refreshToken: body.refreshToken, deviceName }),
    ]) {
      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: "deviceName must not contain control characters." });
    }

    assert.equal(await prisma.session.count(), 1);
    assert.equal((await api.post("/auth/refresh").send({ refreshToken: body.refreshToken })).status, 200);
  });

  it("answers 413 to a body over the size limit, without logging an error", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const response = await api.post("/auth/login").send({ emailAddress: "a".repeat(101 * 1024) });

    assert.equal(response.status, 413);
    assert.deepEqual(response.body, { error: "Request body is too large." });
    assert.equal(logError.mock.callCount(), 0);
  });
});

describe("closed registration", () => {
  it("returns 404 and creates nobody", async () => {
    const response = await api
      .post("/auth/register")
      .send({ emailAddress: "person@example.com", password: defaultPassword });

    assert.equal(response.status, 404);
    assert.equal(await prisma.user.count(), 0);
  });
});

describe("limit per network address", () => {
  it("covers every spelling of the path", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await api.post("/auth/login").send({})).status, 400);
    }

    for (const path of ["/auth/login", "/auth/LOGIN", "/auth/login/"]) {
      const response = await api.post(path).send({});

      assert.equal(response.status, 429, path);
      assert.deepEqual(response.body, tooManyAttempts);
    }

    // Refreshing a session has its own count.
    assert.equal((await api.post("/auth/refresh").send({})).status, 400);
  });

  it("ignores X-Forwarded-For unless a proxy is trusted", async () => {
    assert.equal(app.get("trust proxy"), 0);

    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await api.post("/auth/login").set("X-Forwarded-For", `198.51.100.${attempt}`).send({});

      assert.equal(response.status, attempt < 10 ? 400 : 429);
    }
  });
});

describe("limits behind one trusted proxy", () => {
  let originalTrustProxy: unknown;
  let addressCount = 0;

  beforeEach(() => {
    originalTrustProxy = app.get("trust proxy");
    app.set("trust proxy", 1);
  });

  afterEach(() => {
    app.set("trust proxy", originalTrustProxy);
  });

  // Each call comes from another network address, so only the limit per account applies.
  const signInFromAnywhere = (identifier: { phoneNumber: string } | { emailAddress: string }, password: string) => {
    addressCount += 1;

    return api
      .post("/auth/login")
      .set("X-Forwarded-For", `198.51.${Math.floor(addressCount / 250)}.${addressCount % 250}`)
      .send({ ...identifier, password });
  };

  const failToSignIn = async (identifier: { phoneNumber: string } | { emailAddress: string }, times: number) => {
    for (let attempt = 0; attempt < times; attempt += 1) {
      const response = await signInFromAnywhere(identifier, "wrong-pass-1");

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, invalidDetails);
    }
  };

  it("counts the address the proxy saw, not one the caller made up", async () => {
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await api
        .post("/auth/login")
        .set("X-Forwarded-For", `198.51.100.${attempt}, 203.0.113.7`)
        .send({});

      assert.equal(response.status, attempt < 10 ? 400 : 429);
    }
  });

  it("stops password checks for a number after 10 failures from different addresses", async () => {
    const user = await createTestUser({ phoneNumber: "9876543210" });
    const otherUser = await createTestUser();
    const session = await signInFromAnywhere(user, user.password);

    assert.equal(session.status, 200);
    await failToSignIn({ phoneNumber: "9876543210" }, 5);
    await failToSignIn({ phoneNumber: "+91 98765-43210" }, 5);

    for (const phoneNumber of ["9876543210", "09876543210"]) {
      const response = await signInFromAnywhere({ phoneNumber }, user.password);

      assert.equal(response.status, 429);
      assert.deepEqual(response.body, tooManyAttempts);
    }

    assert.equal((await signInFromAnywhere(otherUser, otherUser.password)).status, 200);

    const me = await api.get("/auth/me").set("Authorization", `Bearer ${session.body.accessToken}`);

    assert.equal(me.status, 200);
  });

  it("runs the same queries whether or not the account exists, and none once locked", async (context) => {
    const { phoneNumber } = await createTestUser({ roles: ["ADMIN", "MANAGER"] });
    const { query } = pg.Client.prototype;
    let queryCount = 0;
    context.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      queryCount += 1;
      return Reflect.apply(query, this, args);
    });

    for (const number of [phoneNumber, "9999999999"]) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        queryCount = 0;
        const response = await signInFromAnywhere({ phoneNumber: number }, "wrong-pass-1");

        assert.equal(response.status, attempt < 10 ? 401 : 429);
        assert.equal(queryCount, attempt < 10 ? 1 : 0, `${number}, attempt ${attempt + 1}`);
      }
    }
  });

  it("treats an unknown number and an email address the same way", async () => {
    const { id, password } = await createTestUser();
    await prisma.user.update({ where: { id }, data: { emailAddress: "person@example.com" } });

    await failToSignIn({ phoneNumber: "9999999999" }, 10);
    assert.deepEqual((await signInFromAnywhere({ phoneNumber: "9999999999" }, password)).body, tooManyAttempts);

    await failToSignIn({ emailAddress: "person@example.com" }, 10);
    const response = await signInFromAnywhere({ emailAddress: " PERSON@example.com" }, password);

    assert.equal(response.status, 429);
  });

  it("starts counting again after a successful sign-in", async () => {
    const user = await createTestUser();

    for (let round = 0; round < 2; round += 1) {
      await failToSignIn({ phoneNumber: user.phoneNumber }, 9);
      assert.equal((await signInFromAnywhere(user, user.password)).status, 200);
    }
  });

  it("checks no more than 10 of many simultaneous guesses", async (context) => {
    const { phoneNumber } = await createTestUser();
    const checks = spyOnPasswordChecks(context);

    for (const number of [phoneNumber, "9999999999"]) {
      checks.length = 0;
      const responses = await Promise.all(
        Array.from({ length: 30 }, () => signInFromAnywhere({ phoneNumber: number }, "wrong-pass-1")),
      );

      assert.equal(responses.filter(({ status }) => status === 401).length, 10);
      assert.equal(responses.filter(({ status }) => status === 429).length, 20);
      assert.equal(checks.length, 10);
    }
  });

  it("doesn't count attempts that failed because the database was down", async (context) => {
    const user = await createTestUser();
    context.mock.method(console, "error", () => undefined);
    const outage = context.mock.method(pg.Pool.prototype, "query", () => Promise.reject(new Error("unreachable")));

    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await signInFromAnywhere(user, user.password)).status, 500);
    }

    outage.mock.restore();
    assert.equal((await signInFromAnywhere(user, user.password)).status, 200);
  });

  it("counts a sign-in refused because the password just changed, like any wrong password", async (context) => {
    const user = await createTestUser();
    const { scrypt } = crypto;
    await failToSignIn(user, 9);

    let changesPassword = true;
    replaceScrypt(context, (...args) => {
      const change = changesPassword
        ? prisma.user.update({ where: { id: user.id }, data: { passwordHash: "changed" } })
        : Promise.resolve();
      changesPassword = false;
      void change.then(() => scrypt(...args));
    });

    assert.equal((await signInFromAnywhere(user, user.password)).status, 401);
    assert.equal((await signInFromAnywhere(user, user.password)).status, 429);
  });

  it("doesn't count a right password whose session couldn't be stored", async (context) => {
    const user = await createTestUser();
    context.mock.method(console, "error", () => undefined);
    const outage = failTransactions(context);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await signInFromAnywhere(user, user.password)).status, 500);
    }

    outage.mock.restore();
    assert.equal((await signInFromAnywhere(user, user.password)).status, 200);
  });

  const failToChangePassword = async (accessToken: string, times: number) => {
    for (let attempt = 0; attempt < times; attempt += 1) {
      const response = await changePassword(accessToken, "wrong-pass-1", newPassword);

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, incorrectCurrentPassword);
    }
  };

  it("counts a wrong current password together with failed sign-ins", async () => {
    const phoneUser = await createTestUser();
    const emailUser = await createTestUser();
    await prisma.user.update({ where: { id: phoneUser.id }, data: { emailAddress: "both@example.com" } });
    await prisma.user.update({
      where: { id: emailUser.id },
      data: { emailAddress: "person@example.com", phoneNumber: null },
    });

    for (const { identifier, password } of [
      { identifier: { phoneNumber: phoneUser.phoneNumber }, password: phoneUser.password },
      { identifier: { emailAddress: "person@example.com" }, password: emailUser.password },
    ]) {
      const { body: session } = await signInFromAnywhere(identifier, password);
      await failToSignIn(identifier, 5);
      await failToChangePassword(session.accessToken, 5);

      for (const response of [
        await changePassword(session.accessToken, password, newPassword),
        await signInFromAnywhere(identifier, password),
      ]) {
        assert.equal(response.status, 429);
        assert.deepEqual(response.body, tooManyAttempts);
      }
    }

    assert.equal(await prisma.userAuditEvent.count(), 0);
  });

  it("starts counting again after a successful password change", async () => {
    const user = await createTestUser();
    const { body: session } = await signInFromAnywhere(user, user.password);

    await failToChangePassword(session.accessToken, 9);
    assert.equal((await changePassword(session.accessToken, user.password, newPassword)).status, 204);
    await failToChangePassword(session.accessToken, 9);
    assert.equal((await signInFromAnywhere(user, newPassword)).status, 200);
  });

  it("checks no more than 10 of many simultaneous guesses at the current password", async (context) => {
    const { body: session } = await signIn(await createTestUser());
    const checks = spyOnPasswordChecks(context);
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => changePassword(session.accessToken, "wrong-pass-1", newPassword)),
    );

    assert.equal(responses.filter(({ status }) => status === 400).length, 10);
    assert.equal(responses.filter(({ status }) => status === 429).length, 20);
    assert.equal(checks.length, 10);
  });

  it("doesn't count password changes that failed because the database was down", async (context) => {
    const user = await createTestUser();
    const { body: session } = await signIn(user);
    context.mock.method(console, "error", () => undefined);

    for (const startOutage of [
      () => beforeCredentialsLoad(context, () => Promise.reject(new Error("unreachable"))),
      () => failTransactions(context),
    ]) {
      const outage = startOutage();

      for (let attempt = 0; attempt < 10; attempt += 1) {
        assert.equal((await changePassword(session.accessToken, user.password, newPassword)).status, 500);
      }

      outage.mock.restore();
    }

    assert.equal((await changePassword(session.accessToken, user.password, newPassword)).status, 204);
  });
});
