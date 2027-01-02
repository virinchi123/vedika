import { HttpError } from "../auth/http-error.js";
import { createCrudValidators, ensureBoolean, ensureObject } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { createdAtPaging, type CreatedAtCursor } from "../lib/listing.js";
import type { ServiceCategoryPayload, ServiceCategoryUpdate } from "./service-category.service.js";

export const parseServiceCategoryName = (value: unknown): string => parseDisplayName(value, "Service category name");

const serviceCategoryValidators = createCrudValidators<ServiceCategoryPayload, CreatedAtCursor>({
  idFieldName: "serviceCategoryId",
  parseCursor: createdAtPaging.parseCursor,
  parseCreateBody: (body) => ({ name: parseServiceCategoryName(body.name), enabled: true }),
});

export const parseServiceCategoryId = serviceCategoryValidators.parseId;
export const parseListServiceCategoriesInput = serviceCategoryValidators.parseListInput;
export const parseCreateServiceCategoryInput = serviceCategoryValidators.parseCreateInput;

export const parseUpdateServiceCategoryInput = (value: unknown): ServiceCategoryUpdate => {
  const { name, enabled } = ensureObject(value, "body");

  if (name === undefined && enabled === undefined) {
    throw new HttpError(400, "At least one of name or enabled must be provided.");
  }

  return {
    ...(name === undefined ? {} : { name: parseServiceCategoryName(name) }),
    ...(enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") }),
  };
};
