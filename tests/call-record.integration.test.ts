import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { generateKeyPair, SignJWT, jwtVerify } from "jose";

import { fileBucketName } from "../src/config/storage.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetGoogleIdentityForTesting,
  setGoogleIdentityForTesting,
} from "../src/auth/google-identity.middleware.js";
import {
  importFinalizedCallRecord,
  resetCallRecordStorageForTesting,
  setCallRecordStorageForTesting,
} from "../src/call-record/call-record.service.js";
import {
  GoogleCloudCallRecordStorage,
  type CallRecordStorage,
  type CallRecordingObject,
} from "../src/call-record/call-record-storage.js";
import {
  addCalendarDays,
  callRecordTimeZone,
  callRecordUtcOffsetMilliseconds,
  formatCalendarDate,
  getCalendarDateInTimeZone,
  getStartOfCalendarDateAtUtcOffset,
  importFinalizedCallRecording,
  type CalendarDate,
} from "../src/call-record/call-record-sync.js";
import { toRecordingObject } from "../src/recording-fetch/recording-object.js";
import { connectToFakeGoogleStorage, startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

class FakeCallRecordStorage implements CallRecordStorage {
  constructor(private readonly objectsByPrefix: Map<string, CallRecordingObject[]>) {}

  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    for (const object of this.objectsByPrefix.get(prefix) ?? []) {
      yield object;
    }
  }
}

class FailingCallRecordStorage implements CallRecordStorage {
  async *listObjects(): AsyncIterable<CallRecordingObject> {
    throw new Error("Firebase is unavailable");
  }
}

const createImportedObject = ({
  date,
  callId,
  direction = "incoming",
  callerNumber = "9876543210",
  receiverNumber = "9123456780",
  extension = "mp3",
  timeCreated = new Date(
    getStartOfCalendarDateAtUtcOffset(
      date,
      callRecordUtcOffsetMilliseconds,
    ).getTime() + 60_000,
  ),
  recordedAt = null,
  durationMs = null,
}: {
  date: CalendarDate;
  callId: string;
  direction?: "incoming" | "outgoing";
  callerNumber?: string;
  receiverNumber?: string;
  extension?: string;
  timeCreated?: Date | null;
  recordedAt?: string | null;
  durationMs?: number | null;
}): CallRecordingObject & { path: string } => ({
  path: `call-recordings/${direction}/${formatCalendarDate(date).replaceAll("-", "/")}/${callId}__${callerNumber}__${receiverNumber}.${extension}`,
  timeCreated,
  recordedAt,
  durationMs,
});

const prefixFor = (date: CalendarDate, direction: "incoming" | "outgoing" = "incoming") =>
  `call-recordings/${direction}/${formatCalendarDate(date).replaceAll("-", "/")}/`;

const eventarcAudience =
  "https://example.run.app/call-records/events/storage-finalized";
const eventarcServiceAccountEmail =
  "eventarc-call-records@example-project.iam.gserviceaccount.com";
const eventarcCaller = {
  audience: eventarcAudience,
  serviceAccountEmail: eventarcServiceAccountEmail,
};
const googleIssuer = "https://accounts.google.com";

const configureEventarcTestIdentity = async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");

  setGoogleIdentityForTesting({
    callers: { Eventarc: eventarcCaller },
    verify: async (token, audience) => {
      const { payload } = await jwtVerify(token, publicKey, {
        audience,
        issuer: ["https://accounts.google.com", "accounts.google.com"],
      });

      return {
        email: payload.email,
        email_verified: payload.email_verified,
      };
    },
  });

  return ({
    audience = eventarcAudience,
    email = eventarcServiceAccountEmail,
    emailVerified = true,
  }: {
    audience?: string;
    email?: string;
    emailVerified?: boolean;
  } = {}) =>
    new SignJWT({ email, email_verified: emailVerified })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(googleIssuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
};

/** The labels on the file, which are always text. */
const labelsOf = ({ recordedAt, durationMs }: CallRecordingObject): Record<string, string> => ({
  ...(recordedAt === null ? {} : { recordedAt }),
  ...(durationMs === null ? {} : { durationMs: String(durationMs) }),
});

const sendStorageFinalizedEvent = (
  token: string,
  object: CallRecordingObject,
  eventType = "google.cloud.storage.object.v1.finalized",
  labels = labelsOf(object),
) =>
  api
    .post("/call-records/events/storage-finalized")
    .set("Authorization", `Bearer ${token}`)
    .set("ce-id", crypto.randomUUID())
    .set("ce-type", eventType)
    .send({
      bucket: fileBucketName,
      name: object.path,
      timeCreated: object.timeCreated?.toISOString(),
      ...(Object.keys(labels).length === 0 ? {} : { metadata: labels }),
    });

const serializeCapturedLogs = (logs: unknown[][]): string =>
  logs
    .flatMap((values) => values)
    .map((value) => {
      if (value instanceof Error) {
        return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
      }

      return typeof value === "string" ? value : JSON.stringify(value);
    })
    .join("\n");

const setStorageObjects = (objects: CallRecordingObject[]) => {
  const byPrefix = new Map<string, CallRecordingObject[]>();

  for (const object of objects) {
    const prefix =
      object.path === null
        ? prefixFor(getCalendarDateInTimeZone(callRecordTimeZone, object.timeCreated ?? new Date()))
        : object.path.slice(0, object.path.lastIndexOf("/") + 1);
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), object]);
  }

  setCallRecordStorageForTesting(new FakeCallRecordStorage(byPrefix));
};

const createCallRecordRecord = async ({
  id = crypto.randomUUID(),
  callerNumber,
  receiverNumber,
  occurredAt,
  customerInteractionId,
  fileId,
}: {
  id?: string;
  callerNumber: string;
  receiverNumber: string;
  occurredAt: Date;
  customerInteractionId?: string;
  fileId?: string;
}) =>
  prisma.callRecord.create({
    data: { id, callerNumber, receiverNumber, occurredAt, customerInteractionId, fileId },
  });

setupIntegrationTestLifecycle();

after(() => {
  resetCallRecordStorageForTesting();
  resetGoogleIdentityForTesting();
});

afterEach(() => {
  resetGoogleIdentityForTesting();
});

describe("call record routes", () => {
  it("requires authentication for sync", async () => {
    const response = await api.post("/call-records/sync").send({
      fromDate: formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone)),
    });

    assert.equal(response.status, 401);
  });

  it("does not expose the removed manual create route", async () => {
    const accessToken = await registerAndAuthenticate();
    const response = await api.post("/call-records").set("Authorization", `Bearer ${accessToken}`).send({});

    assert.equal(response.status, 404);
  });

  it("validates strict, bounded sync dates", async () => {
    const accessToken = await registerAndAuthenticate();
    const invalidShape = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: "2026-7-1" });
    const future = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: "2999-01-01" });
    const whitespace = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: " 2026-07-01 " });
    const trailingNewline = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: "2026-07-01\n" });
    const old = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: "2000-01-01" });

    assert.equal(invalidShape.status, 400);
    assert.equal(future.status, 400);
    assert.equal(whitespace.status, 400);
    assert.equal(trailingNewline.status, 400);
    assert.equal(old.status, 400);
  });

  it("imports a linked phone interaction atomically and normalizes extensions", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({ date: today, callId: "opaque_call_42", extension: "WAV" });
    setStorageObjects([object]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { scanned: 1, created: 1, alreadyImported: 0, skipped: 0 });

    const record = await prisma.callRecord.findUnique({
      where: { id: "opaque_call_42" },
      include: {
        file: true,
        customerInteraction: {
          include: {
            eventBookings: true,
          },
        },
      },
    });
    assert.ok(record);
    assert.equal(record.occurredAt.toISOString(), object.timeCreated!.toISOString());
    assert.equal(record.file?.gcsPath, object.path);
    assert.equal(record.file?.originalName, object.path.slice(object.path.lastIndexOf("/") + 1));
    assert.equal(record.file?.extension, "wav");
    assert.equal(record.file?.eventBookingId, null);
    assert.equal(record.customerInteraction?.interactionType, "PHONE_IN");
    assert.equal(record.customerInteraction?.occurredAt.toISOString(), object.timeCreated!.toISOString());
    assert.equal(record.customerInteraction?.ignoredOn, null);
    assert.deepEqual(record.customerInteraction?.eventBookings, []);
  });

  it("imports a finalized storage object without scanning the bucket", async () => {
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({ date: today, callId: "eventarc-call" });

    const outcome = await importFinalizedCallRecord(object);

    assert.deepEqual(outcome.result, {
      scanned: 1,
      created: 1,
      alreadyImported: 0,
      skipped: 0,
    });
    assert.equal(outcome.timings.transaction.count, 1);
    assert.equal(outcome.timings.callRecordInsert.count, 1);
    assert.ok(outcome.durationMs >= 0);
    assert.ok(await prisma.callRecord.findUnique({ where: { id: "eventarc-call" } }));
  });

  for (const { direction, from, to, interactionType } of [
    { direction: "incoming", from: "9876500001", to: "9876500002", interactionType: "PHONE_IN" },
    { direction: "outgoing", from: "9876500002", to: "9876500001", interactionType: "PHONE_OUT" },
  ]) {
    it(`imports the file made for an ${direction} recording of the phone provider`, async () => {
      const startedAt = new Date("2026-12-29T23:50:00+05:30");
      const object = toRecordingObject(
        {
          id: "0f3b1c2d-1111-4222-8333-444455556666",
          callId: null,
          from: `91${from}`,
          to: `91${to}`,
          format: "mp3",
          startedAt,
          durationMs: 75_250,
          audioUrl: "https://media.plivo.com/recording.mp3",
        },
        new Set(["9876500002"]),
      );
      assert.ok("path" in object);

      const { result } = await importFinalizedCallRecording({
        path: object.path,
        timeCreated: new Date("2026-12-30T08:00:00+05:30"),
        recordedAt: object.recordedAt.toISOString(),
        durationMs: object.durationMs,
      });

      assert.deepEqual(result, { scanned: 1, created: 1, alreadyImported: 0, skipped: 0 });
      const record = await prisma.callRecord.findUniqueOrThrow({
        where: { id: object.callId },
        include: { customerInteraction: true, file: true },
      });
      assert.equal(record.callerNumber, from);
      assert.equal(record.receiverNumber, to);
      assert.deepEqual(record.occurredAt, startedAt);
      assert.equal(record.durationMs, 75_250);
      assert.equal(record.file?.gcsPath, object.path);
      assert.equal(record.customerInteraction?.interactionType, interactionType);
    });
  }

  it("authenticates and imports a valid HTTP CloudEvent without logging its phone numbers", async () => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const token = await signIdentityToken();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({
      date: today,
      callId: "eventarc-http-call",
      callerNumber: "9988776655",
      receiverNumber: "8877665544",
    });
    const infoLogs: unknown[][] = [];
    const originalInfo = console.info;
    console.info = (...values: unknown[]) => {
      infoLogs.push(values);
    };

    let response;
    try {
      response = await sendStorageFinalizedEvent(token, object);
    } finally {
      console.info = originalInfo;
    }

    assert.equal(response.status, 204);
    assert.ok(
      await prisma.callRecord.findUnique({ where: { id: "eventarc-http-call" } }),
    );

    const processedLog = infoLogs.find(
      ([message]) =>
        message === "[call-records/eventarc] finalized object processed",
    );
    assert.ok(processedLog);
    assert.equal(typeof processedLog[1], "string");
    const logDetails = JSON.parse(processedLog[1] as string) as {
      objectId: string;
      timings: {
        authMs: number;
        eventParsingMs: number;
        importMs: number;
        import: { transaction: { count: number } };
      };
    };
    const serializedLog = processedLog[1] as string;
    assert.equal(serializedLog.includes("9988776655"), false);
    assert.equal(serializedLog.includes("8877665544"), false);
    assert.match(logDetails.objectId, /^[a-f0-9]{16}$/);
    assert.ok(logDetails.timings.authMs >= 0);
    assert.ok(logDetails.timings.eventParsingMs >= 0);
    assert.ok(logDetails.timings.importMs >= 0);
    assert.equal(logDetails.timings.import.transaction.count, 1);
  });

  it("redacts object-derived identifiers when a finalized recording is skipped", async () => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const token = await signIdentityToken();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const sensitiveCallId = "private-call-9988776655";
    const object = createImportedObject({
      date: today,
      callId: sensitiveCallId,
      callerNumber: "9988776655",
      receiverNumber: "8877665544",
    });
    await createCallRecordRecord({
      id: sensitiveCallId,
      callerNumber: "9000000001",
      receiverNumber: "9000000002",
      occurredAt: object.timeCreated!,
    });
    const warningLogs: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...values: unknown[]) => {
      warningLogs.push(values);
    };

    let response;
    try {
      response = await sendStorageFinalizedEvent(token, object);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(response.status, 204);
    assert.ok(warningLogs.length > 0);
    const serializedLogs = serializeCapturedLogs(warningLogs);
    assert.equal(serializedLogs.includes(sensitiveCallId), false);
    assert.equal(serializedLogs.includes("9988776655"), false);
    assert.equal(serializedLogs.includes("8877665544"), false);
  });

  it("rejects missing, wrongly addressed, and unauthorized Eventarc identities", async () => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({
      date: today,
      callId: "eventarc-invalid-identity",
    });
    const wrongAudienceToken = await signIdentityToken({
      audience: "https://wrong.example/events",
    });
    const wrongServiceAccountToken = await signIdentityToken({
      email: "other@example-project.iam.gserviceaccount.com",
    });

    const missing = await api
      .post("/call-records/events/storage-finalized")
      .set("ce-type", "google.cloud.storage.object.v1.finalized")
      .send({});
    const wrongAudience = await sendStorageFinalizedEvent(
      wrongAudienceToken,
      object,
    );
    const wrongServiceAccount = await sendStorageFinalizedEvent(
      wrongServiceAccountToken,
      object,
    );

    assert.equal(missing.status, 401);
    assert.equal(wrongAudience.status, 401);
    assert.equal(wrongServiceAccount.status, 401);
    assert.equal(
      await prisma.callRecord.findUnique({
        where: { id: "eventarc-invalid-identity" },
      }),
      null,
    );
  });

  it("answers a refused storage event with Eventarc's own messages", async () => {
    const send = (authorization?: string) => {
      const request = api.post("/call-records/events/storage-finalized");
      return authorization === undefined ? request : request.set("Authorization", authorization);
    };
    const answers = [await send()];
    const signIdentityToken = await configureEventarcTestIdentity();
    answers.push(
      await send(),
      await send("Basic abc"),
      await send("Bearer abc"),
      await send(`Bearer ${await signIdentityToken({ emailVerified: false })}`),
    );

    assert.deepEqual(
      answers.map(({ status, body }) => [status, body.error]),
      [
        [503, "Call-record Eventarc ingestion is not configured."],
        [401, "Missing Eventarc identity token."],
        [401, "Invalid Eventarc identity token."],
        [401, "Invalid or expired Eventarc identity token."],
        [401, "Invalid Eventarc identity token."],
      ],
    );
  });

  it("logs how long checking Eventarc's identity took", async (context) => {
    setGoogleIdentityForTesting({
      callers: { Eventarc: eventarcCaller },
      verify: async () => {
        await setTimeout(50);
        return { email: eventarcServiceAccountEmail, email_verified: true };
      },
    });
    const info = context.mock.method(console, "info", () => {});

    const response = await sendStorageFinalizedEvent("any", {
      path: "somewhere-else/file.txt",
      timeCreated: new Date(),
      recordedAt: null,
      durationMs: null,
    });

    assert.equal(response.status, 204);
    const log = info.mock.calls
      .map((call): unknown[] => call.arguments)
      .find(([message]) => message === "[call-records/eventarc] finalized object ignored");
    const { timings } = JSON.parse(String(log?.[1])) as { timings: { totalMs: number; authMs: number } };
    // Timers may fire a moment early.
    assert.ok(timings.authMs >= 45, String(timings.authMs));
    assert.ok(timings.totalMs >= timings.authMs);
  });

  it("validates the CloudEvent envelope after authenticating Eventarc", async () => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const token = await signIdentityToken();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({
      date: today,
      callId: "eventarc-invalid-envelope",
    });

    const response = await sendStorageFinalizedEvent(
      token,
      object,
      "google.cloud.storage.object.v1.deleted",
    );

    assert.equal(response.status, 400);
    assert.equal(
      await prisma.callRecord.findUnique({
        where: { id: "eventarc-invalid-envelope" },
      }),
      null,
    );
  });

  it("propagates finalized-object persistence failures so Eventarc can retry", async () => {
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({ date: today, callId: "eventarc-db-failure" });
    const originalTransaction = prisma.$transaction;

    Object.defineProperty(prisma, "$transaction", {
      configurable: true,
      value: async () => {
        throw new Error("database unavailable");
      },
    });

    try {
      await assert.rejects(importFinalizedCallRecord(object), /database unavailable/);
    } finally {
      Object.defineProperty(prisma, "$transaction", {
        configurable: true,
        value: originalTransaction,
      });
    }
  });

  it("returns 500 for a signed finalized event when persistence fails without logging object data", async () => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const token = await signIdentityToken();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const sensitiveCallId = "eventarc-private-failure";
    const object = createImportedObject({
      date: today,
      callId: sensitiveCallId,
      callerNumber: "9988776655",
      receiverNumber: "8877665544",
    });
    const originalTransaction = prisma.$transaction;
    const errorLogs: unknown[][] = [];
    const originalError = console.error;

    Object.defineProperty(prisma, "$transaction", {
      configurable: true,
      value: async () => {
        throw new Error(`database rejected ${object.path}`);
      },
    });
    console.error = (...values: unknown[]) => {
      errorLogs.push(values);
    };

    let response;
    try {
      response = await sendStorageFinalizedEvent(token, object).set(
        "x-cloud-trace-context",
        "0123456789abcdef0123456789abcdef/123;o=1",
      );
    } finally {
      console.error = originalError;
      Object.defineProperty(prisma, "$transaction", {
        configurable: true,
        value: originalTransaction,
      });
    }

    assert.equal(response.status, 500);
    assert.equal(response.body.error, "Internal server error.");
    assert.ok(errorLogs.length >= 2);
    const serializedLogs = serializeCapturedLogs(errorLogs);
    assert.equal(serializedLogs.includes(sensitiveCallId), false);
    assert.equal(serializedLogs.includes("9988776655"), false);
    assert.equal(serializedLogs.includes("8877665544"), false);
    assert.equal(serializedLogs.includes(object.path!), false);

    assert.ok(errorLogs.some(([message]) => message === "[call-records] import failed"));

    const globalLog = errorLogs.find(
      ([message]) => message === "[http] unhandled request error",
    );
    assert.ok(globalLog);
    assert.equal(typeof globalLog[1], "string");
    const globalDetails = JSON.parse(globalLog[1] as string) as {
      requestId: string;
      traceId: string | null;
      method: string;
      route: string;
      errorClass: string;
      errorCode: string;
      fingerprint: string;
    };
    assert.equal(response.headers["x-request-id"], globalDetails.requestId);
    assert.match(globalDetails.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(
      globalDetails.traceId,
      "0123456789abcdef0123456789abcdef",
    );
    assert.equal(globalDetails.method, "POST");
    assert.equal(globalDetails.route, "/events/storage-finalized");
    assert.equal(globalDetails.errorClass, "Error");
    assert.equal(globalDetails.errorCode, "unclassified");
    assert.match(globalDetails.fingerprint, /^[a-f0-9]{16}$/);
  });

  it("imports incoming and outgoing recordings with their matching interaction types", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const incoming = createImportedObject({ date: today, callId: "incoming-call" });
    const outgoing = createImportedObject({
      date: today,
      callId: "outgoing-call",
      direction: "outgoing",
    });
    setStorageObjects([incoming, outgoing]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { scanned: 2, created: 2, alreadyImported: 0, skipped: 0 });

    const records = await prisma.callRecord.findMany({
      where: {
        id: {
          in: ["incoming-call", "outgoing-call"],
        },
      },
      select: {
        id: true,
        customerInteraction: {
          select: {
            interactionType: true,
          },
        },
      },
    });

    assert.deepEqual(
      Object.fromEntries(
        records.map((record) => [record.id, record.customerInteraction?.interactionType]),
      ),
      {
        "incoming-call": "PHONE_IN",
        "outgoing-call": "PHONE_OUT",
      },
    );
  });

  it("skips object paths with trailing text", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const validObject = createImportedObject({ date: today, callId: "trailing-text" });
    const object = {
      ...validObject,
      path: `${validObject.path}\n`,
    };
    setStorageObjects([object]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.deepEqual(response.body, { scanned: 1, created: 0, alreadyImported: 0, skipped: 1 });
  });

  it("is idempotent and skips malformed, metadata-less, and conflicting objects", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const valid = createImportedObject({ date: today, callId: "same-id" });
    const malformed = {
      ...createImportedObject({ date: today, callId: "broken" }),
      path: `${prefixFor(today)}not-a-call-recording.mp3`,
    };
    const missingMetadata = createImportedObject({ date: today, callId: "no-time", timeCreated: null });
    const missingName: CallRecordingObject = {
      path: null,
      timeCreated: new Date(
        getStartOfCalendarDateAtUtcOffset(
          today,
          callRecordUtcOffsetMilliseconds,
        ).getTime() + 120_000,
      ),
      recordedAt: null,
      durationMs: null,
    };
    setStorageObjects([valid, malformed, missingMetadata, missingName]);

    const first = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });
    const second = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.deepEqual(first.body, { scanned: 4, created: 1, alreadyImported: 0, skipped: 3 });
    assert.deepEqual(second.body, { scanned: 4, created: 0, alreadyImported: 1, skipped: 3 });
    assert.equal(await prisma.customerInteraction.count(), 1);
  });

  it("skips source-id and File-only collisions without mutation", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const sourceIdCollision = createImportedObject({ date: today, callId: "same-id" });
    const existingPathCollision = createImportedObject({ date: today, callId: "file-only" });
    const existingFile = await prisma.file.create({
      data: { gcsPath: existingPathCollision.path, extension: "mp3", originalName: "external.mp3" },
    });
    await createCallRecordRecord({
      id: "same-id",
      callerNumber: "9000000000",
      receiverNumber: "9111111111",
      occurredAt: new Date(),
    });
    setStorageObjects([sourceIdCollision, existingPathCollision]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.deepEqual(response.body, { scanned: 2, created: 0, alreadyImported: 0, skipped: 2 });
    assert.equal((await prisma.file.findUnique({ where: { id: existingFile.id } }))?.originalName, "external.mp3");
  });

  it("returns 502 for Firebase provider failures", async () => {
    const accessToken = await registerAndAuthenticate();
    setCallRecordStorageForTesting(new FailingCallRecordStorage());

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone)) });

    assert.equal(response.status, 502);
  });

  it("lists calls by occurredAt then id with a stable cursor", async () => {
    const accessToken = await registerAndAuthenticate();
    const occurredAt = new Date("2026-07-20T10:00:00.000Z");
    await createCallRecordRecord({ id: "a", callerNumber: "9000000001", receiverNumber: "9111111111", occurredAt });
    const second = await createCallRecordRecord({ id: "b", callerNumber: "9000000002", receiverNumber: "9222222222", occurredAt });
    const newest = await createCallRecordRecord({
      id: "c",
      callerNumber: "9000000003",
      receiverNumber: "9333333333",
      occurredAt: new Date("2026-07-20T11:00:00.000Z"),
    });

    const firstPage = await api.get("/call-records").query({ limit: "1" }).set("Authorization", `Bearer ${accessToken}`);
    const secondPage = await api
      .get("/call-records")
      .query({ limit: "2", cursor: firstPage.body.pageInfo.nextCursor })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstPage.body.callRecords[0].id, newest.id);
    assert.deepEqual(secondPage.body.callRecords.map((record: { id: string }) => record.id), [second.id, "a"]);
    assert.equal(typeof firstPage.body.callRecords[0].occurredAt, "string");
    assert.equal(firstPage.body.callRecords[0].customerInteractionId, null);
    assert.equal(firstPage.body.callRecords[0].gcsPath, null);
  });

  it("filters calls by inclusive Asia/Kolkata occurred-at dates alongside phone number and cursors", async () => {
    const accessToken = await registerAndAuthenticate();
    await createCallRecordRecord({
      id: "before-range",
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-19T18:29:59.999Z"),
    });
    await createCallRecordRecord({
      id: "range-start",
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-19T18:30:00.000Z"),
    });
    await createCallRecordRecord({
      id: "range-middle",
      callerNumber: "9000000002",
      receiverNumber: "9222222222",
      occurredAt: new Date("2026-07-20T12:00:00.000Z"),
    });
    await createCallRecordRecord({
      id: "range-end",
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-20T18:29:59.999Z"),
    });
    await createCallRecordRecord({
      id: "after-range",
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-20T18:30:00.000Z"),
    });

    const firstPage = await api
      .get("/call-records")
      .query({ fromDate: "2026-07-20", toDate: "2026-07-20", limit: "1" })
      .set("Authorization", `Bearer ${accessToken}`);
    const secondPage = await api
      .get("/call-records")
      .query({
        fromDate: "2026-07-20",
        toDate: "2026-07-20",
        limit: "2",
        cursor: firstPage.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);
    const fromOnly = await api
      .get("/call-records")
      .query({ fromDate: "2026-07-21" })
      .set("Authorization", `Bearer ${accessToken}`);
    const toOnly = await api
      .get("/call-records")
      .query({ toDate: "2026-07-19" })
      .set("Authorization", `Bearer ${accessToken}`);
    const phoneNumber = await api
      .get("/call-records")
      .query({ fromDate: "2026-07-20", toDate: "2026-07-20", phoneNumber: "9000000001" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.deepEqual(firstPage.body.callRecords.map((record: { id: string }) => record.id), ["range-end"]);
    assert.deepEqual(secondPage.body.callRecords.map((record: { id: string }) => record.id), ["range-middle", "range-start"]);
    assert.deepEqual(fromOnly.body.callRecords.map((record: { id: string }) => record.id), ["after-range"]);
    assert.deepEqual(toOnly.body.callRecords.map((record: { id: string }) => record.id), ["before-range"]);
    assert.deepEqual(phoneNumber.body.callRecords.map((record: { id: string }) => record.id), ["range-end", "range-start"]);
  });

  it("validates call-record list date filters", async () => {
    const accessToken = await registerAndAuthenticate();
    const malformedFromDate = await api
      .get("/call-records")
      .query({ fromDate: "2026-7-20" })
      .set("Authorization", `Bearer ${accessToken}`);
    const malformedToDate = await api
      .get("/call-records")
      .query({ toDate: "2026-07-20T00:00:00Z" })
      .set("Authorization", `Bearer ${accessToken}`);
    const reversedRange = await api
      .get("/call-records")
      .query({ fromDate: "2026-07-21", toDate: "2026-07-20" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(malformedFromDate.status, 400);
    assert.equal(malformedFromDate.body.error, "fromDate must be a valid date in YYYY-MM-DD format.");
    assert.equal(malformedToDate.status, 400);
    assert.equal(malformedToDate.body.error, "toDate must be a valid date in YYYY-MM-DD format.");
    assert.equal(reversedRange.status, 400);
    assert.equal(reversedRange.body.error, "fromDate must be less than or equal to toDate.");
  });

  it("returns the customer interaction ID for a call record", async () => {
    const accessToken = await registerAndAuthenticate();
    const customerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: "PHONE_IN",
        occurredAt: new Date("2026-07-20T10:00:00.000Z"),
      },
    });
    const callRecord = await createCallRecordRecord({
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-20T10:00:00.000Z"),
      customerInteractionId: customerInteraction.id,
    });

    const listResponse = await api.get("/call-records").set("Authorization", `Bearer ${accessToken}`);
    const getResponse = await api.get(`/call-records/${callRecord.id}`).set("Authorization", `Bearer ${accessToken}`);

    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.body.callRecords[0].customerInteractionId, customerInteraction.id);
    assert.equal(getResponse.status, 200);
    assert.equal(getResponse.body.callRecord.customerInteractionId, customerInteraction.id);
  });

  it("allows only one call record per customer interaction", async () => {
    const customerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: "PHONE_IN",
        occurredAt: new Date("2026-07-20T10:00:00.000Z"),
      },
    });
    const firstCallRecord = await createCallRecordRecord({
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-20T10:00:00.000Z"),
      customerInteractionId: customerInteraction.id,
    });

    await assert.rejects(
      createCallRecordRecord({
        callerNumber: "9000000002",
        receiverNumber: "9222222222",
        occurredAt: new Date("2026-07-20T10:01:00.000Z"),
        customerInteractionId: customerInteraction.id,
      }),
    );

    assert.equal(
      (await prisma.callRecord.findUnique({ where: { id: firstCallRecord.id } }))?.customerInteractionId,
      customerInteraction.id,
    );
  });

  it("returns the GCS path for a call recording", async () => {
    const accessToken = await registerAndAuthenticate();
    const file = await prisma.file.create({
      data: {
        gcsPath: "call-recordings/incoming/2026/07/20/recording.mp3",
        extension: "mp3",
      },
    });
    const callRecord = await createCallRecordRecord({
      callerNumber: "9000000001",
      receiverNumber: "9111111111",
      occurredAt: new Date("2026-07-20T10:00:00.000Z"),
      fileId: file.id,
    });

    const listResponse = await api.get("/call-records").set("Authorization", `Bearer ${accessToken}`);
    const getResponse = await api.get(`/call-records/${callRecord.id}`).set("Authorization", `Bearer ${accessToken}`);

    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.body.callRecords[0].gcsPath, file.gcsPath);
    assert.equal(getResponse.status, 200);
    assert.equal(getResponse.body.callRecord.gcsPath, file.gcsPath);
  });
});

describe("the time and the length of a call", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let google: FakeGoogleStorage;

  before(async () => {
    google = await startFakeGoogleStorage(0);
  });

  after(() => google.close());

  beforeEach(() => {
    google.reset();
    setCallRecordStorageForTesting(
      new GoogleCloudCallRecordStorage(connectToFakeGoogleStorage(google, privateKey)),
    );
  });

  afterEach(resetCallRecordStorageForTesting);

  const atIndiaTime = (date: CalendarDate, time: string): Date =>
    new Date(`${formatCalendarDate(date)}T${time}:00+05:30`);

  const importByEvent = async (object: CallRecordingObject & { path: string }, labels = labelsOf(object)) => {
    const signIdentityToken = await configureEventarcTestIdentity();
    const response = await sendStorageFinalizedEvent(await signIdentityToken(), object, undefined, labels);

    assert.equal(response.status, 204);
  };

  const syncFrom = async (
    fromDate: CalendarDate,
    object: CallRecordingObject & { path: string },
    labels = labelsOf(object),
  ) => {
    google.addObject(fileBucketName, object.path, {
      timeCreated: object.timeCreated!.toISOString(),
      metadata: labels,
    });
    const accessToken = await registerAndAuthenticate();
    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(fromDate) });

    assert.equal(response.status, 200);
    return response.body;
  };

  const getYesterday = () => addCalendarDays(getCalendarDateInTimeZone(callRecordTimeZone), -1);

  const waysIn = [
    {
      name: "the storage event",
      getCallDate: (): CalendarDate => ({ year: 2026, month: 12, day: 29 }),
      importRecording: importByEvent,
    },
    {
      name: "/sync",
      // /sync lists only up to today and refuses a fromDate more than a year ago.
      getCallDate: getYesterday,
      importRecording: async (object: CallRecordingObject & { path: string }, labels?: Record<string, string>) => {
        const { scanned } = await syncFrom(getYesterday(), object, labels);
        assert.equal(scanned, 1);
      },
    },
  ];

  for (const { name, getCallDate, importRecording } of waysIn) {
    describe(`through ${name}`, () => {
      const importAndRead = async (object: CallRecordingObject & { path: string }) => {
        const warnings: unknown[][] = [];
        const originalWarn = console.warn;
        console.warn = (...values: unknown[]) => {
          warnings.push(values);
        };

        try {
          await importRecording(object);
        } finally {
          console.warn = originalWarn;
        }

        const [callRecord, ...otherCallRecords] = await prisma.callRecord.findMany({
          include: { customerInteraction: true },
        });
        assert.equal(otherCallRecords.length, 0);

        return {
          callTime: callRecord?.occurredAt.toISOString() ?? null,
          interactionTime: callRecord?.customerInteraction?.occurredAt.toISOString() ?? null,
          skipReasons: warnings.map(([, details]) => JSON.parse(String(details)).reasonCode),
        };
      };

      for (const { label, length } of [
        { label: "75250", length: 75_250 },
        { label: undefined, length: null },
        { label: "", length: null },
        { label: "a minute", length: null },
        { label: "75250.5", length: null },
        { label: "0", length: null },
        { label: "-75250", length: null },
        { label: "99999999999", length: null },
      ]) {
        it(`has the length ${length} when the label for it is ${JSON.stringify(label)}`, async () => {
          const callDate = getCallDate();
          const object = createImportedObject({
            date: callDate,
            callId: "call-with-length",
            timeCreated: atIndiaTime(callDate, "08:00"),
          });
          await importRecording(object, label === undefined ? {} : { durationMs: label });

          const accessToken = await registerAndAuthenticate();
          const { body } = await api.get("/customer-interactions").set("Authorization", `Bearer ${accessToken}`);

          assert.deepEqual(
            body.customerInteractions.map((interaction: Record<string, unknown>) => [
              interaction.gcsPath,
              interaction.recordingDurationMs,
            ]),
            [[object.path, length]],
          );
        });
      }

      it("comes from the label of a recording that was stored the next morning", async () => {
        const callDate = getCallDate();
        const calledAt = atIndiaTime(callDate, "23:50").toISOString();

        assert.deepEqual(
          await importAndRead(
            createImportedObject({
              date: callDate,
              callId: "late-call",
              timeCreated: atIndiaTime(addCalendarDays(callDate, 1), "08:00"),
              recordedAt: calledAt,
            }),
          ),
          { callTime: calledAt, interactionTime: calledAt, skipReasons: [] },
        );
      });

      it("must be on the day of the folder", async () => {
        const callDate = getCallDate();
        const storedOn = addCalendarDays(callDate, 1);

        assert.deepEqual(
          await importAndRead(
            createImportedObject({
              date: storedOn,
              callId: "wrong-folder",
              timeCreated: atIndiaTime(storedOn, "08:00"),
              recordedAt: atIndiaTime(callDate, "23:50").toISOString(),
            }),
          ),
          { callTime: null, interactionTime: null, skipReasons: ["date_mismatch"] },
        );
      });

      it("is the storage time of a recording without the label", async () => {
        const storedOn = addCalendarDays(getCallDate(), 1);
        const storedAt = atIndiaTime(storedOn, "08:00");

        assert.deepEqual(
          await importAndRead(createImportedObject({ date: storedOn, callId: "no-label", timeCreated: storedAt })),
          { callTime: storedAt.toISOString(), interactionTime: storedAt.toISOString(), skipReasons: [] },
        );
      });

      it("must be on the day of the folder without the label too", async () => {
        const callDate = getCallDate();

        assert.deepEqual(
          await importAndRead(
            createImportedObject({
              date: callDate,
              callId: "no-label-wrong-folder",
              timeCreated: atIndiaTime(addCalendarDays(callDate, 1), "08:00"),
            }),
          ),
          { callTime: null, interactionTime: null, skipReasons: ["date_mismatch"] },
        );
      });

      for (const recordedAt of [
        "yesterday evening",
        "",
        "2026-12-29",
        "2026-12-29T23:50:00",
        "2026-02-30T23:50:00Z",
        "2026-12-29T25:50:00Z",
      ]) {
        it(`isn't guessed when the label is "${recordedAt}"`, async () => {
          const storedOn = addCalendarDays(getCallDate(), 1);

          assert.deepEqual(
            await importAndRead(
              createImportedObject({
                date: storedOn,
                callId: "unreadable-label",
                timeCreated: atIndiaTime(storedOn, "08:00"),
                recordedAt,
              }),
            ),
            { callTime: null, interactionTime: null, skipReasons: ["invalid_recorded_at"] },
          );
        });
      }
    });
  }

  it("is what /sync compares with fromDate", async () => {
    const yesterday = getYesterday();
    const dayBefore = addCalendarDays(yesterday, -1);

    assert.deepEqual(
      await syncFrom(
        yesterday,
        createImportedObject({
          date: yesterday,
          callId: "before-from-date",
          timeCreated: atIndiaTime(addCalendarDays(yesterday, 1), "08:00"),
          recordedAt: atIndiaTime(dayBefore, "23:50").toISOString(),
        }),
      ),
      { scanned: 0, created: 0, alreadyImported: 0, skipped: 0 },
    );
  });
});
