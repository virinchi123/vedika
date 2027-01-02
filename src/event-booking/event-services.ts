import type { ServiceGetPayload, ServiceSelect } from "../generated/prisma/models/Service.js";
import type { EventBookingSelect } from "../generated/prisma/models/EventBooking.js";
import { serializeDecimal } from "../lib/money.js";

const eventServiceSelect = {
  id: true,
  serviceProviderId: true,
  contractedAmount: true,
  customerPaidAmount: true,
  grossCommission: true,
  deduction: true,
  commissionPaidAmount: true,
} satisfies ServiceSelect;

/** The vendors of an event, and its services with their amounts. */
export const eventServicesSelect = {
  serviceProviders: { select: { id: true }, orderBy: { id: "asc" } },
  services: { select: eventServiceSelect, orderBy: { serviceProviderId: "asc" } },
} satisfies EventBookingSelect;

type EventServicesRecord = {
  serviceProviders: { id: string }[];
  services: ServiceGetPayload<{ select: typeof eventServiceSelect }>[];
};

export type EventServicesResponse = {
  serviceProviderIds: string[];
  services: Array<{
    id: string;
    serviceProviderId: string;
    contractedAmount: string | null;
    customerPaidAmount: string | null;
    grossCommission: string | null;
    deduction: string | null;
    commissionPaidAmount: string | null;
  }>;
};

export const serializeEventServices = ({ serviceProviders, services }: EventServicesRecord): EventServicesResponse => ({
  serviceProviderIds: serviceProviders.map(({ id }) => id),
  services: services.map((service) => ({
    id: service.id,
    serviceProviderId: service.serviceProviderId,
    contractedAmount: serializeDecimal(service.contractedAmount),
    customerPaidAmount: serializeDecimal(service.customerPaidAmount),
    grossCommission: serializeDecimal(service.grossCommission),
    deduction: serializeDecimal(service.deduction),
    commissionPaidAmount: serializeDecimal(service.commissionPaidAmount),
  })),
});
