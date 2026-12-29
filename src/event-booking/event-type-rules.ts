import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";

// Nobody can disable this type until the transaction ends, so it must be the one that writes the event.
const assertTypeEnabled = async (
  tx: Prisma.TransactionClient,
  eventTypeId: string,
  disabledStatusCode: 400 | 409,
): Promise<void> => {
  const [eventType] = await tx.$queryRaw<Array<{ enabled: boolean }>>`
    SELECT "enabled" FROM "EventType" WHERE "id" = ${eventTypeId} FOR SHARE
  `;

  if (eventType === undefined) {
    throw new HttpError(404, "Event type not found.");
  }

  if (!eventType.enabled) {
    throw new HttpError(disabledStatusCode, "This event type is disabled. Choose another.");
  }
};

// A refusal is 400 here, because the app reads 409 as "the event may already exist".
export const assertTypeForNewEvent = (tx: Prisma.TransactionClient, eventTypeId: string): Promise<void> =>
  assertTypeEnabled(tx, eventTypeId, 400);

export const assertTypeChangeAllowed = async (
  tx: Prisma.TransactionClient,
  currentTypeId: string,
  nextTypeId: string,
): Promise<void> => {
  if (nextTypeId !== currentTypeId) {
    await assertTypeEnabled(tx, nextTypeId, 409);
  }
};
