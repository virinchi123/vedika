import { Prisma } from "../generated/prisma/client.js";
import { CustomerInteractionType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";
import type { CallRecordStorage, CallRecordingObject } from "./call-record-storage.js";

export const callRecordTimeZone = "Asia/Kolkata";
export const callRecordUtcOffsetMilliseconds = 5.5 * 60 * 60 * 1000;
const callRecordingPathPattern = /^call-recordings\/incoming\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)__([0-9]{10})__([0-9]{10})\.([^.\/]+)$/;
const allowedExtensions = new Set(["mp3", "m4a", "ogg", "wav"]);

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
  originalName: string;
};

type Classification = "alreadyImported" | "skipped" | "create";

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

const logSkippedObject = (path: string, reason: string): void => {
  console.warn(`Call recording sync skipped ${path}: ${reason}`);
};

const parseCallRecording = (object: CallRecordingObject): ParsedCallRecording => {
  if (object.path === null) {
    throw new Error("object metadata is missing a valid name");
  }

  if (object.timeCreated === null) {
    throw new Error("object metadata is missing a valid timeCreated");
  }

  const match = callRecordingPathPattern.exec(object.path);

  if (match === null) {
    throw new Error("path does not match the call recording convention");
  }

  if (match[0] !== object.path) {
    throw new Error("path does not match the call recording convention");
  }

  const [, year, month, day, callId, callerNumber, receiverNumber, rawExtension] = match;
  const extension = rawExtension!.toLowerCase();

  if (!callId || callId.includes("__")) {
    throw new Error("callId must be non-empty and cannot contain __");
  }

  if (!allowedExtensions.has(extension)) {
    throw new Error(`unsupported extension ${rawExtension}`);
  }

  const objectDate = getCallRecordCalendarDate(object.timeCreated);

  if (`${year}-${month}-${day}` !== formatCalendarDate(objectDate)) {
    throw new Error("path date does not match Firebase timeCreated in Asia/Kolkata");
  }

  return {
    callId,
    callerNumber: callerNumber!,
    receiverNumber: receiverNumber!,
    extension,
    originalName: object.path.slice(object.path.lastIndexOf("/") + 1),
  };
};

const classifyObject = async (callId: string, path: string): Promise<Classification> => {
  const callRecord = await prisma.callRecord.findUnique({
    where: { id: callId },
    select: { file: { select: { gcsPath: true } } },
  });

  if (callRecord !== null) {
    if (callRecord.file?.gcsPath === path) {
      return "alreadyImported";
    }

    logSkippedObject(path, `callId ${callId} is already associated with another file path`);
    return "skipped";
  }

  const file = await prisma.file.findUnique({ where: { gcsPath: path }, select: { id: true } });

  if (file !== null) {
    logSkippedObject(path, "File exists without a matching CallRecord");
    return "skipped";
  }

  return "create";
};

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

const recordClassification = (result: CallRecordSyncResult, classification: Exclude<Classification, "create">): void => {
  result[classification] += 1;
};

const importObject = async (object: CallRecordingObject, parsed: ParsedCallRecording): Promise<Exclude<Classification, "create"> | "created"> => {
  if (object.path === null) {
    throw new Error("Cannot import a call recording without a path.");
  }

  if (object.timeCreated === null) {
    throw new Error("Cannot import a call recording without timeCreated.");
  }

  const path = object.path;
  const occurredAt = object.timeCreated;

  const initialClassification = await classifyObject(parsed.callId, path);

  if (initialClassification !== "create") {
    return initialClassification;
  }

  try {
    await prisma.$transaction(async (transaction) => {
      const customerInteraction = await transaction.customerInteraction.create({
        data: {
          interactionType: CustomerInteractionType.PHONE_IN,
          occurredAt,
        },
        select: { id: true },
      });

      const file = await transaction.file.create({
        data: {
          gcsPath: path,
          extension: parsed.extension,
          originalName: parsed.originalName,
          eventBookingId: null,
        },
        select: { id: true },
      });

      await transaction.callRecord.create({
        data: {
          id: parsed.callId,
          callerNumber: parsed.callerNumber,
          receiverNumber: parsed.receiverNumber,
          fileId: file.id,
          customerInteractionId: customerInteraction.id,
          occurredAt,
        },
      });
    });

    return "created";
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const classification = await classifyObject(parsed.callId, path);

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

export const syncCallRecords = async (
  { fromDate }: CallRecordSyncInput,
  storage: CallRecordStorage,
): Promise<CallRecordSyncResult> => {
  const threshold = getStartOfCalendarDateAtUtcOffset(
    fromDate,
    callRecordUtcOffsetMilliseconds,
  );
  const result: CallRecordSyncResult = { scanned: 0, created: 0, alreadyImported: 0, skipped: 0 };

  for (const date of listCalendarDates(
    fromDate,
    getCalendarDateInTimeZone(callRecordTimeZone),
  )) {
      const prefix = `call-recordings/incoming/${String(date.year).padStart(4, "0")}/${formatPart(date.month)}/${formatPart(date.day)}/`;

      for await (const object of getStorageObjects(storage, prefix)) {
          if (object.timeCreated !== null && object.timeCreated < threshold) {
            continue;
          }

          result.scanned += 1;

          let parsed: ParsedCallRecording;
          try {
            parsed = parseCallRecording(object);
          } catch (error) {
            const reason = error instanceof Error ? error.message : "invalid call recording object";
            logSkippedObject(object.path ?? "<missing object name>", reason);
            result.skipped += 1;
            continue;
          }

          let classification: Exclude<Classification, "create"> | "created";
          try {
            classification = await importObject(object, parsed);
          } catch (error) {
            const reason = error instanceof Error ? error.message : "persistence failure";
            logSkippedObject(object.path ?? "<missing object name>", reason);
            result.skipped += 1;
            continue;
          }

          if (classification === "created") {
            result.created += 1;
          } else {
            recordClassification(result, classification);
          }
        }
  }

  return result;
};
