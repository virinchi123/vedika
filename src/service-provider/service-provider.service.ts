import type {
  ServiceProviderGetPayload,
  ServiceProviderSelect,
} from "../generated/prisma/models/ServiceProvider.js";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import {
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { createCreatedAtCrudService } from "../lib/crud-service.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";

const serviceProviderSelect = {
  id: true,
  name: true,
  phoneNumber: true,
  email: true,
  commissionRate: true,
  createdAt: true,
  updatedAt: true,
} satisfies ServiceProviderSelect;

export type ServiceProviderPayload = {
  name: string;
  phoneNumber: string | null;
  email: string | null;
  commissionRate: number;
};

export type UpdateServiceProviderInput = ServiceProviderPayload & {
  expectedUpdatedAt: Date;
};

export type ServiceProviderListCursor = CreatedAtCursor;

export type ServiceProviderResponse = ServiceProviderGetPayload<{
  select: typeof serviceProviderSelect;
}>;

export type ListServiceProvidersInput = CursorPageParams<ServiceProviderListCursor>;
export type ListServiceProvidersResponse = CursorListResult<ServiceProviderResponse>;
export type BulkCommissionRateInput = {
  rates: Array<{
    serviceProviderId: string;
    commissionRate: number;
    expectedUpdatedAt: Date;
  }>;
};

const commissionRatesChangedError = () =>
  new HttpError(409, "Commission rates changed. Reload and retry.");
const serviceProviderChangedError = () =>
  new HttpError(409, "Service provider changed. Reload and retry.");

const serviceProviderConflictMessages = {
  email: "A service provider with that email already exists.",
  name: "A service provider with that name already exists.",
} as const;

const serviceProviderCrud = createCreatedAtCrudService<
  ServiceProviderPayload,
  typeof serviceProviderSelect,
  ServiceProviderResponse
>({
  delegate: prisma.serviceProvider,
  select: serviceProviderSelect,
  notFoundMessage: "Service provider not found.",
  uniqueConstraintMessages: serviceProviderConflictMessages,
});

export const createServiceProvider = serviceProviderCrud.create;
export const listServiceProviders: (input: ListServiceProvidersInput) => Promise<ListServiceProvidersResponse> =
  serviceProviderCrud.list;
export const updateServiceProvider = async (
  id: string,
  data: UpdateServiceProviderInput,
): Promise<ServiceProviderResponse> => {
  const { expectedUpdatedAt, ...payload } = data;
  const updatedAt = new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1));

  try {
    return await prisma.serviceProvider.update({
      where: {
        id,
        updatedAt: expectedUpdatedAt,
      },
      data: {
        ...payload,
        updatedAt,
      },
      select: serviceProviderSelect,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      const exists = await prisma.serviceProvider.findUnique({ where: { id }, select: { id: true } });
      if (exists === null) throw new HttpError(404, "Service provider not found.");
      throw serviceProviderChangedError();
    }

    const conflictMessage = findUniqueConstraintMessage(error, serviceProviderConflictMessages);
    if (conflictMessage !== null) throw new HttpError(409, conflictMessage);
    throw error;
  }
};
export const updateCommissionRates = async (
  input: BulkCommissionRateInput,
): Promise<ServiceProviderResponse[]> => {
  return prisma.$transaction(async (tx) => {
    const sortedRates = [...input.rates].sort((left, right) =>
      left.serviceProviderId.localeCompare(right.serviceProviderId));
    const sortedIds = sortedRates.map((rate) => rate.serviceProviderId);

    // Every bulk request locks the same provider set in id order. This keeps
    // reverse-ordered concurrent batches deterministic and avoids a cycle of
    // one-row UPDATE locks.
    const locked = await tx.$queryRaw<Array<{ id: string; updatedAt: Date }>>`
      SELECT "id", "updatedAt"
      FROM "ServiceProvider"
      WHERE "id" IN (${Prisma.join(sortedIds)})
      ORDER BY "id"
      FOR UPDATE
    `;
    if (locked.length !== sortedIds.length) {
      throw new HttpError(404, "One or more service providers were not found.");
    }

    const expectedVersionById = new Map(
      sortedRates.map((rate) => [rate.serviceProviderId, rate.expectedUpdatedAt.getTime()]),
    );
    if (locked.some((provider) =>
      provider.updatedAt.getTime() !== expectedVersionById.get(provider.id))) {
      throw commissionRatesChangedError();
    }

    const rateValues = sortedRates.map((rate) => Prisma.sql`
      (CAST(${rate.serviceProviderId} AS TEXT), CAST(${rate.commissionRate} AS DOUBLE PRECISION))
    `);
    await tx.$executeRaw`
      UPDATE "ServiceProvider" AS provider
      SET
        "commissionRate" = rates."commissionRate",
        "updatedAt" = GREATEST(
          provider."updatedAt" + INTERVAL '1 millisecond',
          clock_timestamp() AT TIME ZONE 'UTC'
        )
      FROM (VALUES ${Prisma.join(rateValues)}) AS rates("id", "commissionRate")
      WHERE provider."id" = rates."id"
    `;

    const updated = await tx.serviceProvider.findMany({
      where: { id: { in: sortedIds } },
      select: serviceProviderSelect,
    });
    const updatedById = new Map(updated.map((provider) => [provider.id, provider]));
    return input.rates.map((rate) => updatedById.get(rate.serviceProviderId)!);
  });
};
export const deleteServiceProvider = async (id: string): Promise<void> => {
  try {
    await serviceProviderCrud.remove(id);
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      throw new HttpError(
        409,
        "Cannot delete service provider while services or followups reference it.",
      );
    }

    throw error;
  }
};
