import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";
import { lockFiles, readLastingUse } from "./file-use.js";

/**
 * Call this before the file at this path is deleted. Refuses while something still needs it, and otherwise records it as
 * removed, so that no payment can take it as its proof. Older apps remove a saved document from its event this way.
 */
export const releaseFile = (gcsPath: string): Promise<void> =>
  prisma.$transaction(async (tx) => {
    const [file] = await lockFiles(tx, [gcsPath]);

    if (file === undefined) {
      return;
    }

    const use = readLastingUse(file);

    if (use !== null) {
      throw new HttpError(409, `This file is ${use}, so it can't be deleted.`);
    }

    await tx.file.updateMany({ where: { gcsPath, removedAt: null }, data: { removedAt: new Date() } });
  });
