import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";

import type { Request, RequestHandler, Response } from "express";
import { generateKeyPair, jwtVerify, SignJWT, type CryptoKey } from "jose";

import {
  requireGoogleCaller,
  resetGoogleIdentityForTesting,
  setGoogleIdentityForTesting,
  type GoogleCaller,
  type VerifyIdentityToken,
} from "../src/auth/google-identity.middleware.js";
import { HttpError } from "../src/auth/http-error.js";

const scheduler = {
  audience: "https://example.run.app/scheduled",
  serviceAccountEmail: "scheduler@example-project.iam.gserviceaccount.com",
};
const storageEvents = {
  audience: "https://example.run.app/storage-events",
  serviceAccountEmail: "storage-events@example-project.iam.gserviceaccount.com",
};
const notConfigured: GoogleCaller = { audience: null, serviceAccountEmail: null };

const requireCaller = (name: string, getCaller = (): GoogleCaller => notConfigured): RequestHandler =>
  requireGoogleCaller({ name, notConfiguredMessage: `${name} isn't set up.`, getCaller });
const requireScheduler = requireCaller("Scheduler");
const requireStorageEvents = requireCaller("Storage events");

/** What the next handler gets: nothing when the request may pass, otherwise the error. */
const send = (guard: RequestHandler, authorization?: string): Promise<unknown> =>
  new Promise((resolve) => {
    const request = {
      header: (name: string) => (name === "authorization" ? authorization : undefined),
    } as Request;
    void guard(request, { locals: {} } as Response, resolve);
  });

const assertPasses = async (guard: RequestHandler, authorization?: string): Promise<void> => {
  assert.equal(await send(guard, authorization), undefined);
};

const assertRefused = async (
  guard: RequestHandler,
  authorization: string | undefined,
  statusCode: number,
  message: string,
): Promise<void> => {
  const error = await send(guard, authorization);
  assert.ok(error instanceof HttpError, String(error));
  assert.deepEqual([error.statusCode, error.message], [statusCode, message]);
};

let privateKey: CryptoKey;
let verify: VerifyIdentityToken;

before(async () => {
  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  verify = async (token, audience) => {
    const { payload } = await jwtVerify(token, keys.publicKey, { audience });
    return { email: payload.email, email_verified: payload.email_verified };
  };
});

const signToken = async ({
  audience = scheduler.audience,
  email = scheduler.serviceAccountEmail,
  claims = { email_verified: true },
}: { audience?: string; email?: string; claims?: Record<string, unknown> } = {}): Promise<string> =>
  `Bearer ${await new SignJWT({ email, ...claims })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey)}`;

afterEach(resetGoogleIdentityForTesting);

describe("requireGoogleCaller", () => {
  beforeEach(() =>
    setGoogleIdentityForTesting({
      verify,
      callers: { Scheduler: scheduler, "Storage events": storageEvents },
    }),
  );

  it("lets the right caller through", async () => {
    await assertPasses(requireScheduler, await signToken());
  });

  it("answers 503 when either setting is missing, even with a good token", async () => {
    const token = await signToken();

    for (const caller of [
      { ...scheduler, audience: null },
      { ...scheduler, serviceAccountEmail: null },
    ]) {
      setGoogleIdentityForTesting({ verify, callers: { Scheduler: caller } });
      await assertRefused(requireScheduler, token, 503, "Scheduler isn't set up.");
    }
  });

  it("refuses a request without a bearer token", async () => {
    const token = (await signToken()).replace("Bearer ", "");

    await assertRefused(requireScheduler, undefined, 401, "Missing Scheduler identity token.");
    await assertRefused(requireScheduler, `Basic ${token}`, 401, "Invalid Scheduler identity token.");
    await assertRefused(requireScheduler, "Bearer", 401, "Invalid Scheduler identity token.");
  });

  it("refuses a token that fails the check", async () => {
    await assertRefused(
      requireScheduler,
      "Bearer not-a-token",
      401,
      "Invalid or expired Scheduler identity token.",
    );
  });

  it("refuses another email and one that isn't verified", async () => {
    for (const token of [
      await signToken({ email: storageEvents.serviceAccountEmail }),
      await signToken({ claims: { email_verified: false } }),
      await signToken({ claims: { email_verified: "true" } }),
      await signToken({ claims: {} }),
    ]) {
      await assertRefused(requireScheduler, token, 401, "Invalid Scheduler identity token.");
    }
  });

  it("checks the token against the audience of this caller, not another's", async () => {
    // The email is right each time, so only the audience can make the difference.
    const forStorageEvents = await signToken({ audience: storageEvents.audience });
    await assertRefused(
      requireScheduler,
      forStorageEvents,
      401,
      "Invalid or expired Scheduler identity token.",
    );

    await assertPasses(
      requireStorageEvents,
      await signToken({ audience: storageEvents.audience, email: storageEvents.serviceAccountEmail }),
    );
    await assertRefused(
      requireStorageEvents,
      await signToken({ email: storageEvents.serviceAccountEmail }),
      401,
      "Invalid or expired Storage events identity token.",
    );
  });

  it("treats a caller the test didn't name as not set up", async () => {
    setGoogleIdentityForTesting({ verify, callers: { "Storage events": storageEvents } });

    await assertRefused(
      requireCaller("Scheduler", () => scheduler),
      await signToken(),
      503,
      "Scheduler isn't set up.",
    );
  });
});

it("reads the settings on each request", async () => {
  let caller = notConfigured;
  const guard = requireCaller("Scheduler", () => caller);
  // No request here carries a token: checking one without the fake would ask Google.
  await assertRefused(guard, undefined, 503, "Scheduler isn't set up.");

  caller = scheduler;
  await assertRefused(guard, undefined, 401, "Missing Scheduler identity token.");
});

it("lets only tests replace the check", (context) => {
  context.after(() => {
    process.env.NODE_ENV = "test";
  });
  process.env.NODE_ENV = "production";

  assert.throws(() => setGoogleIdentityForTesting({ verify, callers: {} }), /NODE_ENV=test/);
});
