import type { Prisma } from "../generated/prisma/client.js";
import type { FileGetPayload, FileSelect } from "../generated/prisma/models/File.js";

export const fileUseSelect = {
  eventBookingId: true,
  servicePackageId: true,
  _count: { select: { callRecords: true, voiceNotes: true } },
} satisfies FileSelect;

const lockedFileSelect = {
  ...fileUseSelect,
  gcsPath: true,
  originalName: true,
  removedAt: true,
  payments: { where: { removedAt: null }, select: { id: true }, take: 1 },
} satisfies FileSelect;

type FileUse = FileGetPayload<{ select: typeof fileUseSelect }>;
export type LockedFile = FileGetPayload<{ select: typeof lockedFileSelect }>;

/** A file can also belong to another event, a service package, a call recording or a voice note. */
export const isDocumentOfEvent = (file: FileUse, eventBookingId: string): boolean =>
  file.eventBookingId === eventBookingId &&
  file.servicePackageId === null &&
  file._count.callRecords === 0 &&
  file._count.voiceNotes === 0;

/**
 * The records of these paths, without those that have none. Waits for payments that are being saved with one of these
 * files as their proof, and lets later ones wait until the transaction ends.
 */
export const lockFiles = async (tx: Prisma.TransactionClient, gcsPaths: string[]): Promise<LockedFile[]> => {
  await tx.$queryRaw`SELECT "id" FROM "File" WHERE "gcsPath" = ANY(${gcsPaths}) ORDER BY "id" FOR UPDATE`;

  // A query of its own, because the one that locks doesn't see payments that were saved while it waited.
  return tx.file.findMany({ where: { gcsPath: { in: gcsPaths } }, select: lockedFileSelect });
};

export const isPaymentProof = ({ payments }: Pick<LockedFile, "payments">): boolean => payments.length > 0;

/** What keeps a file from being deleted, or null. A document of an event can go. */
export const readLastingUse = (file: LockedFile): string | null => {
  if (isPaymentProof(file)) {
    return "the proof of a payment";
  }

  if (file.servicePackageId !== null) {
    return "an attachment of a service package";
  }

  return file._count.voiceNotes > 0 ? "the voice note of an interaction" : null;
};
