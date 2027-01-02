import { HttpError } from "../auth/http-error.js";
import { ensureRequiredString } from "./crud-validation.js";
import { getEndOfDayInIndia, getStartOfDayInIndia, isDay } from "./day-in-india.js";

/** A day, as YYYY-MM-DD. Spaces around it aren't allowed. */
export const parseDay = (value: unknown, fieldName: string): string => {
  ensureRequiredString(value, fieldName);

  if (typeof value !== "string" || !isDay(value)) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  return value;
};

/** A day in the form in which Prisma reads and writes a date without a time. */
export const parseDateOnly = (value: unknown, fieldName: string): Date => new Date(parseDay(value, fieldName));

const assertDaysInOrder = (fromDate: string, toDate: string): void => {
  if (fromDate > toDate) {
    throw new HttpError(400, "fromDate must be less than or equal to toDate.");
  }
};

/** From the start of the day `fromDate` in India until just before the day after `toDate`. */
export const parseDayRange = (query: Record<string, unknown>): { from: Date; before: Date } => {
  const fromDate = parseDay(query.fromDate, "fromDate");
  const toDate = parseDay(query.toDate, "toDate");
  assertDaysInOrder(fromDate, toDate);

  return { from: getStartOfDayInIndia(fromDate), before: getEndOfDayInIndia(toDate) };
};

/** The same, with null for a day that is left out. */
export const parseOptionalDayRange = (query: Record<string, unknown>): { from: Date | null; before: Date | null } => {
  const fromDate = query.fromDate === undefined ? null : parseDay(query.fromDate, "fromDate");
  const toDate = query.toDate === undefined ? null : parseDay(query.toDate, "toDate");

  if (fromDate !== null && toDate !== null) {
    assertDaysInOrder(fromDate, toDate);
  }

  return {
    from: fromDate === null ? null : getStartOfDayInIndia(fromDate),
    before: toDate === null ? null : getEndOfDayInIndia(toDate),
  };
};

const toDateTime = (value: string, fieldName: string): Date => {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  return date;
};

export const parseRequiredDateTime = (value: unknown, fieldName: string): Date =>
  toDateTime(ensureRequiredString(value, fieldName), fieldName);

/** Null when it is left out or blank. */
export const parseOptionalDateTime = (value: unknown, fieldName: string): Date | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  return value.trim() === "" ? null : toDateTime(value.trim(), fieldName);
};
