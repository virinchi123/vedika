import { ApiError, IdempotencyStrategy, Storage, type File } from "@google-cloud/storage";

import { getFileBucketName } from "../config/storage.js";
import { downloadTokenLabelName, packedLabelName, packLabels, unpackLabels } from "./stored-file.labels.js";

export type StoredFile = {
  gcsPath: string;
  sizeInBytes: number;
  contentType: string | null;
  createdAt: string;
  labels: Record<string, string>;
};

export type StoredObject = StoredFile & {
  generation: string;
  metageneration: string;
  hasDownloadToken: boolean;
};

/** Another one after each upload and each change of the labels. */
export type ObjectVersion = Pick<StoredObject, "generation" | "metageneration">;

/** The stored files by path. File bytes must never cross this boundary: only links to them do. */
export interface StoredFileStorage {
  list(prefix: string): Promise<StoredObject[]>;
  find(gcsPath: string): Promise<StoredObject | null>;
  signRead(gcsPath: string, expiresAt: Date): Promise<string>;
  /**
   * The upload must send exactly the returned headers. `replaces` is null for a new file. A file is only replaced while
   * its content and its labels are still those of `replaces`.
   */
  signUpload(input: {
    gcsPath: string;
    contentType: string;
    sizeInBytes: number;
    labels: Record<string, string>;
    replaces: ObjectVersion | null;
    expiresAt: Date;
  }): Promise<{ url: string; headers: Record<string, string> }>;
  /**
   * Adds the labels, or replaces those with the same name. The others stay. A file that is gone counts as changed
   * meanwhile.
   */
  setLabels(
    gcsPath: string,
    labels: Record<string, string>,
    ifMetageneration: string,
  ): Promise<"saved" | "changed meanwhile">;
  removeDownloadToken(gcsPath: string): Promise<void>;
  /** Also succeeds if the file is already gone. With a version, it fails when the file has another one by then. */
  remove(gcsPath: string, ifUnchangedSince?: ObjectVersion): Promise<void>;
}

const toStoredObject = ({ name, metadata }: File): StoredObject => ({
  gcsPath: name,
  sizeInBytes: Number(metadata.size),
  contentType: metadata.contentType ?? null,
  createdAt: new Date(metadata.timeCreated!).toISOString(),
  labels: unpackLabels(metadata.metadata),
  generation: String(metadata.generation),
  metageneration: String(metadata.metageneration),
  hasDownloadToken: Boolean(metadata.metadata?.[downloadTokenLabelName]),
});

const isApiError = (error: unknown, code: number): boolean => error instanceof ApiError && error.code === code;

export class GoogleStoredFileStorage implements StoredFileStorage {
  constructor(private storage?: Storage) {}

  // Made on first use, so the server starts without Google settings.
  private get bucket() {
    // With its default strategy the library turns retries off for the whole client during some changes, and overlapping
    // changes can leave them off. Every request here is safe to repeat.
    this.storage ??= new Storage({ retryOptions: { idempotencyStrategy: IdempotencyStrategy.RetryAlways } });
    return this.storage.bucket(getFileBucketName());
  }

  async list(prefix: string): Promise<StoredObject[]> {
    const [files] = await this.bucket.getFiles({ prefix });
    return files.map(toStoredObject);
  }

  async find(gcsPath: string): Promise<StoredObject | null> {
    const file = this.bucket.file(gcsPath);

    try {
      await file.getMetadata();
    } catch (error) {
      if (isApiError(error, 404)) {
        return null;
      }

      throw error;
    }

    return toStoredObject(file);
  }

  async signRead(gcsPath: string, expiresAt: Date): Promise<string> {
    const [url] = await this.bucket
      .file(gcsPath)
      .getSignedUrl({ version: "v4", action: "read", expires: expiresAt });
    return url;
  }

  async signUpload({
    gcsPath,
    contentType,
    sizeInBytes,
    labels,
    replaces,
    expiresAt,
  }: Parameters<StoredFileStorage["signUpload"]>[0]): Promise<{ url: string; headers: Record<string, string> }> {
    const headers = {
      "content-type": contentType,
      "cache-control": "private, no-store",
      "x-goog-content-length-range": `${sizeInBytes},${sizeInBytes}`,
      "x-goog-if-generation-match": replaces?.generation ?? "0",
      ...(replaces === null ? {} : { "x-goog-if-metageneration-match": replaces.metageneration }),
      [`x-goog-meta-${packedLabelName}`]: packLabels(labels),
    };
    const [url] = await this.bucket
      .file(gcsPath)
      .getSignedUrl({ version: "v4", action: "write", expires: expiresAt, extensionHeaders: headers });

    return { url, headers };
  }

  async setLabels(
    gcsPath: string,
    labels: Record<string, string>,
    ifMetageneration: string,
  ): Promise<"saved" | "changed meanwhile"> {
    try {
      await this.bucket.file(gcsPath).setMetadata({ metadata: labels }, { ifMetagenerationMatch: ifMetageneration });
      return "saved";
    } catch (error) {
      if (isApiError(error, 412) || isApiError(error, 404)) {
        return "changed meanwhile";
      }

      throw error;
    }
  }

  async removeDownloadToken(gcsPath: string): Promise<void> {
    await this.bucket.file(gcsPath).setMetadata({ metadata: { [downloadTokenLabelName]: null } });
  }

  async remove(gcsPath: string, ifUnchangedSince?: ObjectVersion): Promise<void> {
    // The library would send undefined as an empty condition.
    const conditions = ifUnchangedSince && {
      ifGenerationMatch: ifUnchangedSince.generation,
      ifMetagenerationMatch: ifUnchangedSince.metageneration,
    };
    await this.bucket.file(gcsPath).delete({ ignoreNotFound: true, ...conditions });
  }
}
