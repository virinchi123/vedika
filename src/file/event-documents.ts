import { extname } from "node:path/posix";

import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { FileGetPayload, FileSelect } from "../generated/prisma/models/File.js";
import { notADocumentOfEventError } from "../stored-file/stored-file.paths.js";

export type EventDocumentChanges = {
  add: { gcsPath: string; extension: string; originalName: string }[];
  removePaths: string[];
};

export const fileUseSelect = {
  eventBookingId: true,
  servicePackageId: true,
  _count: { select: { callRecords: true, voiceNotes: true } },
} satisfies FileSelect;

type FileUse = FileGetPayload<{ select: typeof fileUseSelect }>;

/** A file can also belong to another event, a service package, a call recording or a voice note. */
export const isDocumentOfEvent = (file: FileUse, eventBookingId: string): boolean =>
  file.eventBookingId === eventBookingId &&
  file.servicePackageId === null &&
  file._count.callRecords === 0 &&
  file._count.voiceNotes === 0;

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
  const removed = removePaths.map((gcsPath) => ({ gcsPath, extension: extname(gcsPath).slice(1).toLowerCase() }));
  await tx.file.createMany({
    data: [...add, ...removed].map((file) => ({ ...file, eventBookingId })),
    skipDuplicates: true,
  });

  // Waits for payments that are being saved with one of these files as their proof, and lets later ones wait.
  await tx.$queryRaw`SELECT "id" FROM "File" WHERE "gcsPath" = ANY(${paths}) ORDER BY "id" FOR UPDATE`;
  const files = await tx.file.findMany({
    where: { gcsPath: { in: paths } },
    select: {
      ...fileUseSelect,
      gcsPath: true,
      removedAt: true,
      payments: { where: { removedAt: null }, select: { id: true }, take: 1 },
    },
  });

  if (files.some((file) => !isDocumentOfEvent(file, eventBookingId))) {
    throw notADocumentOfEventError();
  }

  if (files.some(({ payments }) => payments.length > 0)) {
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
