import { Storage } from "@google-cloud/storage";

import { fileBucketName } from "../config/storage.js";

/** The label with the time of the call, written on the file by whoever stores it later than the call. */
export const recordedAtLabel = "recordedAt";

/**
 * A deliberately narrow metadata-only view of Firebase Storage. Audio bytes
 * must never cross this boundary.
 */
export type CallRecordingObject = {
  path: string | null;
  timeCreated: Date | null;
  /** The label as it is on the file. */
  recordedAt: string | null;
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

/** Takes the custom metadata of a file. A label that isn't text stays unreadable rather than counting as missing. */
export const getRecordedAtLabel = (metadata: unknown): string | null => {
  const label = (metadata as Record<string, unknown> | null | undefined)?.[recordedAtLabel] ?? null;
  return label === null ? null : String(label);
};

export interface CallRecordStorage {
  listObjects(prefix: string): AsyncIterable<CallRecordingObject>;
}

/** Cloud Storage implementation used by the application runtime. */
export class GoogleCloudCallRecordStorage implements CallRecordStorage {
  constructor(private readonly storage?: Storage) {}

  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    const bucket = (this.storage ?? new Storage()).bucket(fileBucketName);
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
        };
      }

      pageToken = nextQuery?.pageToken;
    } while (pageToken !== undefined);
  }
}
