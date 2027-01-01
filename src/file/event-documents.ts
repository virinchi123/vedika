import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { notADocumentOfEventError, readExtension } from "../stored-file/stored-file.paths.js";
import { isDocumentOfEvent, isPaymentProof, lockFiles } from "./file-use.js";

export type EventDocumentChanges = {
  add: { gcsPath: string; extension: string; originalName: string }[];
  removePaths: string[];
};

/**
 * Attaches documents that are already stored, and marks others as removed. Delete the objects of those only once the
 * transaction has ended. The same changes can be saved again.
 */
export const saveEventDocuments = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  { add, removePaths }: EventDocumentChanges,
): Promise<void> => {
  const paths = [...add.map(({ gcsPath }) => gcsPath), ...removePaths];

  if (paths.length === 0) {
    return;
  }

  // Every document in the storage is listed unless its row says that it was removed, so those that go need one too.
  const removed = removePaths.map((gcsPath) => ({ gcsPath, extension: readExtension(gcsPath) }));
  await tx.file.createMany({
    data: [...add, ...removed].map((file) => ({ ...file, eventBookingId })),
    skipDuplicates: true,
  });

  const files = await lockFiles(tx, paths);

  if (files.some((file) => !isDocumentOfEvent(file, eventBookingId))) {
    throw notADocumentOfEventError();
  }

  if (files.some(isPaymentProof)) {
    throw new HttpError(400, "This file is the proof of a payment, so it can't be changed here.", "PAYMENT_PROOF");
  }

  // Its object may be gone, or is about to be.
  const removedPaths = new Set(files.filter(({ removedAt }) => removedAt !== null).map(({ gcsPath }) => gcsPath));
  const removedBefore = add.find(({ gcsPath }) => removedPaths.has(gcsPath));

  if (removedBefore !== undefined) {
    throw new HttpError(
      409,
      `${removedBefore.originalName} was removed from this event. Add it again.`,
      "DOCUMENT_REMOVED",
    );
  }

  await tx.file.updateMany({
    where: { gcsPath: { in: removePaths }, removedAt: null },
    data: { removedAt: new Date() },
  });
};
