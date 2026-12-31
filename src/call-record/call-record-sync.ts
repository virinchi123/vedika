import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { Prisma } from "../generated/prisma/client.js";
import { CustomerInteractionType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";
import { getOccurredAt, type CallRecordStorage, type CallRecordingObject } from "./call-record-storage.js";

export const callRecordTimeZone = "Asia/Kolkata";
export const callRecordUtcOffsetMilliseconds = 5.5 * 60 * 60 * 1000;
const callRecordingPathPattern = /^call-recordings\/(incoming|outgoing)\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)__([0-9]{10})__([0-9]{10})\.([^.\/]+)$/;
const allowedExtensions = new Set(["mp3", "m4a", "ogg", "wav"]);
const interactionTypeByRecordingDirection = {
  incoming: CustomerInteractionType.PHONE_IN,
  outgoing: CustomerInteractionType.PHONE_OUT,
} as const;
const callRecordingDirections = ["incoming", "outgoing"] as const;

export type CalendarDate = {
  year: number;
  month: number;
  day: number;
};

export type CallRecordSyncInput = {
  fromDate: CalendarDate;
};

export type CallRecordSyncResult = {
  scanned: number;
  created: number;
  alreadyImported: number;
  skipped: number;
};

type ParsedCallRecording = {
  callId: string;
  callerNumber: string;
  receiverNumber: string;
  extension: string;
  interactionType: CustomerInteractionType;
  occurredAt: Date;
  originalName: string;
};

type Classification = "alreadyImported" | "skipped" | "create";

type CallRecordingSkipReasonCode =
  | "missing_object_name"
  | "missing_time_created"
  | "invalid_recorded_at"
  | "invalid_path"
  | "invalid_call_id"
  | "unsupported_extension"
  | "date_mismatch"
  | "call_id_conflict"
  | "orphaned_file"
  | "persistence_failure";

class CallRecordingValidationError extends Error {
  constructor(readonly reasonCode: CallRecordingSkipReasonCode) {
    super(reasonCode);
  }
}

type TimingMetric = {
  count: number;
  totalMs: number;
  maxMs: number;
};

type SyncTimings = {
  storageWait: TimingMetric;
  parsing: TimingMetric;
  classification: TimingMetric;
  callRecordLookup: TimingMetric;
  fileLookup: TimingMetric;
  transaction: TimingMetric;
  customerInteractionInsert: TimingMetric;
  fileInsert: TimingMetric;
  callRecordInsert: TimingMetric;
  objectHandling: TimingMetric;
};

type TimingName = keyof SyncTimings;

export type CallRecordImportTimingSummary = Record<
  TimingName,
  TimingMetric & { averageMs: number }
>;

export type FinalizedCallRecordImportOutcome = {
  result: CallRecordSyncResult;
  durationMs: number;
  timings: CallRecordImportTimingSummary;
};

const progressLogInterval = 100;

const createTimingMetric = (): TimingMetric => ({ count: 0, totalMs: 0, maxMs: 0 });

const createSyncTimings = (): SyncTimings => ({
  storageWait: createTimingMetric(),
  parsing: createTimingMetric(),
  classification: createTimingMetric(),
  callRecordLookup: createTimingMetric(),
  fileLookup: createTimingMetric(),
  transaction: createTimingMetric(),
  customerInteractionInsert: createTimingMetric(),
  fileInsert: createTimingMetric(),
  callRecordInsert: createTimingMetric(),
  objectHandling: createTimingMetric(),
});

const recordTiming = (timings: SyncTimings, name: TimingName, durationMs: number): void => {
  const metric = timings[name];
  metric.count += 1;
  metric.totalMs += durationMs;
  metric.maxMs = Math.max(metric.maxMs, durationMs);
};

const measure = async <T>(
  timings: SyncTimings,
  name: TimingName,
  operation: () => Promise<T>,
): Promise<T> => {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    recordTiming(timings, name, performance.now() - startedAt);
  }
};

const roundMilliseconds = (value: number): number => Math.round(value * 10) / 10;

const summarizeTimings = (timings: SyncTimings): CallRecordImportTimingSummary =>
  Object.fromEntries(
    Object.entries(timings).map(([name, metric]) => [
      name,
      {
        count: metric.count,
        totalMs: roundMilliseconds(metric.totalMs),
        averageMs: roundMilliseconds(metric.count === 0 ? 0 : metric.totalMs / metric.count),
        maxMs: roundMilliseconds(metric.maxMs),
      },
    ]),
  ) as CallRecordImportTimingSummary;

const addTimings = (target: SyncTimings, source: SyncTimings): void => {
  for (const name of Object.keys(target) as TimingName[]) {
    target[name].count += source[name].count;
    target[name].totalMs += source[name].totalMs;
    target[name].maxMs = Math.max(target[name].maxMs, source[name].maxMs);
  }
};

const combineTimings = (first: SyncTimings, second: SyncTimings): SyncTimings => {
  const combined = createSyncTimings();
  addTimings(combined, first);
  addTimings(combined, second);
  return combined;
};

const formatPart = (value: number) => String(value).padStart(2, "0");

export const formatCalendarDate = ({ year, month, day }: CalendarDate): string =>
  `${String(year).padStart(4, "0")}-${formatPart(month)}-${formatPart(day)}`;

export const getCalendarDateInTimeZone = (
  timeZone: string,
  now = new Date(),
): CalendarDate => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((candidate) => candidate.type === type)?.value);

  return { year: part("year"), month: part("month"), day: part("day") };
};

export const getStartOfCalendarDateAtUtcOffset = (
  { year, month, day }: CalendarDate,
  utcOffsetMilliseconds: number,
): Date => new Date(Date.UTC(year, month - 1, day) - utcOffsetMilliseconds);

export const addCalendarDays = (date: CalendarDate, days: number): CalendarDate => {
  const result = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
};

export const listCalendarDates = function* (fromDate: CalendarDate, throughDate: CalendarDate) {
  for (let date = fromDate; formatCalendarDate(date) <= formatCalendarDate(throughDate); date = addCalendarDays(date, 1)) {
    yield date;
  }
};

const getCallRecordCalendarDate = (instant: Date): CalendarDate =>
  getCalendarDateInTimeZone(callRecordTimeZone, instant);

export const getCallRecordingObjectLogId = (path: string | null): string =>
  createHash("sha256")
    .update(path ?? "<missing object name>")
    .digest("hex")
    .slice(0, 16);

const logSkippedObject = (
  path: string | null,
  reasonCode: CallRecordingSkipReasonCode,
): void => {
  console.warn(
    "[call-records] recording skipped",
    JSON.stringify({
      objectId: getCallRecordingObjectLogId(path),
      reasonCode,
    }),
  );
};

const parseCallRecording = (object: CallRecordingObject): ParsedCallRecording => {
  if (object.path === null) {
    throw new CallRecordingValidationError("missing_object_name");
  }

  const occurredAt = getOccurredAt(object);

  if (occurredAt === null) {
    throw new CallRecordingValidationError(
      object.recordedAt === null ? "missing_time_created" : "invalid_recorded_at",
    );
  }

  const match = callRecordingPathPattern.exec(object.path);

  if (match === null) {
    throw new CallRecordingValidationError("invalid_path");
  }

  if (match[0] !== object.path) {
    throw new CallRecordingValidationError("invalid_path");
  }

  const [, direction, year, month, day, callId, callerNumber, receiverNumber, rawExtension] = match;
  const extension = rawExtension!.toLowerCase();

  if (!callId || callId.includes("__")) {
    throw new CallRecordingValidationError("invalid_call_id");
  }

  if (!allowedExtensions.has(extension)) {
    throw new CallRecordingValidationError("unsupported_extension");
  }

  const objectDate = getCallRecordCalendarDate(occurredAt);

  if (`${year}-${month}-${day}` !== formatCalendarDate(objectDate)) {
    throw new CallRecordingValidationError("date_mismatch");
  }

  return {
    callId,
    callerNumber: callerNumber!,
    receiverNumber: receiverNumber!,
    extension,
    interactionType:
      interactionTypeByRecordingDirection[
        direction as keyof typeof interactionTypeByRecordingDirection
      ],
    occurredAt,
    originalName: object.path.slice(object.path.lastIndexOf("/") + 1),
  };
};

const classifyObject = async (
  callId: string,
  path: string,
  timings: SyncTimings,
): Promise<Classification> =>
  measure(timings, "classification", async () => {
    const findCallRecord = () =>
      measure(timings, "callRecordLookup", () =>
        prisma.callRecord.findUnique({
          where: { id: callId },
          select: { file: { select: { gcsPath: true } } },
        }),
      );
    let callRecord = await findCallRecord();

    if (callRecord === null) {
      const file = await measure(timings, "fileLookup", () =>
        prisma.file.findUnique({ where: { gcsPath: path }, select: { id: true } }),
      );

      if (file === null) {
        return "create";
      }

      // Another import can have saved both since the first look-up.
      callRecord = await findCallRecord();
    }

    if (callRecord?.file?.gcsPath === path) {
      return "alreadyImported";
    }

    logSkippedObject(path, callRecord === null ? "orphaned_file" : "call_id_conflict");
    return "skipped";
  });

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

const getValidationReasonCode = (
  error: unknown,
): CallRecordingSkipReasonCode =>
  error instanceof CallRecordingValidationError
    ? error.reasonCode
    : "invalid_path";

const recordClassification = (result: CallRecordSyncResult, classification: Exclude<Classification, "create">): void => {
  result[classification] += 1;
};

const importObject = async (
  object: CallRecordingObject,
  parsed: ParsedCallRecording,
  timings: SyncTimings,
): Promise<Exclude<Classification, "create"> | "created"> => {
  if (object.path === null) {
    throw new Error("Cannot import a call recording without a path.");
  }

  const path = object.path;
  const { occurredAt } = parsed;

  const initialClassification = await classifyObject(parsed.callId, path, timings);

  if (initialClassification !== "create") {
    return initialClassification;
  }

  try {
    await measure(timings, "transaction", () =>
      prisma.$transaction(async (transaction) => {
        const customerInteraction = await measure(timings, "customerInteractionInsert", () =>
          transaction.customerInteraction.create({
            data: {
              interactionType: parsed.interactionType,
              occurredAt,
            },
            select: { id: true },
          }),
        );

        const file = await measure(timings, "fileInsert", () =>
          transaction.file.create({
            data: {
              gcsPath: path,
              extension: parsed.extension,
              originalName: parsed.originalName,
              eventBookingId: null,
            },
            select: { id: true },
          }),
        );

        await measure(timings, "callRecordInsert", () =>
          transaction.callRecord.create({
            data: {
              id: parsed.callId,
              callerNumber: parsed.callerNumber,
              receiverNumber: parsed.receiverNumber,
              durationMs: object.durationMs,
              fileId: file.id,
              customerInteractionId: customerInteraction.id,
              occurredAt,
            },
          }),
        );
      }),
    );

    return "created";
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const classification = await classifyObject(parsed.callId, path, timings);

    if (classification === "create") {
      throw error;
    }

    return classification;
  }
};

const getStorageObjects = async function* (
  storage: CallRecordStorage,
  prefix: string,
): AsyncIterable<CallRecordingObject> {
  try {
    for await (const object of storage.listObjects(prefix)) {
      yield object;
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }

    throw new HttpError(502, "Firebase Storage sync failed.");
  }
};

/**
 * Imports a single Cloud Storage object delivered by an object-finalized event.
 * The same uniqueness handling as a reconciliation sync makes Eventarc's
 * at-least-once delivery safe to retry.
 */
export const importFinalizedCallRecording = async (
  object: CallRecordingObject,
): Promise<FinalizedCallRecordImportOutcome> => {
  const startedAt = performance.now();
  const result: CallRecordSyncResult = { scanned: 1, created: 0, alreadyImported: 0, skipped: 0 };
  const timings = createSyncTimings();

  let parsed: ParsedCallRecording;
  const parsingStartedAt = performance.now();
  try {
    parsed = parseCallRecording(object);
  } catch (error) {
    logSkippedObject(object.path, getValidationReasonCode(error));
    result.skipped += 1;
    return {
      result,
      durationMs: roundMilliseconds(performance.now() - startedAt),
      timings: summarizeTimings(timings),
    };
  } finally {
    recordTiming(timings, "parsing", performance.now() - parsingStartedAt);
  }

  try {
    const classification = await measure(
      timings,
      "objectHandling",
      () => importObject(object, parsed, timings),
    );

    if (classification === "created") {
      result.created += 1;
    } else {
      recordClassification(result, classification);
    }
  } catch (error) {
    console.error(
      "[call-records] import failed",
      JSON.stringify({
        objectId: getCallRecordingObjectLogId(object.path),
        errorCode: "persistence_failure",
        durationMs: roundMilliseconds(performance.now() - startedAt),
        timings: summarizeTimings(timings),
      }),
    );
    throw error;
  }

  return {
    result,
    durationMs: roundMilliseconds(performance.now() - startedAt),
    timings: summarizeTimings(timings),
  };
};

export const syncCallRecords = async (
  { fromDate }: CallRecordSyncInput,
  storage: CallRecordStorage,
): Promise<CallRecordSyncResult> => {
  const syncId = randomUUID();
  const startedAt = performance.now();
  const throughDate = getCalendarDateInTimeZone(callRecordTimeZone);
  const threshold = getStartOfCalendarDateAtUtcOffset(
    fromDate,
    callRecordUtcOffsetMilliseconds,
  );
  const result: CallRecordSyncResult = { scanned: 0, created: 0, alreadyImported: 0, skipped: 0 };
  const timings = createSyncTimings();
  let activePrefixTimings: SyncTimings | null = null;

  console.info("[call-records/sync] started", {
    syncId,
    fromDate: formatCalendarDate(fromDate),
    throughDate: formatCalendarDate(throughDate),
  });

  try {
    for (const date of listCalendarDates(fromDate, throughDate)) {
      for (const direction of callRecordingDirections) {
        const prefix = `call-recordings/${direction}/${String(date.year).padStart(4, "0")}/${formatPart(date.month)}/${formatPart(date.day)}/`;
        const prefixStartedAt = performance.now();
        const prefixTimings = createSyncTimings();
        activePrefixTimings = prefixTimings;
        let listed = 0;
        let beforeThreshold = 0;

        console.info("[call-records/sync] prefix started", { syncId, prefix });

        const iterator = getStorageObjects(storage, prefix)[Symbol.asyncIterator]();
        for (;;) {
          const next = await measure(prefixTimings, "storageWait", () => iterator.next());

          if (next.done) {
            break;
          }

          listed += 1;
          const object = next.value;
          const occurredAt = getOccurredAt(object);
          if (occurredAt !== null && occurredAt < threshold) {
            beforeThreshold += 1;
            continue;
          }

          result.scanned += 1;

          let parsed: ParsedCallRecording;
          try {
            parsed = await measure(prefixTimings, "parsing", async () => parseCallRecording(object));
          } catch (error) {
            logSkippedObject(object.path, getValidationReasonCode(error));
            result.skipped += 1;
            continue;
          }

          let classification: Exclude<Classification, "create"> | "created";
          try {
            classification = await measure(prefixTimings, "objectHandling", () =>
              importObject(object, parsed, prefixTimings),
            );
          } catch {
            logSkippedObject(object.path, "persistence_failure");
            result.skipped += 1;
            continue;
          }

          if (classification === "created") {
            result.created += 1;
          } else {
            recordClassification(result, classification);
          }

          if (result.scanned % progressLogInterval === 0) {
            console.info("[call-records/sync] progress", {
              syncId,
              elapsedMs: roundMilliseconds(performance.now() - startedAt),
              result,
              timings: summarizeTimings(combineTimings(timings, prefixTimings)),
            });
          }
        }

        addTimings(timings, prefixTimings);
        activePrefixTimings = null;
        console.info("[call-records/sync] prefix completed", {
          syncId,
          prefix,
          durationMs: roundMilliseconds(performance.now() - prefixStartedAt),
          listed,
          beforeThreshold,
          result,
          timings: summarizeTimings(prefixTimings),
        });
      }
    }

    console.info("[call-records/sync] completed", {
      syncId,
      durationMs: roundMilliseconds(performance.now() - startedAt),
      result,
      timings: summarizeTimings(timings),
    });
    return result;
  } catch (error) {
    console.error("[call-records/sync] failed", {
      syncId,
      durationMs: roundMilliseconds(performance.now() - startedAt),
      result,
      timings: summarizeTimings(
        activePrefixTimings === null ? timings : combineTimings(timings, activePrefixTimings),
      ),
      errorCode: "sync_failure",
    });
    throw error;
  }
};
