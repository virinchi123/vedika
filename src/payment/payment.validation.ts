import { Prisma } from "../generated/prisma/client.js";
import { PaymentMode, PaymentPurpose } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  ensureObject,
  ensureRequiredString,
} from "../lib/crud-validation.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import { parseOptionalString } from "../auth/auth.validation.js";
import {
  DECIMAL_10_2_MAX_STRING,
  exceedsDecimal10_2,
} from "../lib/money.js";
import type {
  ListPaymentsInput,
  PaymentListCursor,
  PaymentPayload,
  UpdatePaymentInput,
  ServiceFinancialBatchInput,
} from "./payment.service.js";

const decimalPattern = /^\d+(?:\.\d{1,2})?$/;
const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

const parsePaymentMode = (value: unknown): PaymentMode => {
  const normalizedValue = ensureRequiredString(value, "mode");

  if (!Object.values(PaymentMode).includes(normalizedValue as PaymentMode)) {
    throw new HttpError(400, "mode must be one of CASH, BANK_TRANSFER, UPI.");
  }

  return normalizedValue as PaymentMode;
};

const parsePaymentPurpose = (
  value: unknown,
  defaultValue: PaymentPurpose | null,
  options: { allowLegacy: boolean },
): PaymentPurpose | null => {
  if (value === undefined) return defaultValue;
  const normalizedValue = ensureRequiredString(value, "purpose");
  if (!Object.values(PaymentPurpose).includes(normalizedValue as PaymentPurpose)) {
    throw new HttpError(
      400,
      "purpose must be one of CUSTOMER_RECEIPT, COMMISSION_PAYOUT, LEGACY_UNCLASSIFIED.",
    );
  }
  if (!options.allowLegacy && normalizedValue === PaymentPurpose.LEGACY_UNCLASSIFIED) {
    throw new HttpError(
      400,
      "LEGACY_UNCLASSIFIED is reserved for migrated payments; choose CUSTOMER_RECEIPT or COMMISSION_PAYOUT.",
    );
  }
  return normalizedValue as PaymentPurpose;
};

const parseAmount = (value: unknown): Prisma.Decimal => {
  const stringValue = ensureRequiredString(value, "amount");

  if (!decimalPattern.test(stringValue)) {
    throw new HttpError(400, "amount must be a decimal string with up to 2 decimal places.");
  }

  const amount = new Prisma.Decimal(stringValue);

  if (amount.lessThanOrEqualTo(0)) {
    throw new HttpError(400, "amount must be greater than 0.");
  }

  if (exceedsDecimal10_2(amount)) {
    throw new HttpError(400, `amount must be at most ${DECIMAL_10_2_MAX_STRING}.`);
  }

  return amount;
};

const parseDateOnly = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);

  if (!dateOnlyPattern.test(stringValue)) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  const [yearString, monthString, dayString] = stringValue.split("-");
  const year = Number(yearString);
  const month = Number(monthString);
  const day = Number(dayString);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  return date;
};

const parsePaymentPayload = (
  value: unknown,
): PaymentPayload => {
  const payload = ensureObject(value, "body");

  return {
    mode: parsePaymentMode(payload.mode),
    purpose: parsePaymentPurpose(
      payload.purpose,
      null,
      { allowLegacy: false },
    ) ?? (() => {
      throw new HttpError(400, "purpose is required.");
    })(),
    amount: parseAmount(payload.amount),
    date: parseDateOnly(payload.date, "date"),
    serviceId: ensureRequiredString(payload.serviceId, "serviceId"),
    paymentProofFileId: parseOptionalString(payload.paymentProofFileId, {
      fieldName: "paymentProofFileId",
    }),
  };
};

const parsePaymentListCursor = (value: string): PaymentListCursor => {
  return parseCreatedAtCursor(value);
};

export const parsePaymentId = (value: unknown): string => {
  return ensureRequiredString(value, "paymentId");
};

export const parseCreatePaymentInput = (value: unknown): PaymentPayload =>
  parsePaymentPayload(value);
export const parseUpdatePaymentInput = (value: unknown): UpdatePaymentInput => {
  const payload = ensureObject(value, "body");
  const expectedUpdatedAtValue = ensureRequiredString(
    payload.expectedUpdatedAt,
    "expectedUpdatedAt",
  );
  const expectedUpdatedAt = new Date(expectedUpdatedAtValue);
  if (Number.isNaN(expectedUpdatedAt.getTime())) {
    throw new HttpError(
      400,
      "expectedUpdatedAt must be a valid ISO-8601 datetime string.",
    );
  }

  return {
    ...parsePaymentPayload(value),
    expectedUpdatedAt,
  };
};

const idempotencyKeyPattern = /^[A-Za-z0-9._:-]+$/;

export const parsePaymentIdempotencyKey = (value: unknown): string | null => {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new HttpError(400, "Idempotency-Key must be between 1 and 255 characters.");
  }
  if (!idempotencyKeyPattern.test(value)) {
    throw new HttpError(
      400,
      "Idempotency-Key may contain only letters, numbers, period, underscore, colon, and hyphen.",
    );
  }
  return value;
};

export const parseListPaymentsInput = (value: unknown): ListPaymentsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parsePaymentListCursor,
  });

  return {
    ...pageParams,
    serviceId: parseOptionalString(query.serviceId, {
      fieldName: "serviceId",
    }),
    purpose: parsePaymentPurpose(query.purpose, null, { allowLegacy: true }),
  };
};

const parseBatchDateTime = (value: unknown, fieldName: string): Date => {
  const normalized = ensureRequiredString(value, fieldName);
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};

const parseBatchOptionalAmount = (
  value: unknown,
  fieldName: string,
): Prisma.Decimal | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d+(?:\.\d{1,2})?$/.test(value.trim())) {
    throw new HttpError(
      400,
      `${fieldName} must be a decimal string with up to 2 decimal places or null.`,
    );
  }
  const amount = new Prisma.Decimal(value.trim());
  if (exceedsDecimal10_2(amount)) {
    throw new HttpError(
      400,
      `${fieldName} must be at most ${DECIMAL_10_2_MAX_STRING}.`,
    );
  }
  return amount;
};

function parseBatchPaymentFields(
  value: unknown,
  options: { includeProofFileId: true },
): Omit<PaymentPayload, "serviceId">;
function parseBatchPaymentFields(
  value: unknown,
  options: { includeProofFileId: false },
): Omit<PaymentPayload, "serviceId" | "paymentProofFileId">;
function parseBatchPaymentFields(
  value: unknown,
  options: { includeProofFileId: boolean },
) {
  const payment = ensureObject(value, "payment");
  const core = {
    mode: parsePaymentMode(payment.mode),
    purpose: parsePaymentPurpose(payment.purpose, null, { allowLegacy: false }) ?? (() => {
      throw new HttpError(400, "payment.purpose is required.");
    })(),
    amount: parseAmount(payment.amount),
    date: parseDateOnly(payment.date, "payment.date"),
  };
  return options.includeProofFileId
    ? {
        ...core,
        paymentProofFileId: parseOptionalString(payment.paymentProofFileId, {
          fieldName: "payment.paymentProofFileId",
        }),
      }
    : core;
}

const parseInlinePaymentProof = (value: unknown) => {
  if (value === undefined || value === null) return null;
  const proof = ensureObject(value, "paymentProof");
  return {
    gcsPath: ensureRequiredString(proof.gcsPath, "paymentProof.gcsPath"),
    extension: ensureRequiredString(proof.extension, "paymentProof.extension"),
    originalName: parseOptionalString(proof.originalName, {
      fieldName: "paymentProof.originalName",
    }),
  };
};

export const parseServiceFinancialBatchInput = (
  value: unknown,
): ServiceFinancialBatchInput => {
  const payload = ensureObject(value, "body");
  const serviceTermsPayload = ensureObject(payload.serviceTerms ?? {}, "serviceTerms");
  const allowedTerms = new Set(["contractedAmount", "grossCommission", "deduction"]);
  if (Object.keys(serviceTermsPayload).some((key) => !allowedTerms.has(key))) {
    throw new HttpError(
      400,
      "serviceTerms accepts only contractedAmount, grossCommission, and deduction.",
    );
  }
  const serviceTerms = {
    contractedAmount: parseBatchOptionalAmount(
      serviceTermsPayload.contractedAmount,
      "serviceTerms.contractedAmount",
    ),
    grossCommission: parseBatchOptionalAmount(
      serviceTermsPayload.grossCommission,
      "serviceTerms.grossCommission",
    ),
    deduction: parseBatchOptionalAmount(
      serviceTermsPayload.deduction,
      "serviceTerms.deduction",
    ),
  };
  const normalizedTerms = Object.fromEntries(
    Object.entries(serviceTerms).filter(([, amount]) => amount !== undefined),
  ) as ServiceFinancialBatchInput["serviceTerms"];

  if (!Array.isArray(payload.paymentUpdates) || payload.paymentUpdates.length > 100) {
    throw new HttpError(400, "paymentUpdates must be an array with at most 100 items.");
  }
  if (!Array.isArray(payload.paymentCreates) || payload.paymentCreates.length > 100) {
    throw new HttpError(400, "paymentCreates must be an array with at most 100 items.");
  }
  if (
    Object.keys(normalizedTerms).length === 0 &&
    payload.paymentUpdates.length === 0 &&
    payload.paymentCreates.length === 0
  ) {
    throw new HttpError(400, "The financial batch must contain at least one change.");
  }

  const paymentUpdates = payload.paymentUpdates.map((item, index) => {
    const update = ensureObject(item, `paymentUpdates[${index}]`);
    const payment = parseBatchPaymentFields(update.payment, { includeProofFileId: true });
    if (payment.purpose === PaymentPurpose.COMMISSION_PAYOUT && payment.paymentProofFileId === null) {
      throw new HttpError(400, "Commission payout updates require payment.paymentProofFileId.");
    }
    return {
      paymentId: ensureRequiredString(update.paymentId, `paymentUpdates[${index}].paymentId`),
      expectedUpdatedAt: parseBatchDateTime(
        update.expectedUpdatedAt,
        `paymentUpdates[${index}].expectedUpdatedAt`,
      ),
      payment,
    };
  });
  if (new Set(paymentUpdates.map((update) => update.paymentId)).size !== paymentUpdates.length) {
    throw new HttpError(400, "paymentUpdates must not contain duplicate paymentId values.");
  }

  const paymentCreates = payload.paymentCreates.map((item, index) => {
    const create = ensureObject(item, `paymentCreates[${index}]`);
    const idempotencyKey = parsePaymentIdempotencyKey(create.idempotencyKey);
    if (idempotencyKey === null) {
      throw new HttpError(400, `paymentCreates[${index}].idempotencyKey is required.`);
    }
    const payment = parseBatchPaymentFields(create.payment, { includeProofFileId: false });
    const paymentProof = parseInlinePaymentProof(create.paymentProof);
    if (payment.purpose === PaymentPurpose.COMMISSION_PAYOUT && paymentProof === null) {
      throw new HttpError(400, "Commission payout creates require paymentProof metadata.");
    }
    return { idempotencyKey, payment, paymentProof };
  });
  if (new Set(paymentCreates.map((create) => create.idempotencyKey)).size !== paymentCreates.length) {
    throw new HttpError(400, "paymentCreates must not contain duplicate idempotencyKey values.");
  }

  return {
    expectedServiceUpdatedAt: parseBatchDateTime(
      payload.expectedServiceUpdatedAt,
      "expectedServiceUpdatedAt",
    ),
    serviceTerms: normalizedTerms,
    paymentUpdates,
    paymentCreates,
  };
};
