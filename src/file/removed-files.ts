import type { FileWhereInput } from "../generated/prisma/models/File.js";
import { prisma } from "../lib/prisma.js";
import { lockFiles } from "./file-use.js";

/** Every payment counts as a use, because a payment that was removed keeps its proof. */
const removedWithoutUse = {
  removedAt: { not: null },
  servicePackageId: null,
  payments: { none: {} },
  callRecords: { none: {} },
  voiceNotes: { none: {} },
} satisfies FileWhereInput;

/** The records of removed documents that nothing uses. Their files may be gone already. */
export const findRemovedFiles = (): Promise<{ id: string; gcsPath: string }[]> =>
  prisma.file.findMany({ where: removedWithoutUse, orderBy: { id: "asc" }, select: { id: true, gcsPath: true } });

/** Whether the document is one of `findRemovedFiles` by now. Waits for a request that is changing its record. */
export const isStillRemoved = (gcsPath: string): Promise<boolean> =>
  prisma.$transaction(async (tx) => {
    await lockFiles(tx, [gcsPath]);

    return (await tx.file.count({ where: { ...removedWithoutUse, gcsPath } })) === 1;
  });
