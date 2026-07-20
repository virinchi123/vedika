import { HttpError } from "../auth/http-error.js";
import { ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import { decodeCursor, parseCursorPageParams } from "../lib/listing.js";
import type {
  FileRetirementCursor,
  ListFileRetirementsInput,
} from "./file.service.js";

export const parseFileRetirementId = (value: unknown): string =>
  ensureRequiredString(value, "fileRetirementId");

const parseFileRetirementCursor = (value: string): FileRetirementCursor => {
  const decoded = decodeCursor<Record<string, unknown>>(value, "cursor");
  const id = ensureRequiredString(decoded.id, "cursor.id");
  if (typeof decoded.retiredAt !== "string") {
    throw new HttpError(400, "cursor must be a valid cursor.");
  }
  const retiredAt = new Date(decoded.retiredAt);
  if (Number.isNaN(retiredAt.getTime())) {
    throw new HttpError(400, "cursor must be a valid cursor.");
  }
  return { retiredAt, id };
};

export const parseListFileRetirementsInput = (
  value: unknown,
): ListFileRetirementsInput => {
  const query = ensureObject(value, "query");
  const rawStatus = query.status ?? "PENDING";
  if (
    typeof rawStatus !== "string" ||
    !["PENDING", "COMPLETED", "ALL"].includes(rawStatus)
  ) {
    throw new HttpError(400, "status must be one of PENDING, COMPLETED, or ALL.");
  }
  return {
    ...parseCursorPageParams(value, { parseCursor: parseFileRetirementCursor }),
    status: rawStatus as ListFileRetirementsInput["status"],
  };
};
