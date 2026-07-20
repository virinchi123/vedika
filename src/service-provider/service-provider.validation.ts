import { normalizeEmailAddress, parseOptionalString } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { createCrudValidators, ensureRequiredString } from "../lib/crud-validation.js";
import { parseCreatedAtCursor } from "../lib/listing.js";
import type {
  ListServiceProvidersInput,
  ServiceProviderListCursor,
  ServiceProviderPayload,
  UpdateServiceProviderInput,
} from "./service-provider.service.js";
import type { BulkCommissionRateInput } from "./service-provider.service.js";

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

const parseRequiredDateTime = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);
  const parsed = new Date(stringValue);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};

const parseServiceProviderPayload = (payload: Record<string, unknown>) => {
  return {
    name: ensureRequiredString(payload.name, "name"),
    phoneNumber: parseOptionalString(payload.phoneNumber, {
      fieldName: "phoneNumber",
      maxLength: 40,
    }),
    email: parseOptionalEmail(payload.email),
    commissionRate: parseRequiredCommissionRate(payload.commissionRate),
  };
};

const parseOptionalEmail = (value: unknown): string | null => {
  const email = parseOptionalString(value, {
    fieldName: "email",
    maxLength: 320,
  });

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
  return parseCreatedAtCursor(value);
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
export const parseUpdateServiceProviderInput = (value: unknown): UpdateServiceProviderInput => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "body must be an object.");
  }
  const payload = value as Record<string, unknown>;
  return {
    ...parseServiceProviderPayload(payload),
    expectedUpdatedAt: parseRequiredDateTime(payload.expectedUpdatedAt, "expectedUpdatedAt"),
  };
};

export const parseBulkCommissionRateInput = (value: unknown): BulkCommissionRateInput => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "Request body must be an object.");
  }
  const rates = (value as Record<string, unknown>).rates;
  if (!Array.isArray(rates) || rates.length === 0 || rates.length > 1000) {
    throw new HttpError(400, "rates must contain between 1 and 1000 items.");
  }
  const seen = new Set<string>();
  return {
    rates: rates.map((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new HttpError(400, "Each rate must be an object.");
      }
      const row = item as Record<string, unknown>;
      const serviceProviderId = parseServiceProviderId(row.serviceProviderId);
      if (seen.has(serviceProviderId)) {
        throw new HttpError(400, "rates must not contain duplicate serviceProviderId values.");
      }
      seen.add(serviceProviderId);
      return {
        serviceProviderId,
        commissionRate: parseRequiredCommissionRate(row.commissionRate),
        expectedUpdatedAt: parseRequiredDateTime(
          row.expectedUpdatedAt,
          "expectedUpdatedAt",
        ),
      };
    }),
  };
};
