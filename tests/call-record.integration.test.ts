import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  resetCallRecordStorageForTesting,
  setCallRecordStorageForTesting,
} from "../src/call-record/call-record.service.js";
import type { CallRecordStorage, CallRecordingObject } from "../src/call-record/call-record-storage.js";
import {
  addCalendarDays,
  callRecordTimeZone,
  callRecordUtcOffsetMilliseconds,
  formatCalendarDate,
  getCalendarDateInTimeZone,
  getStartOfCalendarDateAtUtcOffset,
  resetBeforeCallRecordImportCreateHookForTesting,
  setBeforeCallRecordImportCreateHookForTesting,
  type CalendarDate,
} from "../src/call-record/call-record-sync.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

class FakeCallRecordStorage implements CallRecordStorage {
  readonly requestedPrefixes: string[] = [];

  constructor(private readonly objectsByPrefix: Map<string, CallRecordingObject[]>) {}

  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    this.requestedPrefixes.push(prefix);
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
}: {
  date: CalendarDate;
  callId: string;
  direction?: "incoming" | "outgoing";
  callerNumber?: string;
  receiverNumber?: string;
  extension?: string;
  timeCreated?: Date | null;
}): CallRecordingObject => ({
  path: `call-recordings/${direction}/${formatCalendarDate(date).replaceAll("-", "/")}/${callId}__${callerNumber}__${receiverNumber}.${extension}`,
  timeCreated,
});

const prefixFor = (
  date: CalendarDate,
  direction: "incoming" | "outgoing" = "incoming",
) => `call-recordings/${direction}/${formatCalendarDate(date).replaceAll("-", "/")}/`;

const setStorageObjects = (objects: CallRecordingObject[]) => {
  const byPrefix = new Map<string, CallRecordingObject[]>();

  for (const object of objects) {
    const prefix =
      object.path === null
        ? prefixFor(getCalendarDateInTimeZone(callRecordTimeZone, object.timeCreated ?? new Date()))
        : object.path.slice(0, object.path.lastIndexOf("/") + 1);
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), object]);
  }

  const storage = new FakeCallRecordStorage(byPrefix);
  setCallRecordStorageForTesting(storage);
  return storage;
};

type SyncCounts = {
  scanned: number;
  created: number;
  alreadyImported: number;
  skipped: number;
};

const assertSyncCounts = (body: Record<string, unknown>, expected: SyncCounts): void => {
  assert.deepEqual(
    {
      scanned: body.scanned,
      created: body.created,
      alreadyImported: body.alreadyImported,
      skipped: body.skipped,
    },
    expected,
  );
};

const createCallRecordRecord = async ({
  id = crypto.randomUUID(),
  callerNumber,
  receiverNumber,
  occurredAt,
  fileId = null,
  customerInteractionId = null,
}: {
  id?: string;
  callerNumber: string;
  receiverNumber: string;
  occurredAt?: Date;
  fileId?: string | null;
  customerInteractionId?: string | null;
}) => {
  return prisma.callRecord.create({
    data: {
      id,
      callerNumber,
      receiverNumber,
      occurredAt: occurredAt ?? new Date(),
      fileId,
      customerInteractionId,
    },
  });
};

const createCallRecordWithRecordingPath = async ({
  direction = "incoming",
  gcsPath,
}: {
  direction?: "incoming" | "outgoing";
  gcsPath?: string;
}) => {
  const id = crypto.randomUUID();
  const occurredAt = new Date("2026-07-20T10:00:00.000Z");
  const path =
    gcsPath ??
    `call-recordings/${direction}/2026/07/20/${id}__9876543210__9123456780.m4a`;
  const file = await prisma.file.create({
    data: {
      gcsPath: path,
      extension: "m4a",
      originalName: path.slice(path.lastIndexOf("/") + 1),
    },
  });
  const callRecord = await createCallRecordRecord({
    id,
    callerNumber: "9876543210",
    receiverNumber: "9123456780",
    occurredAt,
    fileId: file.id,
  });
  return { callRecord, file, occurredAt };
};

setupIntegrationTestLifecycle();

after(() => {
  resetCallRecordStorageForTesting();
  resetBeforeCallRecordImportCreateHookForTesting();
});

describe("call record routes", () => {
  it("requires authentication for sync", async () => {
    const response = await api.post("/call-records/sync").send({
      fromDate: formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone)),
    });

    assert.equal(response.status, 401);
  });

  it("requires authentication for list and get-by-id", async () => {
    const [listResponse, getResponse] = await Promise.all([
      api.get("/call-records"),
      api.get(`/call-records/${crypto.randomUUID()}`),
    ]);

    assert.equal(listResponse.status, 401);
    assert.equal(listResponse.body.error, "Invalid or missing access token.");
    assert.equal(getResponse.status, 401);
    assert.equal(getResponse.body.error, "Invalid or missing access token.");
  });

  it("does not expose the removed manual create route", async () => {
    const accessToken = await registerAndAuthenticate();
    const response = await api.post("/call-records").set("Authorization", `Bearer ${accessToken}`).send({});

    assert.equal(response.status, 404);
  });

  it("gets an imported call record by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const occurredAt = new Date("2026-04-12T10:00:00.000Z");
    const callRecord = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
      occurredAt,
    });

    const response = await api
      .get(`/call-records/${callRecord.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.callRecord.id, callRecord.id);
    assert.equal(response.body.callRecord.occurredAt, occurredAt.toISOString());
    assert.equal(response.body.callRecord.fileId, null);
    assert.equal(response.body.callRecord.customerInteractionId, null);
    assert.equal(response.body.callRecord.file, null);
  });

  it("returns 404 when an imported call record does not exist", async () => {
    const accessToken = await registerAndAuthenticate();
    const response = await api
      .get(`/call-records/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Call record not found.");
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
    const unsupportedField = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        fromDate: formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone)),
        toDate: formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone)),
      });

    assert.equal(invalidShape.status, 400);
    assert.equal(future.status, 400);
    assert.equal(whitespace.status, 400);
    assert.equal(trailingNewline.status, 400);
    assert.equal(old.status, 400);
    assert.equal(unsupportedField.status, 400);
    assert.equal(unsupportedField.body.error, "body contains unsupported field: toDate.");
  });

  it("imports valid objects atomically and normalizes extensions", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({ date: today, callId: "opaque_call_42", extension: "WAV" });
    setStorageObjects([object]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.equal(response.status, 200);
    assertSyncCounts(response.body, { scanned: 1, created: 1, alreadyImported: 0, skipped: 0 });
    assert.equal(response.body.callRecords.length, 1);
    assert.equal(response.body.callRecords[0].id, "opaque_call_42");
    assert.equal(response.body.callRecords[0].customerInteractionId, null);
    assert.deepEqual(response.body.callRecords[0].file, {
      id: response.body.callRecords[0].fileId,
      gcsPath: object.path,
      extension: "wav",
      originalName: object.path.slice(object.path.lastIndexOf("/") + 1),
    });

    const record = await prisma.callRecord.findUnique({ where: { id: "opaque_call_42" }, include: { file: true } });
    assert.ok(record);
    assert.equal(record.occurredAt.toISOString(), object.timeCreated!.toISOString());
    assert.equal(record.file?.gcsPath, object.path);
    assert.equal(record.file?.originalName, object.path.slice(object.path.lastIndexOf("/") + 1));
    assert.equal(record.file?.extension, "wav");
    assert.equal(record.file?.eventBookingId, null);
  });

  it("scans incoming and outgoing prefixes for every date and returns the full persisted range on retries", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const yesterday = addCalendarDays(today, -1);
    const yesterdayStart = getStartOfCalendarDateAtUtcOffset(
      yesterday,
      callRecordUtcOffsetMilliseconds,
    );
    const todayStart = getStartOfCalendarDateAtUtcOffset(
      today,
      callRecordUtcOffsetMilliseconds,
    );
    const incoming = createImportedObject({
      date: yesterday,
      callId: "incoming-yesterday",
      direction: "incoming",
      timeCreated: new Date(yesterdayStart.getTime() + 60_000),
    });
    const outgoing = createImportedObject({
      date: today,
      callId: "outgoing-today",
      direction: "outgoing",
      timeCreated: new Date(todayStart.getTime() + 60_000),
    });
    const storage = setStorageObjects([incoming, outgoing]);
    const persistedInRange = await createCallRecordRecord({
      id: "persisted-without-storage-scan",
      callerNumber: "9000000000",
      receiverNumber: "9111111111",
      occurredAt: new Date(todayStart.getTime() + 120_000),
    });
    await createCallRecordRecord({
      id: "before-requested-range",
      callerNumber: "9222222222",
      receiverNumber: "9333333333",
      occurredAt: new Date(yesterdayStart.getTime() - 1),
    });

    const first = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(yesterday) });
    const second = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(yesterday) });

    assertSyncCounts(first.body, { scanned: 2, created: 2, alreadyImported: 0, skipped: 0 });
    assertSyncCounts(second.body, { scanned: 2, created: 0, alreadyImported: 2, skipped: 0 });
    const expectedIds = [persistedInRange.id, "outgoing-today", "incoming-yesterday"];
    assert.deepEqual(
      first.body.callRecords.map((record: { id: string }) => record.id),
      expectedIds,
    );
    assert.deepEqual(
      second.body.callRecords.map((record: { id: string }) => record.id),
      expectedIds,
    );
    assert.equal(
      first.body.callRecords.find((record: { id: string }) => record.id === "outgoing-today").file.gcsPath,
      outgoing.path,
    );
    assert.deepEqual(storage.requestedPrefixes.slice(0, 4), [
      prefixFor(yesterday, "incoming"),
      prefixFor(yesterday, "outgoing"),
      prefixFor(today, "incoming"),
      prefixFor(today, "outgoing"),
    ]);
  });

  it("reclassifies a concurrent import conflict without duplicating records", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const object = createImportedObject({
      date: today,
      callId: "concurrent-import",
      direction: "incoming",
    });
    setStorageObjects([object]);

    let arrivals = 0;
    let releaseBothClassifications: () => void = () => undefined;
    const bothClassified = new Promise<void>((resolve) => {
      releaseBothClassifications = resolve;
    });
    setBeforeCallRecordImportCreateHookForTesting(async ({ callId }) => {
      if (callId !== "concurrent-import") return;
      arrivals += 1;
      if (arrivals === 2) releaseBothClassifications();
      await bothClassified;
    });

    const responses = await (async () => {
      try {
        return await Promise.all(
          Array.from({ length: 2 }, () =>
            api
              .post("/call-records/sync")
              .set("Authorization", `Bearer ${accessToken}`)
              .send({ fromDate: formatCalendarDate(today) }),
          ),
        );
      } finally {
        resetBeforeCallRecordImportCreateHookForTesting();
      }
    })();

    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.equal(
      responses.reduce((total, response) => total + response.body.created, 0),
      1,
    );
    assert.equal(
      responses.reduce((total, response) => total + response.body.alreadyImported, 0),
      1,
    );
    assert.deepEqual(
      responses.map((response) =>
        response.body.callRecords.map((record: { id: string }) => record.id),
      ),
      [["concurrent-import"], ["concurrent-import"]],
    );
    assert.equal(
      await prisma.callRecord.count({ where: { id: "concurrent-import" } }),
      1,
    );
    assert.equal(
      await prisma.file.count({ where: { gcsPath: object.path! } }),
      1,
    );
  });

  it("rejects storage paths outside the exact incoming/outgoing grammar", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const invalid = createImportedObject({ date: today, callId: "wrong-direction" });
    invalid.path = invalid.path!.replace("/incoming/", "/sideways/");
    const storage = new FakeCallRecordStorage(
      new Map([[prefixFor(today, "incoming"), [invalid]]]),
    );
    setCallRecordStorageForTesting(storage);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assertSyncCounts(response.body, { scanned: 1, created: 0, alreadyImported: 0, skipped: 1 });
    assert.deepEqual(response.body.callRecords, []);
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

    assertSyncCounts(response.body, { scanned: 1, created: 0, alreadyImported: 0, skipped: 1 });
  });

  it("skips call IDs that are blank, surrounded by whitespace, or URL dot segments", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    setStorageObjects([
      createImportedObject({ date: today, callId: " leading" }),
      createImportedObject({ date: today, callId: "trailing " }),
      createImportedObject({ date: today, callId: "   " }),
      createImportedObject({ date: today, callId: "." }),
      createImportedObject({ date: today, callId: ".." }),
    ]);

    const response = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });

    assert.equal(response.status, 200);
    assertSyncCounts(response.body, {
      scanned: 5,
      created: 0,
      alreadyImported: 0,
      skipped: 5,
    });
    assert.deepEqual(response.body.callRecords, []);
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

    assertSyncCounts(first.body, { scanned: 4, created: 1, alreadyImported: 0, skipped: 3 });
    assertSyncCounts(second.body, { scanned: 4, created: 0, alreadyImported: 1, skipped: 3 });
    assert.deepEqual(
      first.body.callRecords.map((record: { id: string }) => record.id),
      ["same-id"],
    );
    assert.deepEqual(
      second.body.callRecords.map((record: { id: string }) => record.id),
      ["same-id"],
    );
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

    assertSyncCounts(response.body, { scanned: 2, created: 0, alreadyImported: 0, skipped: 2 });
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

  it("tags a call after it is imported from Firebase", async () => {
    const accessToken = await registerAndAuthenticate();
    const today = getCalendarDateInTimeZone(callRecordTimeZone);
    const callId = `sync-tag-${crypto.randomUUID()}`;
    const object = createImportedObject({ date: today, callId });
    setStorageObjects([object]);

    const sync = await api
      .post("/call-records/sync")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ fromDate: formatCalendarDate(today) });
    const interaction = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_IN", occurredAt: new Date() },
    });
    const tag = await api
      .patch(`/call-records/${callId}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ customerInteractionId: interaction.id, expectedCustomerInteractionId: null });

    assert.equal(sync.status, 200);
    assertSyncCounts(sync.body, { scanned: 1, created: 1, alreadyImported: 0, skipped: 0 });
    assert.equal(tag.status, 200);
    assert.equal(tag.body.callRecord.id, callId);
    assert.equal(tag.body.callRecord.customerInteractionId, interaction.id);
    assert.equal(
      (await prisma.callRecord.findUnique({ where: { id: callId } }))?.customerInteractionId,
      interaction.id,
    );
  });

  it("atomically creates and claims a pathless interaction and replays the result", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord, file, occurredAt } = await createCallRecordWithRecordingPath({
      direction: "incoming",
    });

    const first = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });
    const retryAfterLostResponse = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });
    const retryFromCurrentState = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedCustomerInteractionId: first.body.customerInteraction.id,
      });

    assert.equal(first.status, 200);
    assert.equal(retryAfterLostResponse.status, 200);
    assert.equal(retryFromCurrentState.status, 200);
    assert.equal(first.body.callRecord.id, callRecord.id);
    assert.equal(first.body.callRecord.file.id, file.id);
    assert.equal(
      first.body.callRecord.customerInteractionId,
      first.body.customerInteraction.id,
    );
    assert.deepEqual(first.body.customerInteraction.callRecordIds, [callRecord.id]);
    assert.equal(first.body.customerInteraction.interactionType, "PHONE_IN");
    assert.equal(first.body.customerInteraction.occurredAt, occurredAt.toISOString());
    assert.equal(first.body.customerInteraction.ignored, false);
    assert.deepEqual(first.body.customerInteraction.eventBookingIds, []);
    assert.deepEqual(first.body.customerInteraction.linkedEventBookings, []);
    assert.equal(first.body.customerInteraction.voiceNoteId, null);
    assert.equal(first.body.customerInteraction.recordingFileId, null);
    assert.equal(first.body.customerInteraction.recordingGcsPath, null);
    assert.equal(
      retryAfterLostResponse.body.customerInteraction.id,
      first.body.customerInteraction.id,
    );
    assert.equal(
      retryFromCurrentState.body.customerInteraction.id,
      first.body.customerInteraction.id,
    );
    assert.equal(await prisma.customerInteraction.count(), 1);
  });

  it("derives a claimed outgoing interaction from the recording path", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord } = await createCallRecordWithRecordingPath({
      direction: "outgoing",
    });

    const response = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.interactionType, "PHONE_OUT");
    assert.deepEqual(response.body.customerInteraction.callRecordIds, [callRecord.id]);
  });

  it("creates only one interaction for concurrent call claims", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord } = await createCallRecordWithRecordingPath({});

    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        api
          .post(`/call-records/${callRecord.id}/customer-interaction`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({ expectedCustomerInteractionId: null }),
      ),
    );

    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200, 200, 200],
    );
    assert.equal(
      new Set(
        responses.map((response) => response.body.customerInteraction.id),
      ).size,
      1,
    );
    assert.equal(await prisma.customerInteraction.count(), 1);
  });

  it("keeps a claimed interaction durable across untag, retag, delete, and retry attempts", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord } = await createCallRecordWithRecordingPath({});
    const initial = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });
    assert.equal(initial.status, 200);

    const claimedInteractionId = initial.body.customerInteraction.id;
    const replacement = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_OUT", occurredAt: new Date() },
    });
    const untag = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        customerInteractionId: null,
        expectedCustomerInteractionId: claimedInteractionId,
      });
    const retag = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        customerInteractionId: replacement.id,
        expectedCustomerInteractionId: claimedInteractionId,
      });
    const deletion = await api
      .delete(`/customer-interactions/${claimedInteractionId}`)
      .set("Authorization", `Bearer ${accessToken}`);
    const retry = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });

    assert.equal(untag.status, 409);
    assert.equal(retag.status, 409);
    assert.equal(
      retag.body.error,
      "A claimed call record cannot be reassigned. Change its event-booking links instead.",
    );
    assert.equal(deletion.status, 409);
    assert.equal(
      deletion.body.error,
      "Cannot delete customer interaction while followups or call records reference it.",
    );
    assert.equal(retry.status, 200);
    assert.equal(retry.body.customerInteraction.id, claimedInteractionId);
    assert.equal(retry.body.callRecord.customerInteractionId, claimedInteractionId);
    assert.deepEqual(retry.body.customerInteraction.callRecordIds, [callRecord.id]);
    assert.equal(
      await prisma.customerInteraction.count({ where: { id: claimedInteractionId } }),
      1,
    );
  });

  it("rejects a stale non-null expected association when claiming", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord } = await createCallRecordWithRecordingPath({});
    const staleWhileUnlinked = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: crypto.randomUUID() });
    const initial = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: null });

    const stale = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedCustomerInteractionId: crypto.randomUUID() });

    assert.equal(staleWhileUnlinked.status, 409);
    assert.equal(initial.status, 200);
    assert.equal(stale.status, 409);
    assert.equal(
      stale.body.error,
      "Call record association changed. Reload and retry.",
    );
    assert.equal(await prisma.customerInteraction.count(), 1);
  });

  it("does not create an interaction for a missing or invalid recording direction", async () => {
    const accessToken = await registerAndAuthenticate();
    const missingFile = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
    });
    const { callRecord: invalidPath } = await createCallRecordWithRecordingPath({
      gcsPath: `call-recordings/sideways/2026/07/20/${crypto.randomUUID()}__9876543210__9123456780.m4a`,
    });

    const responses = await Promise.all(
      [missingFile.id, invalidPath.id].map((id) =>
        api
          .post(`/call-records/${id}/customer-interaction`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({ expectedCustomerInteractionId: null }),
      ),
    );

    assert.deepEqual(
      responses.map((response) => response.status),
      [409, 409],
    );
    for (const response of responses) {
      assert.equal(
        response.body.error,
        "Call record does not have a valid incoming or outgoing recording path.",
      );
    }
    assert.equal(await prisma.customerInteraction.count(), 0);
  });

  it("requires the nullable expected association when claiming a call", async () => {
    const accessToken = await registerAndAuthenticate();
    const { callRecord } = await createCallRecordWithRecordingPath({});

    const response = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({});
    const unsupportedField = await api
      .post(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedCustomerInteractionId: null,
        interactionType: "PHONE_IN",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedCustomerInteractionId is required.");
    assert.equal(unsupportedField.status, 400);
    assert.equal(
      unsupportedField.body.error,
      "body contains unsupported field: interactionType.",
    );
    assert.equal(await prisma.customerInteraction.count(), 0);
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
  });

  it("filters imported calls by caller and receiver number", async () => {
    const accessToken = await registerAndAuthenticate();
    const callerMatch = await createCallRecordRecord({
      callerNumber: "8000000001",
      receiverNumber: "9000000000",
    });
    const receiverMatch = await createCallRecordRecord({
      callerNumber: "8000000002",
      receiverNumber: "9000000001",
    });

    const [callerResponse, receiverResponse] = await Promise.all([
      api
        .get("/call-records")
        .query({ phoneNumber: "8000000001" })
        .set("Authorization", `Bearer ${accessToken}`),
      api
        .get("/call-records")
        .query({ phoneNumber: "9000000001" })
        .set("Authorization", `Bearer ${accessToken}`),
    ]);

    assert.equal(callerResponse.status, 200);
    assert.deepEqual(
      callerResponse.body.callRecords.map((record: { id: string }) => record.id),
      [callerMatch.id],
    );
    assert.equal(receiverResponse.status, 200);
    assert.deepEqual(
      receiverResponse.body.callRecords.map((record: { id: string }) => record.id),
      [receiverMatch.id],
    );
  });

  it("normalizes Indian phone-number filters", async () => {
    const accessToken = await registerAndAuthenticate();
    const matchingCallRecord = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9000000001",
    });
    await createCallRecordRecord({
      callerNumber: "9999999999",
      receiverNumber: "9000000002",
    });

    const response = await api
      .get("/call-records")
      .query({ phoneNumber: "+91 98765 43210" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.callRecords.map((record: { id: string }) => record.id),
      [matchingCallRecord.id],
    );
  });

  it("rejects invalid list pagination and filters", async () => {
    const accessToken = await registerAndAuthenticate();
    const interactionId = crypto.randomUUID();
    const requests = [
      api.get("/call-records").query({ limit: "0" }),
      api.get("/call-records").query({ cursor: "not-a-valid-cursor" }),
      api.get("/call-records").query({ phoneNumber: "12345" }),
      api.get("/call-records").query({ unlinkedOnly: "not-a-boolean" }),
      api.get("/call-records").query({ customerInteractionId: interactionId, unlinkedOnly: "true" }),
    ].map((request) => request.set("Authorization", `Bearer ${accessToken}`));

    const [invalidLimit, invalidCursor, invalidPhone, invalidUnlinkedOnly, conflictingLinks] =
      await Promise.all(requests);

    assert.equal(invalidLimit.status, 400);
    assert.equal(invalidLimit.body.error, "limit must be a positive integer.");
    assert.equal(invalidCursor.status, 400);
    assert.equal(invalidCursor.body.error, "cursor must be a valid cursor.");
    assert.equal(invalidPhone.status, 400);
    assert.equal(invalidPhone.body.error, "phoneNumber must be a valid Indian phone number.");
    assert.equal(invalidUnlinkedOnly.status, 400);
    assert.equal(invalidUnlinkedOnly.body.error, "unlinkedOnly must be a boolean.");
    assert.equal(conflictingLinks.status, 400);
    assert.equal(
      conflictingLinks.body.error,
      "customerInteractionId and unlinkedOnly cannot be used together.",
    );
  });

  it("filters call records by interaction or unlinked state", async () => {
    const accessToken = await registerAndAuthenticate();
    const interaction = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_IN", occurredAt: new Date() },
    });
    const linked = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
      occurredAt: new Date("2026-04-12T10:00:00.000Z"),
      customerInteractionId: interaction.id,
    });
    const unlinked = await createCallRecordRecord({
      callerNumber: "9876543211",
      receiverNumber: "9123456781",
      occurredAt: new Date("2026-04-13T10:00:00.000Z"),
    });

    const linkedResponse = await api
      .get("/call-records")
      .query({ customerInteractionId: interaction.id })
      .set("Authorization", `Bearer ${accessToken}`);
    const unlinkedResponse = await api
      .get("/call-records")
      .query({ unlinkedOnly: "true" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(linkedResponse.status, 200);
    assert.deepEqual(linkedResponse.body.callRecords.map((record: { id: string }) => record.id), [linked.id]);
    assert.equal(unlinkedResponse.status, 200);
    assert.deepEqual(unlinkedResponse.body.callRecords.map((record: { id: string }) => record.id), [unlinked.id]);
  });

  it("atomically tags, retags, and untags a call record", async () => {
    const accessToken = await registerAndAuthenticate();
    const first = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_IN", occurredAt: new Date() },
    });
    const second = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_OUT", occurredAt: new Date() },
    });
    const callRecord = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
      occurredAt: new Date("2026-04-12T10:00:00.000Z"),
    });

    const tag = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ customerInteractionId: first.id, expectedCustomerInteractionId: null });
    const retag = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ customerInteractionId: second.id, expectedCustomerInteractionId: first.id });
    const untag = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ customerInteractionId: null, expectedCustomerInteractionId: second.id });

    assert.equal(tag.status, 200);
    assert.equal(tag.body.callRecord.customerInteractionId, first.id);
    assert.equal(retag.status, 200);
    assert.equal(retag.body.callRecord.customerInteractionId, second.id);
    assert.equal(untag.status, 200);
    assert.equal(untag.body.callRecord.customerInteractionId, null);
  });

  it("rejects unsupported fields when changing a call association", async () => {
    const accessToken = await registerAndAuthenticate();
    const interaction = await prisma.customerInteraction.create({
      data: { interactionType: "PHONE_IN", occurredAt: new Date() },
    });
    const callRecord = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
    });

    const response = await api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        customerInteractionId: interaction.id,
        expectedCustomerInteractionId: null,
        direction: "incoming",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "body contains unsupported field: direction.");
    assert.equal(
      (await prisma.callRecord.findUniqueOrThrow({ where: { id: callRecord.id } }))
        .customerInteractionId,
      null,
    );
  });

  it("allows only one association from the same observed state", async () => {
    const accessToken = await registerAndAuthenticate();
    const interactions = await Promise.all(["PHONE_IN", "PHONE_OUT"].map((interactionType) =>
      prisma.customerInteraction.create({
        data: { interactionType: interactionType as "PHONE_IN" | "PHONE_OUT", occurredAt: new Date() },
      }),
    ));
    const callRecord = await createCallRecordRecord({
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
      occurredAt: new Date("2026-04-12T10:00:00.000Z"),
    });

    const responses = await Promise.all(interactions.map((interaction) => api
      .patch(`/call-records/${callRecord.id}/customer-interaction`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ customerInteractionId: interaction.id, expectedCustomerInteractionId: null })));

    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(
      responses.find((response) => response.status === 409)?.body.error,
      "Call record association changed. Reload and retry.",
    );
  });
});
