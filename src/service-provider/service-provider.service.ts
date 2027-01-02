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
import { isForeignKeyError } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { getCategoryChoice, lockCategoryChoices } from "../service-category/category-choice.js";

const serviceProviderSelect = {
  id: true,
  name: true,
  phoneNumber: true,
  email: true,
  commissionRate: true,
  serviceCategories: { select: { serviceCategoryId: true } },
  createdAt: true,
  updatedAt: true,
} satisfies ServiceProviderSelect;

export type ServiceProviderPayload = {
  name: string;
  phoneNumber: string | null;
  email: string | null;
  commissionRate: number;
  serviceCategoryIds?: string[]; // Left out: the provider has none.
};

// A field that is left out keeps its value.
export type ServiceProviderUpdate = Partial<ServiceProviderPayload>;

export type ServiceProviderListCursor = CreatedAtCursor;

type ServiceProviderRecord = ServiceProviderGetPayload<{
  select: typeof serviceProviderSelect;
}>;

export type ServiceProviderResponse = Omit<ServiceProviderRecord, "serviceCategories"> & {
  serviceCategoryIds: string[];
};

export type ListServiceProvidersInput = CursorPageParams<ServiceProviderListCursor>;
export type ListServiceProvidersResponse = CursorListResult<ServiceProviderResponse>;

const serviceProviderConflictMessages = {
  email: "A service provider with that email already exists.",
  name: "A service provider with that name already exists.",
} as const;

const createServiceProviderCrud = (delegate: Prisma.TransactionClient["serviceProvider"]) =>
  createCreatedAtCrudService<
    Omit<ServiceProviderPayload, "serviceCategoryIds">,
    typeof serviceProviderSelect,
    ServiceProviderRecord,
    Prisma.ServiceProviderUpdateInput
  >({
    delegate,
    select: serviceProviderSelect,
    notFoundMessage: "Service provider not found.",
    uniqueConstraintMessages: serviceProviderConflictMessages,
  });

const serviceProviderCrud = createServiceProviderCrud(prisma.serviceProvider);

const serializeServiceProvider = ({
  serviceCategories,
  ...serviceProvider
}: ServiceProviderRecord): ServiceProviderResponse => ({
  ...serviceProvider,
  serviceCategoryIds: serviceCategories.map(({ serviceCategoryId }) => serviceCategoryId).sort(),
});

// The provider was written in this transaction, so its categories don't change until that ends.
const saveCategories = async (
  tx: Prisma.TransactionClient,
  serviceProvider: ServiceProviderRecord,
  serviceCategoryIds: string[],
): Promise<ServiceProviderRecord> => {
  const { id: serviceProviderId, serviceCategories: saved } = serviceProvider;
  const newIds = serviceCategoryIds.filter((id) => !saved.some(({ serviceCategoryId }) => serviceCategoryId === id));
  const categoryById = await lockCategoryChoices(tx, newIds);

  await tx.serviceProviderCategory.deleteMany({
    where: { serviceProviderId, serviceCategoryId: { notIn: serviceCategoryIds } },
  });
  await tx.serviceProviderCategory.createMany({
    data: newIds.map((id) => ({
      serviceProviderId,
      serviceCategoryId: getCategoryChoice(categoryById, id, false).id,
    })),
  });

  return { ...serviceProvider, serviceCategories: serviceCategoryIds.map((id) => ({ serviceCategoryId: id })) };
};

export const createServiceProvider = ({
  serviceCategoryIds = [],
  ...data
}: ServiceProviderPayload): Promise<ServiceProviderResponse> =>
  prisma.$transaction(async (tx) => {
    const serviceProvider = await createServiceProviderCrud(tx.serviceProvider).create(data);

    return serializeServiceProvider(await saveCategories(tx, serviceProvider, serviceCategoryIds));
  });

export const listServiceProviders = async (input: ListServiceProvidersInput): Promise<ListServiceProvidersResponse> => {
  const { items, pageInfo } = await serviceProviderCrud.list(input);

  return { items: items.map(serializeServiceProvider), pageInfo };
};

export const updateServiceProvider = (
  id: string,
  { serviceCategoryIds, ...data }: ServiceProviderUpdate,
): Promise<ServiceProviderResponse> =>
  prisma.$transaction(async (tx) => {
    // Prisma writes nothing when every field is left out. The time makes it write, and so lock the provider.
    const serviceProvider = await createServiceProviderCrud(tx.serviceProvider).update(id, {
      ...data,
      updatedAt: new Date(),
    });

    return serializeServiceProvider(
      serviceCategoryIds === undefined
        ? serviceProvider
        : await saveCategories(tx, serviceProvider, serviceCategoryIds),
    );
  });

export const deleteServiceProvider = async (id: string): Promise<void> => {
  try {
    await serviceProviderCrud.remove(id);
  } catch (error) {
    if (isForeignKeyError(error)) {
      throw new HttpError(
        409,
        "Cannot delete service provider while services reference it.",
      );
    }

    throw error;
  }
};
