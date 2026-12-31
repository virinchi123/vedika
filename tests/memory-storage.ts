import type { ObjectVersion, StoredFileStorage, StoredObject } from "../src/stored-file/stored-file.storage.js";

/** The stored files of a test, without a request to Google. */
export class MemoryStorage implements StoredFileStorage {
  readonly files = new Map<string, StoredObject>();
  readonly failures = new Map<keyof StoredFileStorage, unknown>();
  readonly calls: (keyof StoredFileStorage)[] = [];
  /** Runs just before labels are saved, like a change by someone else. */
  beforeSetLabels: () => void = () => undefined;
  /** Runs just before a file is deleted. */
  beforeRemove: () => Promise<void> = async () => undefined;

  add(path: string, file: Partial<StoredObject> = {}): void {
    this.files.set(path, {
      gcsPath: path,
      sizeInBytes: 5,
      contentType: "application/pdf",
      createdAt: "2026-12-29T10:00:00.000Z",
      labels: {},
      generation: "1",
      metageneration: "1",
      hasDownloadToken: false,
      ...file,
    });
  }

  private start(operation: keyof StoredFileStorage): void {
    this.calls.push(operation);

    if (this.failures.has(operation)) {
      throw this.failures.get(operation);
    }
  }

  async list(prefix: string): Promise<StoredObject[]> {
    this.start("list");
    return [...this.files.values()].filter((file) => file.gcsPath.startsWith(prefix));
  }

  async find(path: string): Promise<StoredObject | null> {
    this.start("find");
    return this.files.get(path) ?? null;
  }

  // The link shows whether the file still had its download token when it was signed.
  async signRead(path: string, expiresAt: Date): Promise<string> {
    this.start("signRead");
    const query = new URLSearchParams({
      expiresAt: expiresAt.toISOString(),
      hasDownloadToken: String(this.files.get(path)?.hasDownloadToken),
    });
    return `https://storage.example/${path}?${query}`;
  }

  // Only for the access and failure tests. The others sign with Google's library.
  async signUpload(): Promise<{ url: string; headers: Record<string, string> }> {
    this.start("signUpload");
    return { url: "https://storage.example/upload", headers: {} };
  }

  async setLabels(
    path: string,
    labels: Record<string, string>,
    ifMetageneration: string,
  ): Promise<"saved" | "changed meanwhile"> {
    this.start("setLabels");
    this.beforeSetLabels();
    const file = this.files.get(path);

    if (file?.metageneration !== ifMetageneration) {
      return "changed meanwhile";
    }

    this.change(path, { labels: { ...file.labels, ...labels } });
    return "saved";
  }

  change(path: string, changes: Partial<StoredObject>): void {
    const file = this.files.get(path)!;
    this.files.set(path, { ...file, ...changes, metageneration: String(Number(file.metageneration) + 1) });
  }

  async removeDownloadToken(path: string): Promise<void> {
    this.start("removeDownloadToken");
    this.change(path, { hasDownloadToken: false });
  }

  async remove(path: string, ifUnchangedSince?: ObjectVersion): Promise<void> {
    this.start("remove");
    await this.beforeRemove();
    const file = this.files.get(path);

    if (
      file !== undefined &&
      ifUnchangedSince !== undefined &&
      (file.generation !== ifUnchangedSince.generation || file.metageneration !== ifUnchangedSince.metageneration)
    ) {
      throw Object.assign(new Error("The file was changed."), { code: 412 });
    }

    this.files.delete(path);
  }
}
