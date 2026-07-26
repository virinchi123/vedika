import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  resetCallRecordStorageForTesting,
  setCallRecordStorageForTesting,
} from "../src/call-record/call-record.service.js";
import type { CallRecordStorage, CallRecordingObject } from "../src/call-record/call-record-storage.js";
import {
  callRecordTimeZone,
  callRecordUtcOffsetMilliseconds,
  formatCalendarDate,
  getCalendarDateInTimeZone,
  getStartOfCalendarDateAtUtcOffset,
  type CalendarDate,
} from "../src/call-record/call-record-sync.js";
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
  callerNumber = "9876543210",
  receiverNumber = "9123456780",
  extension = "mp3",
  timeCreated = new Date(
    getStartOfCalendarDateAtUtcOffset(
      date,
      callRecordUtcOffsetMilliseconds,
    ).getTime() + 60_000,
  ),
}: {
  date: CalendarDate;
  callId: string;
  callerNumber?: string;
  receiverNumber?: string;
  extension?: string;
  timeCreated?: Date | null;
}): CallRecordingObject => ({
  path: `call-recordings/incoming/${formatCalendarDate(date).replaceAll("-", "/")}/${callId}__${callerNumber}__${receiverNumber}.${extension}`,
  timeCreated,
});

const prefixFor = (date: CalendarDate) =>
  `call-recordings/incoming/${formatCalendarDate(date).replaceAll("-", "/")}/`;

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
    assert.equal(record.customerInteraction?.ignored, false);
    assert.deepEqual(record.customerInteraction?.eventBookings, []);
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
