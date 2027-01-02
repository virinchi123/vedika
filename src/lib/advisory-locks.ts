import type { Prisma } from "../generated/prisma/client.js";

// Any fixed numbers work, as long as they all differ. They never change: during a release the previous version runs
// beside the new one, and the two have to wait for each other.
const lockKeys = {
  userAdministration: 1_920_001,
  eventStatusChanges: 1_920_002,
  eventTypeChanges: 1_920_003,
  servicePackageChanges: 1_920_004,
} as const;

/** Waits until no other transaction has this lock. It is released when the transaction ends. */
export const lockFor = async (tx: Prisma.TransactionClient, name: keyof typeof lockKeys): Promise<void> => {
  // $queryRaw can't read this function's void result.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKeys[name]}::bigint)`;
};
