import type {
  ServiceCategoryGetPayload,
  ServiceCategorySelect,
} from "../generated/prisma/models/ServiceCategory.js";
import { createCreatedAtCrudService } from "../lib/crud-service.js";
import { prisma } from "../lib/prisma.js";

const serviceCategorySelect = {
  id: true,
  name: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
} satisfies ServiceCategorySelect;

export type ServiceCategoryPayload = {
  name: string;
  enabled: boolean;
};

export type ServiceCategoryResponse = ServiceCategoryGetPayload<{
  select: typeof serviceCategorySelect;
}>;

// The unique index is on lower(name). Prisma's adapter cuts that at its first closing bracket.
const serviceCategoryConflictMessages = {
  "lower(name": "A service category with this name already exists.",
} as const;

const serviceCategoryCrud = createCreatedAtCrudService<
  ServiceCategoryPayload,
  typeof serviceCategorySelect,
  ServiceCategoryResponse
>({
  delegate: prisma.serviceCategory,
  select: serviceCategorySelect,
  notFoundMessage: "Service category not found.",
  uniqueConstraintMessages: serviceCategoryConflictMessages,
});

export const listServiceCategories = serviceCategoryCrud.list;
export const createServiceCategory = serviceCategoryCrud.create;
export const updateServiceCategory = serviceCategoryCrud.update;
