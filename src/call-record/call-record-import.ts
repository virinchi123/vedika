import { performance } from "node:perf_hooks";

import { isUniqueConstraintError } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import type { CallRecordingObject } from "./call-record-storage.js";
import {
  createSyncTimings,
  measure,
  recordTiming,
  roundMilliseconds,
  summarizeTimings,
  type CallRecordImportTimingSummary,
  type SyncTimings,
} from "./call-record-timings.js";
import { getCallRecordingObjectLogId, logSkippedObject } from "./call-recording-log.js";
import { getValidationReasonCode, parseCallRecording, type ParsedCallRecording } from "./call-recording-path.js";

export type CallRecordSyncResult = {
  scanned: number;
  created: number;
  alreadyImported: number;
  skipped: number;
};

export type Classification = "alreadyImported" | "skipped" | "create";

export type FinalizedCallRecordImportOutcome = {
  result: CallRecordSyncResult;
  durationMs: number;
  timings: CallRecordImportTimingSummary;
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

export const recordClassification = (result: CallRecordSyncResult, classification: Exclude<Classification, "create">): void => {
  result[classification] += 1;
};

export const importObject = async (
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
