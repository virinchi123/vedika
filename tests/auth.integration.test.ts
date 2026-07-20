import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import {appConfig} from "../src/config/app.js";
import {hashPassword} from "../src/auth/password.js";
import {prisma} from "../src/lib/prisma.js";
import {
    api,
    buildRegistrationPayload,
    defaultPassword,
    setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const accessTokenTtlMs = appConfig.accessTokenTtlMinutes * 60 * 1000;
const accessTokenClockSkewMs = 1000;

const buildRefreshPayload = (
  authResponseBody: { refreshToken: string; sessionGeneration: number },
  overrides: Partial<{
    refreshToken: string;
    refreshRequestId: string;
    sessionGeneration: number;
    deviceName: string;
  }> = {},
) => ({
  refreshToken: authResponseBody.refreshToken,
  refreshRequestId: randomUUID(),
  sessionGeneration: authResponseBody.sessionGeneration,
  ...overrides,
});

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
    assert.equal(response.body.sessionGeneration, 0);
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
    assert.equal(session.refreshGeneration, response.body.sessionGeneration);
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
    assert.equal(response.body.sessionGeneration, 0);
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

  it("rotates refresh tokens and rejects reuse of the old token", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const refreshStartedAt = Date.now();

    const refreshResponse = await api.post("/auth/refresh").send(buildRefreshPayload(
      registration.body,
      {
      deviceName: "Updated Device",
      },
    ));

    assert.equal(refreshResponse.status, 200);
    assert.notEqual(refreshResponse.body.refreshToken, registration.body.refreshToken);
    assert.equal(typeof refreshResponse.body.accessToken, "string");
    assert.equal(typeof refreshResponse.body.accessTokenExpiresAtMs, "number");
    assert.equal(typeof refreshResponse.body.refreshTokenExpiresAtMs, "number");
    assert.equal(refreshResponse.body.sessionGeneration, 1);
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

    const reusedRefreshResponse = await api.post("/auth/refresh").send(
      buildRefreshPayload(registration.body),
    );

    assert.equal(reusedRefreshResponse.status, 401);
    assert.equal(reusedRefreshResponse.body.error, "Invalid refresh token.");
  });

  it("replays an identical refresh request after a lost 200 response", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const refreshRequestId = randomUUID();
    const payload = buildRefreshPayload(registration.body, {
      refreshRequestId,
      deviceName: "Stable Device",
    });

    const first = await api.post("/auth/refresh").send(payload);
    const replay = await api.post("/auth/refresh").send(payload);

    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.refreshToken, first.body.refreshToken);
    assert.equal(replay.body.refreshTokenExpiresAtMs, first.body.refreshTokenExpiresAtMs);
    assert.equal(replay.body.sessionGeneration, first.body.sessionGeneration);
    assert.equal(first.body.sessionGeneration, registration.body.sessionGeneration + 1);
    assert.equal(
      await prisma.refreshTokenReplay.count({
        where: { refreshRequestId },
      }),
      1,
    );

    const me = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${replay.body.accessToken}`);
    assert.equal(me.status, 200);
  });

  it("allows identical concurrent retries but only one distinct request to advance a generation", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const refreshRequestId = randomUUID();
    const identicalPayload = buildRefreshPayload(registration.body, { refreshRequestId });

    const [first, second] = await Promise.all([
      api.post("/auth/refresh").send(identicalPayload),
      api.post("/auth/refresh").send(identicalPayload),
    ]);

    assert.deepEqual([first.status, second.status], [200, 200]);
    assert.equal(first.body.refreshToken, second.body.refreshToken);
    assert.equal(first.body.sessionGeneration, 1);
    assert.equal(second.body.sessionGeneration, 1);

    const nextRegistration = await api.post("/auth/register").send(
      buildRegistrationPayload({ emailAddress: "other@example.com" }),
    );
    const [distinctFirst, distinctSecond] = await Promise.all([
      api.post("/auth/refresh").send(buildRefreshPayload(nextRegistration.body)),
      api.post("/auth/refresh").send(buildRefreshPayload(nextRegistration.body)),
    ]);
    const distinctResponses = [distinctFirst, distinctSecond]
      .sort((left, right) => left.status - right.status);
    assert.deepEqual(distinctResponses.map((response) => response.status), [200, 401]);
    assert.equal(distinctResponses[1]?.body.error, "Invalid refresh token.");

    const winner = distinctResponses[0]!;
    const nextRefresh = await api.post("/auth/refresh").send({
      ...buildRefreshPayload(winner.body),
    });
    assert.equal(nextRefresh.status, 200);
  });

  it("rejects replay when the request id, generation, payload, or replay window does not match", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const refreshRequestId = randomUUID();
    const payload = buildRefreshPayload(registration.body, {
      refreshRequestId,
      deviceName: "Original Device",
    });
    const first = await api.post("/auth/refresh").send(payload);
    assert.equal(first.status, 200);

    const attempts = await Promise.all([
      api.post("/auth/refresh").send({ ...payload, refreshRequestId: randomUUID() }),
      api.post("/auth/refresh").send({ ...payload, sessionGeneration: 1 }),
      api.post("/auth/refresh").send({ ...payload, deviceName: "Changed Device" }),
    ]);
    assert.deepEqual(attempts.map((response) => response.status), [401, 401, 401]);

    await prisma.refreshTokenReplay.updateMany({
      where: { refreshRequestId },
      data: { replayExpiresAt: new Date(Date.now() - 1_000) },
    });
    const expiredReplay = await api.post("/auth/refresh").send(payload);
    assert.equal(expiredReplay.status, 401);
    assert.equal(expiredReplay.body.error, "Invalid refresh token.");
  });

  it("evicts the older replay token when the session advances again", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const firstPayload = buildRefreshPayload(registration.body);
    const first = await api.post("/auth/refresh").send(firstPayload);
    assert.equal(first.status, 200);

    const second = await api.post("/auth/refresh").send(buildRefreshPayload(first.body));
    assert.equal(second.status, 200);

    const oldestReplay = await api.post("/auth/refresh").send(firstPayload);
    assert.equal(oldestReplay.status, 401);
    assert.equal(oldestReplay.body.error, "Invalid refresh token.");
  });

  it("rejects invalid refresh tokens", async () => {
    const response = await api.post("/auth/refresh").send(
      buildRefreshPayload({
        refreshToken: "not-a-real-refresh-token",
        sessionGeneration: 0,
      }),
    );

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid refresh token.");
  });

  it("requires the retry identity and session generation", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const missingRequestId = await api.post("/auth/refresh").send({
      refreshToken: registration.body.refreshToken,
      sessionGeneration: 0,
    });
    const invalidGeneration = await api.post("/auth/refresh").send({
      refreshToken: registration.body.refreshToken,
      refreshRequestId: randomUUID(),
      sessionGeneration: -1,
    });

    assert.equal(missingRequestId.status, 400);
    assert.equal(missingRequestId.body.error, "refreshRequestId must be a string.");
    assert.equal(invalidGeneration.status, 400);
    assert.equal(
      invalidGeneration.body.error,
      "sessionGeneration must be an integer between 0 and 2147483647.",
    );
  });

  it("revokes the current session on logout", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());

    const logoutResponse = await api.post("/auth/logout").send({
      refreshToken: registration.body.refreshToken,
    });

    assert.equal(logoutResponse.status, 204);

    const refreshResponse = await api.post("/auth/refresh").send(
      buildRefreshPayload(registration.body),
    );

    assert.equal(refreshResponse.status, 401);
    assert.equal(refreshResponse.body.error, "Invalid refresh token.");

    const meResponse = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${registration.body.accessToken}`);

    assert.equal(meResponse.status, 401);
    assert.equal(meResponse.body.error, "Invalid or expired access token.");
  });

  it("allows the one-generation replay token to revoke a session after a lost refresh response", async () => {
    const registration = await api.post("/auth/register").send(buildRegistrationPayload());
    const rotated = await api.post("/auth/refresh").send(buildRefreshPayload(registration.body));
    assert.equal(rotated.status, 200);

    const logoutResponse = await api.post("/auth/logout").send({
      refreshToken: registration.body.refreshToken,
    });
    assert.equal(logoutResponse.status, 204);

    const nextRefresh = await api.post("/auth/refresh").send(buildRefreshPayload(rotated.body));
    assert.equal(nextRefresh.status, 401);
    const me = await api
      .get("/auth/me")
      .set("Authorization", `Bearer ${rotated.body.accessToken}`);
    assert.equal(me.status, 401);
  });
});
