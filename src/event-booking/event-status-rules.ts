import { HttpError } from "../auth/http-error.js";
import { newEventStatusType, nextStatusTypes } from "../event-status/event-status-transitions.js";
import { eventStatusTypeLabels } from "../event-status/event-status-types.js";
import type { EventStatusType, Prisma } from "../generated/prisma/client.js";
import { areServicesComplete } from "./service-configuration.js";

type LockedEventStatus = { id: string; type: EventStatusType; enabled: boolean };

// Nobody can disable these statuses until the transaction ends, so it must be the one that writes the event. They are
// locked in the order in which saveEventStatusChanges locks them, because two different orders could end in a deadlock.
const lockEventStatuses = (tx: Prisma.TransactionClient, ids: string[]): Promise<LockedEventStatus[]> =>
  tx.$queryRaw<LockedEventStatus[]>`
    SELECT "id", "type", "enabled" FROM "EventStatus" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR SHARE
  `;

const findEventStatus = (statuses: LockedEventStatus[], eventStatusId: string): LockedEventStatus => {
  const status = statuses.find(({ id }) => id === eventStatusId);

  if (status === undefined) {
    throw new HttpError(404, "Event status not found.");
  }

  return status;
};

const assertEnabled = ({ enabled }: LockedEventStatus, disabledStatusCode: 400 | 409): void => {
  if (!enabled) {
    throw new HttpError(disabledStatusCode, "This event status is disabled. Choose another.");
  }
};

// A refusal is 400 here, because the app reads 409 as "the event may already exist".
export const assertStatusForNewEvent = async (
  tx: Prisma.TransactionClient,
  eventStatusId: string,
): Promise<void> => {
  const status = findEventStatus(await lockEventStatuses(tx, [eventStatusId]), eventStatusId);

  if (status.type !== newEventStatusType) {
    throw new HttpError(400, "New events must start with a Pursuit status.");
  }

  assertEnabled(status, 400);
};

export const assertStatusChangeAllowed = async (
  tx: Prisma.TransactionClient,
  currentStatusId: string,
  nextStatusId: string,
): Promise<void> => {
  if (nextStatusId === currentStatusId) {
    return;
  }

  const statuses = await lockEventStatuses(tx, [currentStatusId, nextStatusId]);
  const current = findEventStatus(statuses, currentStatusId);
  const next = findEventStatus(statuses, nextStatusId);

  if (!nextStatusTypes[current.type].includes(next.type)) {
    throw new HttpError(
      409,
      current.type === "CLOSED"
        ? "This event is closed, so its status can't change."
        : `An event can't move from ${eventStatusTypeLabels[current.type]} to ${eventStatusTypeLabels[next.type]}.`,
    );
  }

  assertEnabled(next, 409);
};

// Whether assertServicesComplete has to accept what a save stores. Ask before the save changes anything: an event that
// was confirmed without complete services stays editable, but one that has them can't lose them.
export const mustHaveCompleteServices = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  currentStatusId: string,
  nextStatusId: string,
): Promise<boolean> => {
  // Not locked, because a status never changes its type.
  const confirmedStatuses = await tx.eventStatus.findMany({
    where: { id: { in: [currentStatusId, nextStatusId] }, type: "CONFIRMED" },
    select: { id: true },
  });
  const isConfirmed = (statusId: string): boolean => confirmedStatuses.some(({ id }) => id === statusId);

  return isConfirmed(nextStatusId) && (!isConfirmed(currentStatusId) || areServicesComplete(tx, eventBookingId));
};
