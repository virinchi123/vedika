import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";
import { isPaymentProof, lockFiles, readLastingUse } from "./file-use.js";

/**
 * Call this before the file at this path is deleted. Refuses while a service package or an interaction still needs it.
 * False for the proof of a payment, which stays as it is: older apps delete it once they have registered another file,
 * and need an answer without an error. Otherwise records the file as removed, so that no payment can take it as its
 * proof. Older apps remove a saved document from its event this way.
 */
export const releaseFile = (gcsPath: string): Promise<boolean> =>
  prisma.$transaction(async (tx) => {
    const [file] = await lockFiles(tx, [gcsPath]);

    if (file === undefined) {
      return true;
    }

    const use = readLastingUse(file);

    if (use !== null) {
      throw new HttpError(409, `This file is ${use}, so it can't be deleted.`);
    }

    if (isPaymentProof(file)) {
      return false;
    }

    await tx.file.updateMany({ where: { gcsPath, removedAt: null }, data: { removedAt: new Date() } });

    return true;
  });
