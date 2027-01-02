import { HttpError } from "../auth/http-error.js";
import { releaseFile } from "../file/release-file.js";
import { isStillRemoved } from "../file/removed-files.js";
import { getErrorCode } from "../lib/error-code.js";
import { prisma } from "../lib/prisma.js";
import { withRecordedName } from "./document-name.js";
import { draftState, restoredAtLabelName } from "./stored-file.labels.js";
import { isRegistrablePath, readEventFolder, readExtension } from "./stored-file.paths.js";
import {
  GoogleStoredFileStorage,
  type StoredFile,
  type StoredFileStorage,
  type StoredObject,
} from "./stored-file.storage.js";
import type {
  StoredFileDeletionInput,
  StoredFileListInput,
  StoredFileUploadInput,
  VoiceNoteBindingInput,
} from "./stored-file.validation.js";
import { hasSettled } from "./unused-file-rules.js";
import { decideBinding, isBound } from "./voice-note-binding.js";

export type StoredFileLink = { url: string; expiresAt: string };
export type StoredFileUpload = StoredFileLink & { headers: Record<string, string> };

const readLinkLifetimeMs = 10 * 60 * 1000;
const uploadLinkLifetimeMs = 15 * 60 * 1000;
const maxRepeatedReads = 3;
// mp4, webm, ogg and 3gp are voice notes here.
const contentTypes = new Map([
  ["pdf", "application/pdf"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
  ["gif", "image/gif"],
  ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["m4a", "audio/mp4"],
  ["mp4", "audio/mp4"],
  ["aac", "audio/aac"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["webm", "audio/webm"],
  ["ogg", "audio/ogg"],
  ["3gp", "audio/3gpp"],
  ["caf", "audio/x-caf"],
]);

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

export const listFolder = async (prefix: string): Promise<StoredObject[]> => {
  const files = await callStorage("list", () => storage.list(prefix));

  // A name that ends with a slash is an empty folder made in Google's console.
  return files.filter(({ gcsPath }) => !gcsPath.endsWith("/"));
};

// The rows are read after the storage, so a document that is saved in between is listed, and one that is removed isn't.
const readSavedFiles = async (files: StoredObject[]): Promise<StoredObject[]> => {
  const rows = await prisma.file.findMany({
    where: { gcsPath: { in: files.map(({ gcsPath }) => gcsPath) } },
    select: { gcsPath: true, originalName: true, removedAt: true },
  });
  const rowByPath = new Map(rows.map((row) => [row.gcsPath, row]));

  return files
    .filter(({ gcsPath, labels }) => {
      const row = rowByPath.get(gcsPath);

      return row === undefined ? labels.state !== draftState : row.removedAt === null;
    })
    .map((file) => ({ ...file, labels: withRecordedName(file.labels, rowByPath.get(file.gcsPath)?.originalName) }));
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

  return (await readSavedFiles(files))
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

const boundElsewhere = (): HttpError => new HttpError(409, "The voice note belongs to another recording.");

export const createStoredFileUpload = async ({
  gcsPath,
  extension,
  sizeInBytes,
  labels,
}: StoredFileUploadInput): Promise<StoredFileUpload> => {
  const file = await callStorage("find", () => storage.find(gcsPath));

  if (file !== null && isBound(file.labels)) {
    throw boundElsewhere();
  }

  const expiresAt = new Date(Date.now() + uploadLinkLifetimeMs);
  const { url, headers } = await callStorage("signUpload", () =>
    storage.signUpload({
      gcsPath,
      contentType: contentTypes.get(extension) ?? "application/octet-stream",
      sizeInBytes,
      labels,
      replaces: file,
      expiresAt,
    }),
  );

  return { url, headers, expiresAt: expiresAt.toISOString() };
};

export const bindVoiceNote = async ({ gcsPath, ...binding }: VoiceNoteBindingInput): Promise<StoredFile> => {
  for (let repeatedReads = 0; repeatedReads <= maxRepeatedReads; repeatedReads += 1) {
    const file = await callStorage("find", () => storage.find(gcsPath));

    if (file === null) {
      break;
    }

    const decision = decideBinding(file.labels, gcsPath, binding);

    if (decision === "refuse") {
      break;
    }

    if (decision === "already bound") {
      return toStoredFile(file);
    }

    const labels = { interactionId: binding.interactionId, voiceNoteId: binding.voiceNoteId };
    const result = await callStorage("setLabels", () => storage.setLabels(gcsPath, labels, file.metageneration));

    if (result === "saved") {
      return toStoredFile({ ...file, labels: { ...file.labels, ...labels } });
    }
  }

  throw boundElsewhere();
};

/**
 * Records a path that has no record yet as removed, so that nothing can be saved with it afterwards. False if it has
 * one. Waits for a request that is saving the path at the moment.
 */
const recordAsRemoved = async (gcsPath: string): Promise<boolean> => {
  const folder = readEventFolder(gcsPath);
  const eventBooking =
    folder === null ? null : await prisma.eventBooking.findUnique({ where: { id: folder }, select: { id: true } });
  const { count } = await prisma.file.createMany({
    data: [
      { gcsPath, extension: readExtension(gcsPath), eventBookingId: eventBooking?.id ?? null, removedAt: new Date() },
    ],
    skipDuplicates: true,
  });

  return count === 1;
};

/** Leaves a file that was registered or uploaded again since it was read. */
const removeUnlessChanged = (file: StoredObject): Promise<void> =>
  callStorage("remove", async () => {
    try {
      await storage.remove(file.gcsPath, file);
    } catch (error) {
      if (getErrorCode(error) !== 412) {
        throw error;
      }
    }
  });

/**
 * Leaves a path that has a record. With `onlyIfSettled` it also leaves a file that was uploaded so recently that the
 * request that saves it may still be on its way.
 */
export const deleteUnsavedFile = async (
  gcsPath: string,
  { onlyIfSettled }: { onlyIfSettled: boolean },
): Promise<void> => {
  // Read before the record is made: whoever takes the path back after that changes the file's version.
  const file = await callStorage("find", () => storage.find(gcsPath));

  if (file === null || (onlyIfSettled && !hasSettled(file, Date.now()))) {
    return;
  }

  if (await recordAsRemoved(gcsPath)) {
    await removeUnlessChanged(file);
  }
};

/**
 * Also succeeds if the file is already gone, or stays: as the proof of a payment, or because `onlyIfUnsaved` is set and
 * the path has a record.
 */
export const deleteStoredFile = async ({ gcsPath, onlyIfUnsaved }: StoredFileDeletionInput): Promise<void> => {
  if (onlyIfUnsaved) {
    return deleteUnsavedFile(gcsPath, { onlyIfSettled: false });
  }

  // Read first, as above. A failure is only thrown once the document is recorded as removed.
  const [reading] = await Promise.allSettled([callStorage("find", () => storage.find(gcsPath))]);
  const isGone = reading.status === "fulfilled" && reading.value === null;
  const isNewlyRecorded = !isGone && isRegistrablePath(gcsPath) && (await recordAsRemoved(gcsPath));

  if (!isNewlyRecorded && !(await releaseFile(gcsPath))) {
    return;
  }

  if (reading.status === "rejected") {
    throw reading.reason;
  }

  if (reading.value !== null) {
    await removeUnlessChanged(reading.value);
  }
};

/** Deletes the file of a document that `findRemovedFiles` gave, unless the document is needed again by now. */
export const deleteRemovedFile = async (gcsPath: string): Promise<void> => {
  // Read before the record is: whoever brings the document back after that changes the file's version, and whoever began
  // to just before has left the time on it.
  const file = await callStorage("find", () => storage.find(gcsPath));

  if (file !== null && hasSettled(file, Date.now()) && (await isStillRemoved(gcsPath))) {
    await removeUnlessChanged(file);
  }
};

/**
 * Gives a function that deletes the file as it is now. However late it runs, it leaves a file that was uploaded again
 * or kept with `keepStoredFile` in the meantime.
 */
export const prepareDeletion = async (gcsPath: string): Promise<() => Promise<void>> => {
  const file = await callStorage("find", () => storage.find(gcsPath));

  return async () => {
    if (file !== null) {
      await callStorage("remove", () => storage.remove(gcsPath, file));
    }
  };
};

/** Saves the file from every deletion that was prepared before. False if the file isn't there, or keeps changing. */
export const keepStoredFile = async (gcsPath: string): Promise<boolean> => {
  for (let repeatedReads = 0; repeatedReads <= maxRepeatedReads; repeatedReads += 1) {
    const file = await callStorage("find", () => storage.find(gcsPath));

    if (file === null) {
      return false;
    }

    // Any new label makes this another version of the file. `hasSettled` reads the time of this one.
    const labels = { [restoredAtLabelName]: new Date().toISOString() };

    if ((await callStorage("setLabels", () => storage.setLabels(gcsPath, labels, file.metageneration))) === "saved") {
      return true;
    }
  }

  return false;
};
