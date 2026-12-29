import { HttpError } from "../auth/http-error.js";
import { importFinalizedCallRecord } from "../call-record/call-record.service.js";
import { getCallRecordingObjectLogId } from "../call-record/call-record-sync.js";
import { getErrorCode } from "../lib/error-code.js";
import { prisma } from "../lib/prisma.js";
import { toIndianNumber, toRecordingObject, type RecordingObject, type SkipReason } from "./recording-object.js";
import { RecordingSourceError, type RecordingSource, type SourceRecording } from "./recording-source.js";
import type { RecordingStore } from "./recording-store.js";

export type FetchResult = {
  /** New calls in Vedika. */
  created: number;
  /** Were there before. */
  alreadyImported: number;
  /** Can't be a call in Vedika. */
  skipped: number;
  /** Tried again by the next run. */
  failed: number;
  /** False when the time was up first. */
  isComplete: boolean;
};

export type UsableRecording = { recording: SourceRecording; object: RecordingObject };

const lookUpSize = 100;
const copiesAtOnce = 2;
const regularRangeMs = 7 * 24 * 60 * 60_000;

export const findImportedCallIds = async (ids: string[]): Promise<Set<string>> => {
  const imported = new Set<string>();

  for (let start = 0; start < ids.length; start += lookUpSize) {
    const callRecords = await prisma.callRecord.findMany({
      where: { id: { in: ids.slice(start, start + lookUpSize) } },
      select: { id: true },
    });
    callRecords.forEach(({ id }) => imported.add(id));
  }

  return imported;
};

export const getRegularRange = (now: Date, fetchFrom: Date): { from: Date; before: Date } => ({
  from: new Date(Math.max(now.getTime() - regularRangeMs, fetchFrom.getTime())),
  before: now,
});

// The message of an error that the provider didn't cause can hold a number or a link.
export const logProviderFailure = (step: "numbers" | "list" | "audio", error: unknown): void =>
  console.error(
    "[recording-fetch] provider request failed",
    JSON.stringify({ step, status: error instanceof RecordingSourceError ? error.status : null }),
  );

/** Null when `signal` ended it. */
export const readFromProvider = async (
  source: RecordingSource,
  range: { from: Date; before: Date },
  signal: AbortSignal,
): Promise<{ ownNumbers: string[]; recordings: SourceRecording[] } | null> => {
  let step: "numbers" | "list" = "numbers";

  try {
    const ownNumbers = await source.listOwnNumbers(signal);
    step = "list";
    return { ownNumbers, recordings: await source.listRecordings(range, signal) };
  } catch (error) {
    if (signal.aborted) {
      // Explains the zeros of the line at the end.
      console.warn("[recording-fetch] time was up while reading", JSON.stringify({ step }));
      return null;
    }

    logProviderFailure(step, error);
    throw new HttpError(502, "Plivo could not be reached.");
  }
};

export const separateUsable = ({
  ownNumbers,
  recordings,
}: {
  ownNumbers: string[];
  recordings: SourceRecording[];
}): { usable: UsableRecording[]; skipReasons: SkipReason[] } => {
  const ownIndianNumbers = new Set(ownNumbers.map(toIndianNumber).filter((number) => number !== null));
  const usable: UsableRecording[] = [];
  const skipReasons: SkipReason[] = [];

  for (const recording of recordings) {
    const object = toRecordingObject(recording, ownIndianNumbers);

    if ("skipped" in object) {
      skipReasons.push(object.skipped);
    } else {
      usable.push({ recording, object });
    }
  }

  return { usable, skipReasons };
};

const logSkipped = (reasons: SkipReason[]): void => {
  for (const reason of new Set(reasons)) {
    console.warn(
      "[recording-fetch] recordings skipped",
      JSON.stringify({ reason, count: reasons.filter((other) => other === reason).length }),
    );
  }
};

// Messages can hold phone numbers and links, and so can the name that an error gives itself.
const logFailure = (path: string, error: unknown): void =>
  console.error(
    "[recording-fetch] recording failed",
    JSON.stringify({
      objectId: getCallRecordingObjectLogId(path),
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
      errorCode: getErrorCode(error),
    }),
  );

const copyAndImport = async (
  { recording, object: { path, recordedAt } }: UsableRecording,
  source: RecordingSource,
  store: RecordingStore,
  signal: AbortSignal,
): Promise<"created" | "skipped"> => {
  const { stream, contentType } = await source.openAudio(recording, signal);

  try {
    await store.save({ path, recordedAt, contentType, audio: stream, signal });
  } finally {
    // The store may not have read to the end. An open stream keeps its connection to the provider.
    stream.destroy();
  }

  const { result } = await importFinalizedCallRecord({
    path,
    timeCreated: new Date(),
    recordedAt: recordedAt.toISOString(),
  });

  // The storage reports the new file too, so the call can be there before this import. It is new all the same.
  return result.skipped === 0 ? "created" : "skipped";
};

/** Shows in the log whether the schedule works. */
const finish = (result: FetchResult): FetchResult => {
  console.info("[recording-fetch] finished", JSON.stringify(result));
  return result;
};

/** Brings the recordings of the range that aren't in Vedika yet. One that fails doesn't end the run. */
export const fetchRecordings = async ({
  source,
  store,
  range,
  signal,
}: {
  source: RecordingSource;
  store: RecordingStore;
  range: { from: Date; before: Date };
  signal: AbortSignal;
}): Promise<FetchResult> => {
  const result: FetchResult = { created: 0, alreadyImported: 0, skipped: 0, failed: 0, isComplete: true };
  const answer = await readFromProvider(source, range, signal);

  if (answer === null) {
    return finish({ ...result, isComplete: false });
  }

  const { usable, skipReasons } = separateUsable(answer);
  logSkipped(skipReasons);
  result.skipped = skipReasons.length;

  const importedIds = await findImportedCallIds(usable.map(({ object }) => object.callId));
  const waiting = usable
    .filter(({ object }) => !importedIds.has(object.callId))
    .sort((first, second) => second.object.recordedAt.getTime() - first.object.recordedAt.getTime());
  result.alreadyImported = usable.length - waiting.length;

  const copyWaiting = async (): Promise<void> => {
    while (!signal.aborted) {
      const next = waiting.shift();

      if (next === undefined) {
        return;
      }

      try {
        const outcome = await copyAndImport(next, source, store, signal);
        result[outcome] += 1;
      } catch (error) {
        if (signal.aborted) {
          result.isComplete = false;
        } else {
          logFailure(next.object.path, error);
          result.failed += 1;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: copiesAtOnce }, copyWaiting));

  return finish({ ...result, isComplete: result.isComplete && waiting.length === 0 });
};
