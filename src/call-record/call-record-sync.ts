import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { HttpError } from "../auth/http-error.js";
import { addDays, getDayInIndia, getStartOfDayInIndia } from "../lib/day-in-india.js";
import { importObject, recordClassification, type CallRecordSyncResult, type Classification } from "./call-record-import.js";
import { getOccurredAt, type CallRecordStorage, type CallRecordingObject } from "./call-record-storage.js";
import {
  addTimings,
  combineTimings,
  createSyncTimings,
  measure,
  roundMilliseconds,
  summarizeTimings,
  type SyncTimings,
} from "./call-record-timings.js";
import { logSkippedObject } from "./call-recording-log.js";
import { getValidationReasonCode, parseCallRecording, type ParsedCallRecording } from "./call-recording-path.js";

const callRecordingDirections = ["incoming", "outgoing"] as const;
const progressLogInterval = 100;

/** `fromDate` is a day in India, as YYYY-MM-DD. */
export type CallRecordSyncInput = {
  fromDate: string;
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
  const syncId = randomUUID();
  const startedAt = performance.now();
  const throughDate = getDayInIndia(new Date());
  const threshold = getStartOfDayInIndia(fromDate);
  const result: CallRecordSyncResult = { scanned: 0, created: 0, alreadyImported: 0, skipped: 0 };
  const timings = createSyncTimings();
  let activePrefixTimings: SyncTimings | null = null;

  console.info("[call-records/sync] started", {
    syncId,
    fromDate,
    throughDate,
  });

  try {
    for (let day = fromDate; day <= throughDate; day = addDays(day, 1)) {
      for (const direction of callRecordingDirections) {
        const prefix = `call-recordings/${direction}/${day.replaceAll("-", "/")}/`;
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
