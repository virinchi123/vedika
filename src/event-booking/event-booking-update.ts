import type { Prisma } from "../generated/prisma/client.js";
import type { LockedEventBooking } from "./event-booking-lock.js";
import type { EventBookingPayload } from "./event-booking.service.js";
import { assertServiceProvidersExist, syncServices } from "./event-service-providers.js";
import { assertStatusChangeAllowed, mustHaveCompleteServices } from "./event-status-rules.js";
import { assertTypeChangeAllowed } from "./event-type-rules.js";
import {
  assertServicesComplete,
  saveServiceConfiguration,
  type ServiceConfigurationInput,
} from "./service-configuration.js";

export type EventDetails = Omit<EventBookingPayload, "serviceProviderIds">;

// What is left out stays as it is.
export type EventBookingUpdate = {
  details: Partial<EventDetails>;
  serviceProviderIds?: string[];
  serviceConfiguration?: ServiceConfigurationInput;
};

/** Every request that changes a saved event uses this, so that the same rules apply to all of them. */
export const updateLockedEventBooking = async (
  tx: Prisma.TransactionClient,
  id: string,
  { eventStatusId, eventTypeId }: LockedEventBooking,
  { details, serviceProviderIds, serviceConfiguration }: EventBookingUpdate,
): Promise<void> => {
  const nextStatusId = details.eventStatusId ?? eventStatusId;
  await assertStatusChangeAllowed(tx, eventStatusId, nextStatusId);
  const needsCompleteServices = await mustHaveCompleteServices(tx, id, eventStatusId, nextStatusId);
  await assertTypeChangeAllowed(tx, eventTypeId, details.eventTypeId ?? eventTypeId);

  if (serviceProviderIds !== undefined) {
    await assertServiceProvidersExist(tx, serviceProviderIds);
  }

  await tx.eventBooking.update({
    where: { id },
    data: {
      ...details,
      // Also when there are no details, so that the changes of a page that was loaded before this are refused.
      updatedAt: new Date(),
      serviceProviders: serviceProviderIds && { set: serviceProviderIds.map((providerId) => ({ id: providerId })) },
    },
    select: { id: true },
  });

  if (serviceProviderIds !== undefined) {
    await syncServices(tx, id, serviceProviderIds);
  }

  if (serviceConfiguration !== undefined) {
    await saveServiceConfiguration(tx, id, serviceConfiguration);
  }

  if (needsCompleteServices) {
    await assertServicesComplete(tx, id);
  }
};
