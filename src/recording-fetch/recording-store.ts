import { once } from "node:events";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { ApiError, IdempotencyStrategy, Storage, type File } from "@google-cloud/storage";

import { durationMsLabel, recordedAtLabel } from "../call-record/call-record-storage.js";
import { getFileBucketName } from "../config/storage.js";

export interface RecordingStore {
  /**
   * Throws when `signal` ends it, or when the audio or the upload fails and there is no file. No part of the audio is
   * ever kept, so a file that is there is whole.
   */
  save(input: {
    path: string;
    recordedAt: Date;
    durationMs: number | null;
    contentType: string;
    audio: Readable;
    signal: AbortSignal;
  }): Promise<"saved" | "already there">;
}

/** The library found the file damaged and couldn't delete it. */
const isDamagedFileLeft = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === "FILE_NO_UPLOAD_DELETE";

/** False too when Google doesn't say, or when `signal` ends the wait: the library can't stop a request. */
const isStored = async (file: File, signal: AbortSignal): Promise<boolean> => {
  const [exists] = await Promise.race([
    file.exists().catch((): [boolean] => [false]),
    once(signal, "abort").then((): [boolean] => [false]),
  ]);
  return exists;
};

export class GoogleRecordingStore implements RecordingStore {
  constructor(private storage?: Storage) {}

  // Made on first use, so the server starts without Google settings.
  private get bucket() {
    this.storage ??= new Storage({
      // The library doesn't close the request of an upload that was stopped. It ignores a timeout set on the upload.
      timeout: 300_000,
      // For deleting a file that arrived damaged. The library never repeats an upload in one request.
      retryOptions: { idempotencyStrategy: IdempotencyStrategy.RetryAlways },
    });
    return this.storage.bucket(getFileBucketName());
  }

  async save({
    path,
    recordedAt,
    durationMs,
    contentType,
    audio,
    signal,
  }: Parameters<RecordingStore["save"]>[0]): Promise<"saved" | "already there"> {
    const file = this.bucket.file(path);
    const upload = file.createWriteStream({
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: {
        contentType,
        cacheControl: "private, no-store",
        metadata: {
          [recordedAtLabel]: recordedAt.toISOString(),
          ...(durationMs === null ? {} : { [durationMsLabel]: String(durationMs) }),
        },
      },
    });

    try {
      await pipeline(audio, upload, { signal });
      return "saved";
    } catch (error) {
      if (error instanceof ApiError && error.code === 412) {
        return "already there";
      }

      // Google can refuse a file that is there by closing the connection before it has read all the audio.
      if (!signal.aborted && !isDamagedFileLeft(error) && (await isStored(file, signal))) {
        return "already there";
      }

      throw error;
    }
  }
}
