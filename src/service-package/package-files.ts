import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { assertNoControlCharacters, ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import { getFirstTime } from "../lib/listing.js";

export type NewPackageFile = {
  gcsPath: string;
  extension: string;
  originalName: string;
  sizeInBytes: number;
};

export type PackageFileChanges = {
  addFiles: NewPackageFile[];
  removeFileIds: string[];
};

const maxFiles = 10;
const maxSizeInBytes = 10 * 1024 * 1024;
const allowedExtensions = ["pdf", "jpg", "jpeg", "png", "doc", "docx"];
const pathPattern = /^documents\/service-packages\/[A-Za-z0-9_-]{1,64}\.([A-Za-z0-9]+)$/;

export const packageFileConflictMessages = {
  gcsPath: "A file with that gcsPath already exists.",
} as const;

export const parseSizeInBytes = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "sizeInBytes must be a non-negative integer.");
  }

  return value;
};

export const parsePackageFileSize = (value: unknown): number => {
  const sizeInBytes = parseSizeInBytes(value);

  if (sizeInBytes === 0) {
    throw new HttpError(400, "An attachment is empty.");
  }

  if (sizeInBytes > maxSizeInBytes) {
    throw new HttpError(400, "Each attachment must be 10 MB or smaller.");
  }

  return sizeInBytes;
};

export const parsePackageFilePath = (gcsPath: unknown): { gcsPath: string; extension: string } => {
  const extension = typeof gcsPath === "string" ? pathPattern.exec(gcsPath)?.[1] : undefined;

  if (typeof gcsPath !== "string" || extension === undefined) {
    throw new HttpError(400, "gcsPath is invalid.");
  }

  if (!allowedExtensions.includes(extension)) {
    throw new HttpError(400, "Attachments must be PDF, JPG, PNG, DOC or DOCX files.");
  }

  return { gcsPath, extension };
};

export const parseNewPackageFile = (value: unknown, itemName: string): NewPackageFile => {
  const file = ensureObject(value, itemName);
  const { gcsPath, extension } = parsePackageFilePath(file.gcsPath);
  const originalName = ensureRequiredString(file.originalName, "originalName");
  assertNoControlCharacters(originalName, "originalName");

  return { gcsPath, extension, originalName, sizeInBytes: parsePackageFileSize(file.sizeInBytes) };
};

// Call this only while the package is locked. The same changes can be saved again: a file that is already removed or
// attached is skipped. Gives the paths of the files that it removed: delete them only once the transaction has ended.
export const savePackageFiles = async (
  transactionClient: Prisma.TransactionClient,
  servicePackageId: string,
  { addFiles, removeFileIds }: PackageFileChanges,
): Promise<string[]> => {
  const removed = await transactionClient.file.findMany({
    where: { id: { in: removeFileIds } },
    select: { servicePackageId: true, gcsPath: true },
  });

  if (removed.some((file) => file.servicePackageId !== servicePackageId)) {
    throw new HttpError(404, "Attachment not found.");
  }

  await transactionClient.file.deleteMany({ where: { id: { in: removeFileIds }, servicePackageId } });

  const kept = await transactionClient.file.findMany({
    where: { servicePackageId },
    select: { gcsPath: true, createdAt: true },
  });
  const keptPaths = new Set(kept.map(({ gcsPath }) => gcsPath));
  // By path, so a file that is listed twice is added once.
  const added = new Map(addFiles.filter(({ gcsPath }) => !keptPaths.has(gcsPath)).map((file) => [file.gcsPath, file]));

  if (kept.length + added.size > maxFiles) {
    throw new HttpError(400, `A service package can have at most ${maxFiles} attachments.`);
  }

  const firstTime = getFirstTime(kept);

  await transactionClient.file.createMany({
    data: [...added.values()].map((file, index) => ({
      ...file,
      servicePackageId,
      createdAt: new Date(firstTime + index),
    })),
  });

  return removed.map(({ gcsPath }) => gcsPath);
};
