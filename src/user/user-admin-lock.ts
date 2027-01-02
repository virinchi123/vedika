import { isAllowed } from "../access/permissions.js";
import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { lockFor } from "../lib/advisory-locks.js";
import { prisma } from "../lib/prisma.js";
import { toRoles, userRolesSelect } from "./user-roles.js";

// Makes changes to users and roles run one at a time. The lock is released when the transaction ends.
export const lockUserAdministration = (transactionClient: Prisma.TransactionClient): Promise<void> =>
  lockFor(transactionClient, "userAdministration");

export const withUserAdminLock = async <T>(
  actorUserId: string,
  work: (transactionClient: Prisma.TransactionClient) => Promise<T>,
): Promise<T> => {
  return prisma.$transaction(async (transactionClient) => {
    await lockUserAdministration(transactionClient);

    // Read after taking the lock, because a role may have been removed while waiting for it.
    const actor = await transactionClient.user.findUnique({ where: { id: actorUserId }, select: userRolesSelect });

    if (actor === null || !isAllowed(toRoles(actor), "users.manage")) {
      throw new HttpError(403, "You are not authorized to perform this action.");
    }

    return work(transactionClient);
  });
};
