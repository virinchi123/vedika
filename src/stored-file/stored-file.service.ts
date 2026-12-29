import { HttpError } from "../auth/http-error.js";
import {
  GoogleStoredFileStorage,
  type StoredFile,
  type StoredFileStorage,
  type StoredObject,
} from "./stored-file.storage.js";
import type { StoredFileListInput } from "./stored-file.validation.js";

export type StoredFileLink = { url: string; expiresAt: string };

const readLinkLifetimeMs = 10 * 60 * 1000;

let storage: StoredFileStorage = new GoogleStoredFileStorage();

export const setStoredFileStorageForTesting = (testStorage: StoredFileStorage): void => {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The file storage can only be replaced with NODE_ENV=test.");
  }

  storage = testStorage;
};

export const resetStoredFileStorageForTesting = (): void => {
  storage = new GoogleStoredFileStorage();
};

const getErrorCode = (error: unknown): number | string => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };

  if (typeof code === "number" || (typeof code === "string" && /^E[A-Z0-9_]+$/.test(code))) {
    return code;
  }

  return typeof status === "number" ? status : "unclassified";
};

const callStorage = async <TResult>(
  operation: keyof StoredFileStorage,
  call: () => Promise<TResult>,
): Promise<TResult> => {
  try {
    return await call();
  } catch (error) {
    // Never the message: it can contain a path, and so a phone number, or a link.
    console.error(
      "[stored-files] storage request failed",
      JSON.stringify({
        operation,
        errorClass: error instanceof Error ? error.constructor.name : "unclassified",
        errorCode: getErrorCode(error),
      }),
    );

    throw new HttpError(502, "File storage could not be reached.");
  }
};

const toStoredFile = ({ gcsPath, sizeInBytes, contentType, createdAt, labels }: StoredObject): StoredFile => ({
  gcsPath,
  sizeInBytes,
  contentType,
  createdAt,
  labels,
});

const listFolder = async (prefix: string): Promise<StoredObject[]> => {
  const files = await callStorage("list", () => storage.list(prefix));

  // A name that ends with a slash is an empty folder made in Google's console.
  return files.filter(({ gcsPath }) => !gcsPath.endsWith("/"));
};

/** Newest first. */
export const listStoredFiles = async ({ eventBookingId, kind }: StoredFileListInput): Promise<StoredFile[]> => {
  const documentFolder = `documents/${eventBookingId}/`;
  const voiceNoteFolder = `${documentFolder}voice-notes/`;
  const files =
    kind === "voice-notes"
      ? (await Promise.all([listFolder(`walk-ins/${eventBookingId}/`), listFolder(voiceNoteFolder)])).flat()
      : (await listFolder(documentFolder)).filter(
          ({ gcsPath, labels }) => !gcsPath.startsWith(voiceNoteFolder) && labels.documentKind !== "voice-note",
        );

  return files
    .sort((first, second) => Date.parse(second.createdAt) - Date.parse(first.createdAt))
    .map(toStoredFile);
};

export const getStoredFile = async (gcsPath: string): Promise<StoredFile | null> => {
  const file = await callStorage("find", () => storage.find(gcsPath));

  return file === null ? null : toStoredFile(file);
};

export const createStoredFileLink = async (gcsPath: string): Promise<StoredFileLink | null> => {
  const file = await callStorage("find", () => storage.find(gcsPath));

  if (file === null) {
    return null;
  }

  // Before signing, because the answer to the new link contains the file's labels.
  if (file.hasDownloadToken) {
    await callStorage("removeDownloadToken", () => storage.removeDownloadToken(gcsPath));
  }

  const expiresAt = new Date(Date.now() + readLinkLifetimeMs);
  const url = await callStorage("signRead", () => storage.signRead(gcsPath, expiresAt));

  return { url, expiresAt: expiresAt.toISOString() };
};
