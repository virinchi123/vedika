import { Prisma } from "../generated/prisma/client.js";

type UniqueConstraintMessages = Readonly<Record<string, string>>;

const hasCode = (error: unknown, code: string): error is Prisma.PrismaClientKnownRequestError =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;

export const isUniqueConstraintError = (error: unknown): error is Prisma.PrismaClientKnownRequestError =>
  hasCode(error, "P2002");

/** A record points to one that doesn't exist, or the one to delete is still used. */
export const isForeignKeyError = (error: unknown): boolean => hasCode(error, "P2003");

/** The record to change or delete, or one to connect, doesn't exist. */
export const isMissingRecordError = (error: unknown): boolean => hasCode(error, "P2025");

const asRecord = (value: unknown): Record<string, unknown> | null => {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
};

const getNestedValue = (value: unknown, path: readonly string[]): unknown => {
  let current: unknown = value;

  for (const key of path) {
    const record = asRecord(current);
    if (record === null) {
      return undefined;
    }

    current = record[key];
  }

  return current;
};

const normalizeConstraintField = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  return value.replace(/^"(.*)"$/u, "$1");
};

const toUniqueConstraintKey = (fields: readonly string[]): string | null => {
  if (fields.length === 0) {
    return null;
  }

  return [...fields].sort().join(",");
};

export const getUniqueConstraintKey = (error: unknown): string | null => {
  if (!isUniqueConstraintError(error)) {
    return null;
  }

  const legacyTarget = Array.isArray(error.meta?.target) ? error.meta.target : [];
  const adapterTarget = getNestedValue(error.meta, ["driverAdapterError", "cause", "constraint", "fields"]);
  const fields = [...legacyTarget, ...(Array.isArray(adapterTarget) ? adapterTarget : [])]
    .map(normalizeConstraintField)
    .filter((field): field is string => field !== null);

  return toUniqueConstraintKey([...new Set(fields)]);
};

export const findUniqueConstraintMessage = (
  error: unknown,
  messages: UniqueConstraintMessages,
): string | null => {
  const key = getUniqueConstraintKey(error);

  return key === null ? null : messages[key] ?? null;
};
