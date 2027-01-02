import { Storage } from "@google-cloud/storage";

import { getFileBucketName } from "../config/storage.js";

/** The label with the time of the call, written on the file by whoever stores it later than the call. */
export const recordedAtLabel = "recordedAt";

/** The label with the length of the recording, in milliseconds. */
export const durationMsLabel = "durationMs";

// The largest number that the database holds in this column: almost 25 days.
const longestDurationMs = 2 ** 31 - 1;

/**
 * A deliberately narrow metadata-only view of Firebase Storage. Audio bytes
 * must never cross this boundary.
 */
export type CallRecordingObject = {
  path: string | null;
  timeCreated: Date | null;
  /** The label as it is on the file. */
  recordedAt: string | null;
  /** Null when it isn't known: a call is never skipped because of its length. */
  durationMs: number | null;
};

// With a time zone, because a time without one would be read in the server's own.
const isoTimePattern = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const parseIsoTime = (value: string): Date | null => {
  const day = isoTimePattern.exec(value)?.[1];
  const time = new Date(value);

  if (day === undefined || Number.isNaN(time.getTime())) {
    return null;
  }

  // Date turns 30 February into 2 March.
  return new Date(day).toISOString().startsWith(day) ? time : null;
};

/** When the call happened: the label's time, else the storage time. Null if the label can't be read. */
export const getOccurredAt = ({ recordedAt, timeCreated }: CallRecordingObject): Date | null =>
  recordedAt === null ? timeCreated : parseIsoTime(recordedAt);

const readLabel = (metadata: unknown, name: string): unknown =>
  (metadata as Record<string, unknown> | null | undefined)?.[name] ?? null;

/** Takes the custom metadata of a file. A label that isn't text stays unreadable rather than counting as missing. */
export const getRecordedAtLabel = (metadata: unknown): string | null => {
  const label = readLabel(metadata, recordedAtLabel);
  return label === null ? null : String(label);
};

/** The length of a recording, as a label or a provider gives it. Null unless it is a whole number above zero. */
export const toDurationMs = (value: unknown): number | null => {
  const text = String(value);
  const durationMs = /^\d+$/.test(text) ? Number(text) : 0;
  return durationMs > 0 && durationMs <= longestDurationMs ? durationMs : null;
};

/** Takes the custom metadata of a file. */
export const getDurationMsLabel = (metadata: unknown): number | null =>
  toDurationMs(readLabel(metadata, durationMsLabel));

export interface CallRecordStorage {
  listObjects(prefix: string): AsyncIterable<CallRecordingObject>;
}

/** Cloud Storage implementation used by the application runtime. */
export class GoogleCloudCallRecordStorage implements CallRecordStorage {
  constructor(private readonly storage?: Storage) {}

  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    const bucket = (this.storage ?? new Storage()).bucket(getFileBucketName());
    let pageToken: string | undefined;

    do {
      const [files, nextQuery] = await bucket.getFiles({
        prefix,
        autoPaginate: false,
        ...(pageToken === undefined ? {} : { pageToken }),
      });

      for (const file of files) {
        const timeCreated = file.metadata.timeCreated;

        const parsedTimeCreated = timeCreated === undefined ? null : new Date(timeCreated);

        yield {
          path: file.name ?? null,
          timeCreated:
            parsedTimeCreated === null || Number.isNaN(parsedTimeCreated.getTime())
              ? null
              : parsedTimeCreated,
          recordedAt: getRecordedAtLabel(file.metadata.metadata),
          durationMs: getDurationMsLabel(file.metadata.metadata),
        };
      }

      pageToken = nextQuery?.pageToken;
    } while (pageToken !== undefined);
  }
}
