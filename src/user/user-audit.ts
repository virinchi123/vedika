import type { Prisma, UserAuditAction } from "../generated/prisma/client.js";

type UserAuditInput = {
  action: UserAuditAction;
  actor: { id: string | null; name: string };
  target: { id: string; name: string | null; phoneNumber: string | null };
  detail?: string;
};

const toUserAuditRow = ({ action, actor, target, detail }: UserAuditInput): Prisma.UserAuditEventCreateManyInput => ({
  action,
  actorUserId: actor.id,
  actorName: actor.name,
  targetUserId: target.id,
  targetName: target.name,
  targetPhoneNumber: target.phoneNumber,
  detail,
});

export const recordUserAudit = async (
  transactionClient: Prisma.TransactionClient,
  input: UserAuditInput,
): Promise<void> => {
  await transactionClient.userAuditEvent.create({ data: toUserAuditRow(input) });
};

// One statement for all of them, so a large change doesn't hold the lock for long.
export const recordUserAudits = async (
  transactionClient: Prisma.TransactionClient,
  inputs: UserAuditInput[],
): Promise<void> => {
  await transactionClient.userAuditEvent.createMany({ data: inputs.map(toUserAuditRow) });
};
