import type { Prisma, UserAuditAction } from "../generated/prisma/client.js";

export const recordUserAudit = async (
  transactionClient: Prisma.TransactionClient,
  {
    action,
    actor,
    target,
    detail,
  }: {
    action: UserAuditAction;
    actor: { id: string | null; name: string };
    target: { id: string; name: string | null; phoneNumber: string | null };
    detail?: string;
  },
): Promise<void> => {
  await transactionClient.userAuditEvent.create({
    data: {
      action,
      actorUserId: actor.id,
      actorName: actor.name,
      targetUserId: target.id,
      targetName: target.name,
      targetPhoneNumber: target.phoneNumber,
      detail,
    },
  });
};
