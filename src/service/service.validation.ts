import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import { ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import type {
  ReplaceServiceInvoiceInput,
  ServiceUpdatePayload,
} from "./service.service.js";
import { parseOptionalString } from "../auth/auth.validation.js";
import {
  DECIMAL_10_2_MAX_STRING,
  exceedsDecimal10_2,
} from "../lib/money.js";

const editableFields = [
  "contractedAmount",
  "grossCommission",
  "deduction",
] as const;
const updateFieldSet = new Set<string>([...editableFields, "expectedUpdatedAt"]);

const decimalPattern = /^-?\d+(?:\.\d{1,2})?$/;

const parseOptionalDecimalField = (
  value: unknown,
  fieldName: string,
): Prisma.Decimal | null | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(
      400,
      `${fieldName} must be a decimal string with up to 2 decimal places or null.`,
    );
  }

  const normalizedValue = value.trim();

  if (!normalizedValue) {
    throw new HttpError(400, `${fieldName} must be a decimal string with up to 2 decimal places or null.`);
  }

  if (!decimalPattern.test(normalizedValue)) {
    throw new HttpError(400, `${fieldName} must be a decimal string with up to 2 decimal places or null.`);
  }

  const amount = new Prisma.Decimal(normalizedValue);
  if (exceedsDecimal10_2(amount)) {
    throw new HttpError(
      400,
      `${fieldName} must be at most ${DECIMAL_10_2_MAX_STRING}.`,
    );
  }
  return amount;
};

export const parseServiceId = (value: unknown): string => {
  return ensureRequiredString(value, "serviceId");
};

export const parseUpdateServiceInput = (value: unknown): ServiceUpdatePayload => {
  const payload = ensureObject(value, "body");
  const extraFields = Object.keys(payload).filter((field) => !updateFieldSet.has(field));

  if (extraFields.length > 0) {
    throw new HttpError(
      400,
      "Only contractedAmount, grossCommission, and deduction can be updated. Payment totals are read-only.",
    );
  }

  const contractedAmount = parseOptionalDecimalField(
    payload.contractedAmount,
    "contractedAmount",
  );
  const grossCommission = parseOptionalDecimalField(
    payload.grossCommission,
    "grossCommission",
  );
  const deduction = parseOptionalDecimalField(
    payload.deduction,
    "deduction",
  );

  if (
    contractedAmount === undefined &&
    grossCommission === undefined &&
    deduction === undefined
  ) {
    throw new HttpError(
      400,
      "At least one of contractedAmount, grossCommission, or deduction must be provided.",
    );
  }

  return {
    expectedUpdatedAt: parseExpectedDateTime(
      payload.expectedUpdatedAt,
      "expectedUpdatedAt",
    ),
    contractedAmount,
    grossCommission,
    deduction,
  };
};

const parseExpectedDateTime = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);
  const parsed = new Date(stringValue);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};

export const parseReplaceServiceInvoiceInput = (
  value: unknown,
): ReplaceServiceInvoiceInput => {
  const payload = ensureObject(value, "body");
  if (!Object.prototype.hasOwnProperty.call(payload, "expectedInvoiceFileId")) {
    throw new HttpError(400, "expectedInvoiceFileId is required.");
  }
  const expectedInvoiceFileId = parseOptionalString(payload.expectedInvoiceFileId, {
    fieldName: "expectedInvoiceFileId",
  });

  let invoiceFile: ReplaceServiceInvoiceInput["invoiceFile"];
  if (payload.invoiceFile === null) {
    invoiceFile = null;
  } else {
    const file = ensureObject(payload.invoiceFile, "invoiceFile");
    invoiceFile = {
      gcsPath: ensureRequiredString(file.gcsPath, "invoiceFile.gcsPath"),
      extension: ensureRequiredString(file.extension, "invoiceFile.extension"),
      originalName: parseOptionalString(file.originalName, {
        fieldName: "invoiceFile.originalName",
      }),
    };
  }

  return {
    expectedInvoiceFileId,
    expectedServiceUpdatedAt: parseExpectedDateTime(
      payload.expectedServiceUpdatedAt,
      "expectedServiceUpdatedAt",
    ),
    expectedEventBookingUpdatedAt: parseExpectedDateTime(
      payload.expectedEventBookingUpdatedAt,
      "expectedEventBookingUpdatedAt",
    ),
    invoiceFile,
  };
};
