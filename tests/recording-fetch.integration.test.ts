import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, type TestContext } from "node:test";

import { generateKeyPair, jwtVerify, SignJWT } from "jose";

import {
  resetGoogleIdentityForTesting,
  setGoogleIdentityForTesting,
  type GoogleCaller,
  type VerifyIdentityToken,
} from "../src/auth/google-identity.middleware.js";
import { appConfig } from "../src/config/app.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetRecordingFetchForTesting,
  setRecordingFetchForTesting,
} from "../src/recording-fetch/recording-fetch.router.js";
import { RecordingSourceError } from "../src/recording-fetch/recording-source.js";
import { createRecording, MemorySource, MemoryStore } from "./fake-recordings.js";
import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const byHand = "/call-records/fetches";
const scheduled = "/call-records/events/fetch-due";
const storageEvent = "/call-records/events/storage-finalized";

const scheduler = {
  audience: "https://example.run.app/call-records/events/fetch-due",
  serviceAccountEmail: "scheduler@example-project.iam.gserviceaccount.com",
};
const storageEvents = {
  audience: "https://example.run.app/call-records/events/storage-finalized",
  serviceAccountEmail: "storage-events@example-project.iam.gserviceaccount.com",
};
const notSetUp = { error: "Fetching from Plivo isn't set up." };

let privateKey: CryptoKey;
let verify: VerifyIdentityToken;
let source: MemorySource;
let ranges: { from: Date; before: Date }[];

const setCallers = (callers: Record<string, GoogleCaller>): void => setGoogleIdentityForTesting({ verify, callers });

const signIdentity = ({ audience, serviceAccountEmail }: typeof scheduler): Promise<string> =>
  new SignJWT({ email: serviceAccountEmail, email_verified: true })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);

const send = (path: string, token: string | null) => {
  const pending = api.post(path);
  return token === null ? pending : pending.set("Authorization", `Bearer ${token}`);
};

/** The two requests, each from someone who may send it. */
const callers = [
  { path: byHand, timeLimit: 20_000, authenticate: () => authenticateAs("MANAGER") },
  { path: scheduled, timeLimit: 240_000, authenticate: () => signIdentity(scheduler) },
];

before(async () => {
  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  verify = async (token, audience) => {
    const { payload } = await jwtVerify(token, keys.publicKey, { audience });
    return { email: payload.email, email_verified: payload.email_verified };
  };
});

beforeEach(() => {
  setCallers({ "Cloud Scheduler": scheduler, Eventarc: storageEvents });
  source = new MemorySource([createRecording(1), createRecording(2, { from: "6591234567" })]);
  ranges = [];
  source.listRecordings = async (range?: { from: Date; before: Date }) => {
    ranges.push(range!);
    return source.recordings;
  };
  setRecordingFetchForTesting({ source, store: new MemoryStore(), fetchFrom: new Date(0) });
});

afterEach(() => {
  resetRecordingFetchForTesting();
  resetGoogleIdentityForTesting();
});

const assertNothingFetched = async (): Promise<void> => {
  assert.deepEqual(ranges, []);
  assert.equal(await prisma.callRecord.count(), 0);
};

/** Changes settings of the server until the end of the test. */
const changeSettings = (t: TestContext, settings: Partial<typeof appConfig>): void => {
  const original = { ...appConfig };
  t.after(() => Object.assign(appConfig, original));
  Object.assign(appConfig, settings);
};

/** The server's own settings, instead of the source and store of these tests. */
const usePlivoSettings = (t: TestContext, plivo: typeof appConfig.plivo): void => {
  changeSettings(t, { plivo });
  resetRecordingFetchForTesting();
};

const muteWarnings = (t: TestContext): void => {
  t.mock.method(console, "warn", () => undefined);
};

const authenticateVendor = async (): Promise<string> => {
  const token = await authenticateAs();
  const session = await prisma.session.findFirstOrThrow({ select: { userId: true } });
  await prisma.vendorAssignment.create({
    data: {
      user: { connect: { id: session.userId } },
      serviceCategory: { create: { name: "Lighting" } },
    },
  });
  return token;
};

describe("fetching by hand", () => {
  for (const role of ["ADMIN", "MANAGER"] as const) {
    it(`is open to the role ${role} and brings the call with its length`, async (t) => {
      muteWarnings(t);
      const token = await authenticateAs(role);
      const response = await send(byHand, token);

      assert.equal(response.status, 200, response.text);
      const { body } = await api.get("/customer-interactions").set("Authorization", `Bearer ${token}`);
      assert.deepEqual(
        body.customerInteractions.map((call: Record<string, unknown>) => call.recordingDurationMs),
        [60_000],
      );
    });
  }

  it("needs a session", async () => {
    for (const token of [null, "unknown", await signIdentity(scheduler)]) {
      assert.equal((await send(byHand, token)).status, 401);
    }

    await assertNothingFetched();
  });

  for (const [caller, authenticate] of [
    ["a Viewer", () => authenticateAs("VIEWER")],
    ["a Vendor", authenticateVendor],
    ["someone without a role", () => authenticateAs()],
  ] as const) {
    it(`is refused to ${caller}`, async () => {
      const response = await send(byHand, await authenticate());

      assert.equal(response.status, 403);
      assert.deepEqual(response.body, { error: "You are not authorized to perform this action." });
      await assertNothingFetched();
    });
  }
});

describe("fetching by schedule", () => {
  it("is open only to the scheduler's identity", async (t) => {
    for (const token of [
      null,
      await authenticateAs("ADMIN"),
      await signIdentity(storageEvents),
      await signIdentity({ ...scheduler, audience: storageEvents.audience }),
      await signIdentity({ ...scheduler, serviceAccountEmail: storageEvents.serviceAccountEmail }),
    ]) {
      assert.equal((await send(scheduled, token)).status, 401);
    }

    await assertNothingFetched();

    muteWarnings(t);
    const response = await send(scheduled, await signIdentity(scheduler));

    assert.equal(response.status, 200, response.text);
    assert.equal(await prisma.callRecord.count(), 1);
  });

  it("doesn't open the storage event to the scheduler", async () => {
    const response = await send(storageEvent, await signIdentity(scheduler));

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: "Invalid or expired Eventarc identity token." });
  });

  it("alone answers 503 while the scheduler isn't set up", async (t) => {
    muteWarnings(t);

    for (const caller of [
      { ...scheduler, audience: null },
      { ...scheduler, serviceAccountEmail: null },
    ]) {
      setCallers({ "Cloud Scheduler": caller });
      const response = await send(scheduled, await signIdentity(scheduler));

      assert.equal(response.status, 503);
      assert.deepEqual(response.body, notSetUp);
    }

    await assertNothingFetched();
    assert.equal((await send(byHand, await authenticateAs("MANAGER"))).status, 200);
  });

  // Without a token, so that Google is never asked.
  const { audience, serviceAccountEmail } = scheduler;
  const missingToken = { error: "Missing Cloud Scheduler identity token." };

  for (const [present, recordingFetchAudience, recordingFetchServiceAccountEmail, status, body] of [
    ["only the storage event's settings", null, null, 503, notSetUp],
    ["the audience but no account", audience, null, 503, notSetUp],
    ["the account but no audience", null, serviceAccountEmail, 503, notSetUp],
    ["both settings of the scheduler", audience, serviceAccountEmail, 401, missingToken],
  ] as const) {
    it(`answers ${status} when the server has ${present}`, async (t) => {
      resetGoogleIdentityForTesting();
      changeSettings(t, {
        callRecordEventarcAudience: storageEvents.audience,
        callRecordEventarcServiceAccountEmail: storageEvents.serviceAccountEmail,
        recordingFetchAudience,
        recordingFetchServiceAccountEmail,
      });

      const response = await send(scheduled, null);

      assert.equal(response.status, status);
      assert.deepEqual(response.body, body);
      await assertNothingFetched();
    });
  }
});

for (const { path, timeLimit, authenticate } of callers) {
  describe(`POST ${path}`, () => {
    it("answers with the counts of the run", async (t) => {
      muteWarnings(t);
      const token = await authenticate();
      const counts = { created: 1, alreadyImported: 0, skipped: 1, failed: 0, isListRead: true, isComplete: true };

      const first = await send(path, token);
      assert.equal(first.status, 200, first.text);
      assert.deepEqual(first.body, { fetch: counts });

      const second = await send(path, token);
      assert.deepEqual(second.body, { fetch: { ...counts, created: 0, alreadyImported: 1 } });
    });

    it("looks back 7 days, but not before the first day to fetch", async (t) => {
      muteWarnings(t);
      const token = await authenticate();
      const dayMs = 24 * 60 * 60_000;
      const startedAt = Date.now();
      const fetchFrom = new Date(startedAt - 2 * dayMs);

      await send(path, token);
      setRecordingFetchForTesting({ source, store: new MemoryStore(), fetchFrom });
      await send(path, token);

      const [regular, limited] = ranges;
      assert.ok(regular!.before.getTime() >= startedAt && regular!.before.getTime() <= Date.now());
      assert.equal(regular!.before.getTime() - regular!.from.getTime(), 7 * dayMs);
      assert.deepEqual(limited!.from, fetchFrom);
    });

    it(`stops after ${timeLimit / 1_000} seconds`, async (t) => {
      const token = await authenticate();
      const limits: number[] = [];
      t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
        limits.push(milliseconds);
        return AbortSignal.abort();
      });

      const response = await send(path, token);

      assert.deepEqual(limits, [timeLimit]);
      assert.equal(response.status, 200, response.text);
      assert.equal(response.body.fetch.isListRead, true);
      assert.equal(response.body.fetch.isComplete, false);
      assert.equal(await prisma.callRecord.count(), 0);
    });

    it("answers 502 when Plivo fails", async (t) => {
      t.mock.method(console, "error", () => undefined);
      source.listOwnNumbers = () => Promise.reject(new RecordingSourceError(500));

      const response = await send(path, await authenticate());

      assert.equal(response.status, 502);
      assert.deepEqual(response.body, { error: "Plivo could not be reached." });
    });

    it("answers 503 without Plivo settings, but only to someone who may fetch", async (t) => {
      usePlivoSettings(t, null);

      const response = await send(path, await authenticate());

      assert.equal(response.status, 503);
      assert.deepEqual(response.body, notSetUp);
      assert.equal((await send(path, null)).status, 401);
    });
  });
}

describe("the source of the recordings", () => {
  it("is Plivo with the server's settings", async (t) => {
    const fetchFrom = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 60 * 60_000);
    usePlivoSettings(t, { authId: "MADE-UP-ID", authToken: "made-up-token", fetchFrom });
    const asked: { url: URL; authorization: string | null }[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL, { headers }: RequestInit) => {
      asked.push({ url, authorization: new Headers(headers).get("authorization") });
      return Response.json({ meta: { total_count: 0 }, objects: [] });
    });

    const response = await send(byHand, await authenticateAs("MANAGER"));

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(
      asked.map(({ url }) => url.origin + url.pathname),
      [
        "https://api.plivo.com/v1/Account/MADE-UP-ID/Number/",
        "https://api.plivo.com/v1/Account/MADE-UP-ID/Recording/",
      ],
    );
    assert.equal(
      asked[1]!.url.searchParams.get("add_time__gte"),
      fetchFrom.toISOString().slice(0, 19).replace("T", " "),
    );
    const authorization = `Basic ${Buffer.from("MADE-UP-ID:made-up-token").toString("base64")}`;
    assert.ok(asked.every((request) => request.authorization === authorization));
  });

  it("can be replaced only in tests", (t) => {
    const { NODE_ENV } = process.env;
    t.after(() => (process.env.NODE_ENV = NODE_ENV));
    process.env.NODE_ENV = "production";

    assert.throws(
      () => setRecordingFetchForTesting({ source, store: new MemoryStore(), fetchFrom: new Date(0) }),
      /NODE_ENV=test/,
    );
  });
});
