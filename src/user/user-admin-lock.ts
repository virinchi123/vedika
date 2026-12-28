import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";

// Any fixed number works, as long as nothing else in this database locks the same one.
const userAdministrationLockKey = 1_920_001;

// Makes changes to users and roles run one at a time. The lock is released when the transaction ends.
export const lockUserAdministration = async (transactionClient: Prisma.TransactionClient): Promise<void> => {
  // $queryRaw can't read this function's void result.
  await transactionClient.$executeRaw`SELECT pg_advisory_xact_lock(${userAdministrationLockKey}::bigint)`;
};

export const withUserAdminLock = async <T>(
  actorUserId: string,
  work: (transactionClient: Prisma.TransactionClient) => Promise<T>,
): Promise<T> => {
  return prisma.$transaction(async (transactionClient) => {
    await lockUserAdministration(transactionClient);

    // Read after taking the lock, because the role may have been removed while waiting for it.
    const adminRole = await transactionClient.userRole.findUnique({
      where: { userId_role: { userId: actorUserId, role: "ADMIN" } },
    });

    if (adminRole === null) {
      throw new HttpError(403, "You are not authorized to perform this action.");
    }

    return work(transactionClient);
  });
};
