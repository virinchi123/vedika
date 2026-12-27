import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {describe, it} from "node:test";

import pg from "pg";

import {appConfig} from "../src/config/app.js";
import {hashPassword} from "../src/auth/password.js";
import {signAccessToken} from "../src/auth/tokens.js";
import {prisma} from "../src/lib/prisma.js";
import {
    api,
    authenticateAs,
    buildRegistrationPayload,
    createTestUser,
    defaultPassword,
    setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const accessTokenTtlMs = appConfig.accessTokenTtlMinutes * 60 * 1000;
const accessTokenClockSkewMs = 1000;

describe("auth routes", () => {
  it("registers a user and creates a session", async () => {
    const startedAt = Date.now();
    const response = await api.post("/auth/register").send(
      buildRegistrationPayload({
        emailAddress: " Person@Example.com ",
      }),
    );

    assert.equal(response.status, 201);
    assert.equal(response.body.user.emailAddress, "person@example.com");
    assert.equal(typeof response.body.accessToken, "string");
    assert.equal(typeof response.body.accessTokenExpiresAtMs, "number");
    assert.equal(typeof response.body.refreshToken, "string");
    assert.equal(typeof response.body.refreshTokenExpiresAtMs, "number");
    assert.ok(response.body.accessTokenExpiresAtMs > startedAt);
    assert.ok(response.body.refreshTokenExpiresAtMs > startedAt);
    assert.equal(response.body.accessTokenExpiresAtMs % 1000, 0);
    assert.ok(response.body.accessTokenExpiresAtMs - startedAt <= accessTokenTtlMs + accessTokenClockSkewMs);

    const user = await prisma.user.findUnique({
      where: {
        emailAddress: "person@example.com",
      },
    });

    assert.ok(user);
    assert.notEqual(user.passwordHash, defaultPassword);

    const session = await prisma.session.findFirst({
      where: {
        userId: user.id,
      },
    });

    assert.ok(session);
    assert.notEqual(session.refreshTokenHash, response.body.refreshToken);
    assert.equal(session.deviceName, "Pixel 9");
    assert.equal(session.expiresAt.getTime(), response.body.refreshTokenExpiresAtMs);
  });

  it("rejects duplicate email registration", async () => {
    await api.post("/auth/register").send(buildRegistrationPayload());

    const response = await api.post("/auth/register").send({
      emailAddress: "person@example.com",
      password: defaultPassword,
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "An account with that email already exists.");
  });

  it("logs in with valid credentials", async () => {
    const user = await prisma.user.create({
      data: {
        emailAddress: "person@example.com",
        passwordHash: await hashPassword(defaultPassword),
      },
    });

    const startedAt = Date.now();
    const response = await api.post("/auth/login").send({
      emailAddress: "PERSON@example.com",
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
    assert.equal(response.body.error, "Invalid email or password.");
  });

  it("returns the current user for a valid access token", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());

    const response = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${registration.body.accessToken}`);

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

  it("rotates refresh tokens and rejects reuse of the old token", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const refreshStartedAt = Date.now();

    const refreshResponse = await api.post("/auth/refresh").send({
      refreshToken: registration.body.refreshToken,
      deviceName: "Updated Device",
    });

    assert.equal(refreshResponse.status, 200);
    assert.notEqual(refreshResponse.body.refreshToken, registration.body.refreshToken);
    assert.equal(typeof refreshResponse.body.accessToken, "string");
    assert.equal(typeof refreshResponse.body.accessTokenExpiresAtMs, "number");
    assert.equal(typeof refreshResponse.body.refreshTokenExpiresAtMs, "number");
    assert.ok(refreshResponse.body.accessTokenExpiresAtMs > refreshStartedAt);
    assert.ok(refreshResponse.body.refreshTokenExpiresAtMs > refreshStartedAt);
    assert.equal(refreshResponse.body.accessTokenExpiresAtMs % 1000, 0);
    assert.ok(
      refreshResponse.body.accessTokenExpiresAtMs - refreshStartedAt <= accessTokenTtlMs + accessTokenClockSkewMs,
    );
    assert.ok(refreshResponse.body.refreshTokenExpiresAtMs >= registration.body.refreshTokenExpiresAtMs);

    const session = await prisma.session.findFirstOrThrow({
      where: {
        userId: registration.body.user.id,
      },
    });

    assert.equal(session.deviceName, "Updated Device");
    assert.equal(session.expiresAt.getTime(), refreshResponse.body.refreshTokenExpiresAtMs);

    const reusedRefreshResponse = await api.post("/auth/refresh").send({
      refreshToken: registration.body.refreshToken,
    });

    assert.equal(reusedRefreshResponse.status, 401);
    assert.equal(reusedRefreshResponse.body.error, "Invalid refresh token.");
  });

  it("rejects invalid refresh tokens", async () => {
    const response = await api.post("/auth/refresh").send({
      refreshToken: "not-a-real-refresh-token",
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid refresh token.");
  });

  it("revokes the current session on logout", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());

    const logoutResponse = await api.post("/auth/logout").send({
      refreshToken: registration.body.refreshToken,
    });

    assert.equal(logoutResponse.status, 204);

    const refreshResponse = await api.post("/auth/refresh").send({
      refreshToken: registration.body.refreshToken,
    });

    assert.equal(refreshResponse.status, 401);
    assert.equal(refreshResponse.body.error, "Invalid refresh token.");

    const meResponse = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${registration.body.accessToken}`);

    assert.equal(meResponse.status, 401);
    assert.equal(meResponse.body.error, "Invalid or expired access token.");
  });
});
