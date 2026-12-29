import type { Prisma } from "../generated/prisma/client.js";
import type {
  ServiceCategoryGetPayload,
  ServiceCategorySelect,
} from "../generated/prisma/models/ServiceCategory.js";
import { createCreatedAtCrudService } from "../lib/crud-service.js";
import { prisma } from "../lib/prisma.js";
import { lockUserAdministration } from "../user/user-admin-lock.js";

export const serviceCategorySelect = {
  id: true,
  name: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
  grades: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, enabled: true, serviceGrade: { select: { id: true, name: true } } },
  },
} satisfies ServiceCategorySelect;

export type ServiceCategoryPayload = {
  name: string;
  enabled: boolean;
};

// A field that is left out keeps its value.
export type ServiceCategoryUpdate = Partial<ServiceCategoryPayload>;

export type ServiceCategoryResponse = ServiceCategoryGetPayload<{
  select: typeof serviceCategorySelect;
}>;

// The unique index is on lower(name). Prisma's adapter cuts that at its first closing bracket.
export const serviceCategoryConflictMessages = {
  "lower(name": "A service category with this name already exists.",
} as const;

const createServiceCategoryCrud = (delegate: Prisma.TransactionClient["serviceCategory"]) =>
  createCreatedAtCrudService<
    ServiceCategoryPayload,
    typeof serviceCategorySelect,
    ServiceCategoryResponse,
    ServiceCategoryUpdate
  >({
    delegate,
    select: serviceCategorySelect,
    notFoundMessage: "Service category not found.",
    uniqueConstraintMessages: serviceCategoryConflictMessages,
  });

const serviceCategoryCrud = createServiceCategoryCrud(prisma.serviceCategory);

export const listServiceCategories = serviceCategoryCrud.list;
export const createServiceCategory = serviceCategoryCrud.create;

// Under the lock that role changes take, so a category can't be disabled halfway through an assignment.
export const updateServiceCategory = (id: string, data: ServiceCategoryUpdate): Promise<ServiceCategoryResponse> =>
  prisma.$transaction(async (transactionClient) => {
    await lockUserAdministration(transactionClient);

    return createServiceCategoryCrud(transactionClient.serviceCategory).update(id, data);
  });
