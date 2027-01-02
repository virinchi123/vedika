import { normalizeEmailAddress } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import {
  createCrudValidators,
  ensureObject,
  parseIds,
  parseIfSent,
  parseOptionalText,
  parseRequiredText,
} from "../lib/crud-validation.js";
import { createdAtPaging } from "../lib/listing.js";
import type {
  ListServiceProvidersInput,
  ServiceProviderListCursor,
  ServiceProviderPayload,
  ServiceProviderUpdate,
} from "./service-provider.service.js";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const parseRequiredCommissionRate = (value: unknown): number => {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new HttpError(400, "commissionRate must be a number.");
  }

  if (value < 0 || value > 100) {
    throw new HttpError(400, "commissionRate must be between 0 and 100.");
  }

  return value;
};

const parseOptionalPhoneNumber = (value: unknown): string | null =>
  parseOptionalText(value, "phoneNumber")?.slice(0, 40) ?? null;

const parseServiceProviderPayload = (payload: Record<string, unknown>) => {
  return {
    name: parseRequiredText(payload.name, "name"),
    phoneNumber: parseOptionalPhoneNumber(payload.phoneNumber),
    email: parseOptionalEmail(payload.email),
    commissionRate: parseRequiredCommissionRate(payload.commissionRate),
    serviceCategoryIds: parseIfSent(payload, "serviceCategoryIds", parseIds),
  };
};

const parseOptionalEmail = (value: unknown): string | null => {
  const email = parseOptionalText(value, "email")?.slice(0, 320) ?? null;

  if (email === null) {
    return null;
  }

  const normalizedEmail = normalizeEmailAddress(email);

  if (!emailPattern.test(normalizedEmail)) {
    throw new HttpError(400, "email must be a valid email address.");
  }

  return normalizedEmail;
};

const parseServiceProviderListCursor = (value: string): ServiceProviderListCursor => {
  return createdAtPaging.parseCursor(value);
};

const serviceProviderValidators = createCrudValidators<ServiceProviderPayload, ServiceProviderListCursor>({
  idFieldName: "serviceProviderId",
  parseCursor: parseServiceProviderListCursor,
  parseCreateBody: parseServiceProviderPayload,
});

export const parseServiceProviderId = serviceProviderValidators.parseId;
export const parseListServiceProvidersInput: (value: unknown) => ListServiceProvidersInput =
  serviceProviderValidators.parseListInput;
export const parseCreateServiceProviderInput = serviceProviderValidators.parseCreateInput;

export const parseUpdateServiceProviderInput = (value: unknown): ServiceProviderUpdate => {
  const body = ensureObject(value, "body");

  return {
    name: parseIfSent(body, "name", parseRequiredText),
    phoneNumber: parseIfSent(body, "phoneNumber", parseOptionalPhoneNumber),
    email: parseIfSent(body, "email", parseOptionalEmail),
    commissionRate: parseIfSent(body, "commissionRate", parseRequiredCommissionRate),
    serviceCategoryIds: parseIfSent(body, "serviceCategoryIds", parseIds),
  };
};
