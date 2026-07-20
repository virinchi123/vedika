import { Storage, type Bucket } from "@google-cloud/storage";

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

const bucketName = "vedika-494214.firebasestorage.app";

type StorageClient = {
  bucket(name: string): Pick<Bucket, "getFiles">;
};

/** Cloud Storage implementation used by the application runtime. */
export class GoogleCloudCallRecordStorage implements CallRecordStorage {
  private readonly bucket: Pick<Bucket, "getFiles">;

  constructor(storage: StorageClient = new Storage()) {
    this.bucket = storage.bucket(bucketName);
  }

  async *listObjects(prefix: string): AsyncIterable<CallRecordingObject> {
    let pageToken: string | undefined;

    do {
      const [files, nextQuery] = await this.bucket.getFiles({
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
