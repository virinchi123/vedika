import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { hasSameExtension, readDocumentName } from "../stored-file/document-name.js";
import { draftState } from "../stored-file/stored-file.labels.js";
import type { StoredFile } from "../stored-file/stored-file.storage.js";
import type { LockedFile } from "./file-use.js";

/** `stored` is null when there is no file at the path. */
export type DocumentRename = { gcsPath: string; originalName: string; stored: StoredFile | null };

/** Whether the event has this document even if it has no record. */
export const isListedWithoutRecord = ({ stored }: DocumentRename): boolean =>
  stored !== null && stored.labels.state !== draftState;

/** Skips the documents that the event doesn't have any more. */
export const renameDocuments = async (
  tx: Prisma.TransactionClient,
  lockedFiles: LockedFile[],
  renames: DocumentRename[],
): Promise<void> => {
  const presentFiles = new Map(
    lockedFiles.filter(({ removedAt }) => removedAt === null).map((file) => [file.gcsPath, file]),
  );

  for (const { gcsPath, originalName, stored } of renames) {
    const file = presentFiles.get(gcsPath);

    if (file === undefined || stored === null) {
      continue;
    }

    const currentName = readDocumentName(stored, file.originalName);

    if (!hasSameExtension(currentName, originalName)) {
      throw new HttpError(400, `The new name of ${currentName} must keep its file extension.`);
    }

    await tx.file.update({ where: { gcsPath }, data: { originalName }, select: { id: true } });
  }
};
