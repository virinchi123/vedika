import { isHttpError } from "../auth/http-error.js";
import { findRemovedFiles } from "../file/removed-files.js";
import { prisma } from "../lib/prisma.js";
import { deleteRemovedFile, deleteUnsavedFile, listFolder } from "./stored-file.service.js";
import { canHoldRemovedFile, hasSettled, isUnsavedUpload } from "./unused-file-rules.js";

// Recordings and walk-in voice notes are outside it.
const searchedFolder = "documents/";

export type UnusedFiles = {
  /** Documents that were removed, and uploads that an earlier run recorded as removed but couldn't delete. */
  removed: { id: string; gcsPath: string }[];
  /** Uploads that were never saved, so they have no record. */
  unsavedPaths: string[];
};

/** Finds the stored files that nobody uses, and changes nothing. */
export const findUnusedFiles = async (): Promise<UnusedFiles> => {
  // The records are read after the storage, so an upload that is saved in between has one.
  const files = (await listFolder(searchedFolder)).filter((file) => hasSettled(file, Date.now()));
  const removed = await findRemovedFiles();
  const recorded = await prisma.file.findMany({
    where: { gcsPath: { startsWith: searchedFolder } },
    select: { gcsPath: true },
  });
  const storedPaths = new Set(files.map(({ gcsPath }) => gcsPath));
  const recordedPaths = new Set(recorded.map(({ gcsPath }) => gcsPath));

  return {
    removed: removed.filter(({ gcsPath }) => storedPaths.has(gcsPath) && canHoldRemovedFile(gcsPath)),
    unsavedPaths: files
      .filter((file) => isUnsavedUpload(file) && !recordedPaths.has(file.gcsPath))
      .map(({ gcsPath }) => gcsPath),
  };
};

/**
 * Deletes these files, except those that are needed again by now. Counts the failures of the storage, which are logged
 * there, and goes on. The next search finds these files again.
 */
export const deleteUnusedFiles = async ({ removed, unsavedPaths }: UnusedFiles): Promise<{ failed: number }> => {
  const deletions = [
    ...removed.map(({ gcsPath }) => () => deleteRemovedFile(gcsPath)),
    ...unsavedPaths.map((gcsPath) => () => deleteUnsavedFile(gcsPath, { onlyIfSettled: true })),
  ];
  let failed = 0;

  for (const deleteFile of deletions) {
    try {
      await deleteFile();
    } catch (error) {
      if (!isHttpError(error)) {
        throw error;
      }

      failed += 1;
    }
  }

  return { failed };
};
