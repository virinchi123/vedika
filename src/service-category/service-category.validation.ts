import { assertNoControlCharacters } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { createCrudValidators, ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import { parseCreatedAtCursor, type CreatedAtCursor } from "../lib/listing.js";
import type { ServiceCategoryPayload, ServiceCategoryUpdate } from "./service-category.service.js";

const maxNameLength = 80;

// Makes names that look the same the same text. Zero-width joiners stay, because Indic text needs them.
const normalizeName = (name: string): string => name.replace(/[\u200B\uFEFF]/g, "").normalize("NFC");

const parseName = (value: unknown): string => {
  const name = ensureRequiredString(
    typeof value === "string" ? normalizeName(value) : value,
    "Service category name",
  );

  if (name.length > maxNameLength) {
    throw new HttpError(400, `Service category name must be ${maxNameLength} characters or fewer.`);
  }

  assertNoControlCharacters(name, "Service category name");

  return name;
};

const parseEnabled = (value: unknown): boolean => {
  if (typeof value !== "boolean") {
    throw new HttpError(400, "enabled must be a boolean.");
  }

  return value;
};

const serviceCategoryValidators = createCrudValidators<ServiceCategoryPayload, CreatedAtCursor>({
  idFieldName: "serviceCategoryId",
  parseCursor: parseCreatedAtCursor,
  parseCreateBody: (body) => ({ name: parseName(body.name), enabled: true }),
});

export const parseServiceCategoryId = (value: unknown): string => {
  const serviceCategoryId = serviceCategoryValidators.parseId(value);
  assertNoControlCharacters(serviceCategoryId, "serviceCategoryId");

  return serviceCategoryId;
};

export const parseListServiceCategoriesInput = serviceCategoryValidators.parseListInput;
export const parseCreateServiceCategoryInput = serviceCategoryValidators.parseCreateInput;

export const parseUpdateServiceCategoryInput = (value: unknown): ServiceCategoryUpdate => {
  const { name, enabled } = ensureObject(value, "body");

  if (name === undefined && enabled === undefined) {
    throw new HttpError(400, "At least one of name or enabled must be provided.");
  }

  return {
    ...(name === undefined ? {} : { name: parseName(name) }),
    ...(enabled === undefined ? {} : { enabled: parseEnabled(enabled) }),
  };
};
