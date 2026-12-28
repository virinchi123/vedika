import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";

type LockedEventStatus = { id: string; enabled: boolean };

// Nobody can disable these statuses until the transaction ends, so it must be the one that writes the event. They are
// locked in the order in which saveEventStatusChanges locks them, because two different orders could end in a deadlock.
const lockEventStatuses = (tx: Prisma.TransactionClient, ids: string[]): Promise<LockedEventStatus[]> =>
  tx.$queryRaw<LockedEventStatus[]>`
    SELECT "id", "enabled" FROM "EventStatus" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR SHARE
  `;

const assertCanBeChosen = (
  statuses: LockedEventStatus[],
  eventStatusId: string,
  disabledStatusCode: 400 | 409,
): void => {
  const status = statuses.find(({ id }) => id === eventStatusId);

  if (status === undefined) {
    throw new HttpError(404, "Event status not found.");
  }

  if (!status.enabled) {
    throw new HttpError(disabledStatusCode, "This event status is disabled. Choose another.");
  }
};

// A refusal is 400 here, because the app reads 409 as "the event may already exist".
export const assertStatusForNewEvent = async (
  tx: Prisma.TransactionClient,
  eventStatusId: string,
): Promise<void> => {
  assertCanBeChosen(await lockEventStatuses(tx, [eventStatusId]), eventStatusId, 400);
};

export const assertStatusChangeAllowed = async (
  tx: Prisma.TransactionClient,
  currentStatusId: string,
  nextStatusId: string,
): Promise<void> => {
  if (nextStatusId === currentStatusId) {
    return;
  }

  assertCanBeChosen(await lockEventStatuses(tx, [currentStatusId, nextStatusId]), nextStatusId, 409);
};
