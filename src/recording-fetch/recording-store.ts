import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { ApiError, IdempotencyStrategy, Storage } from "@google-cloud/storage";

import { recordedAtLabel } from "../call-record/call-record-storage.js";
import { fileBucketName } from "../config/storage.js";

export interface RecordingStore {
  /** Throws when the audio fails or `signal` ends it. No part of the audio is kept then. */
  save(input: {
    path: string;
    recordedAt: Date;
    contentType: string;
    audio: Readable;
    signal: AbortSignal;
  }): Promise<"saved" | "already there">;
}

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
    return this.storage.bucket(fileBucketName);
  }

  async save({
    path,
    recordedAt,
    contentType,
    audio,
    signal,
  }: Parameters<RecordingStore["save"]>[0]): Promise<"saved" | "already there"> {
    const upload = this.bucket.file(path).createWriteStream({
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: {
        contentType,
        cacheControl: "private, no-store",
        metadata: { [recordedAtLabel]: recordedAt.toISOString() },
      },
    });

    try {
      await pipeline(audio, upload, { signal });
      return "saved";
    } catch (error) {
      if (error instanceof ApiError && error.code === 412) {
        return "already there";
      }

      throw error;
    }
  }
}
