import { Storage } from "@google-cloud/storage";

/**
 * A deliberately narrow metadata-only view of Firebase Storage. Audio bytes
 * must never cross this boundary.
 */
export type CallRecordingObject = {
  path: string | null;
  timeCreated: Date | null;
};

export interface CallRecordStorage {
  listObjects(prefix: string): AsyncIterable<CallRecordingObject>;
}

export const callRecordBucketName = "vedika-494214.firebasestorage.app";

/** Cloud Storage implementation used by the application runtime. */
export class GoogleCloudCallRecordStorage implements CallRecordStorage {
  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    const bucket = new Storage().bucket(callRecordBucketName);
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
        };
      }

      pageToken = nextQuery?.pageToken;
    } while (pageToken !== undefined);
  }
}
