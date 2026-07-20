import { HttpError } from "../auth/http-error.js";

const isoDateTimeWithOffsetPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))$/;

/** Parse an ISO instant query value. Date-only values are deliberately rejected. */
export const parseOptionalIsoInstantQueryParam = (
  value: unknown,
  fieldName: string,
): Date | null => {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value) || typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  const normalizedValue = value.trim();
  const parts = normalizedValue.match(isoDateTimeWithOffsetPattern);
  const parsed = new Date(normalizedValue);
  const year = Number(parts?.[1]);
  const month = Number(parts?.[2]);
  const day = Number(parts?.[3]);
  const hour = Number(parts?.[4]);
  const minute = Number(parts?.[5]);
  const second = Number(parts?.[6] ?? 0);
  const offsetHour = Number(parts?.[8] ?? 0);
  const offsetMinute = Number(parts?.[9] ?? 0);
  const lastDayOfMonth = new Date(0);
  lastDayOfMonth.setUTCFullYear(year, month, 0);
  const validCalendarParts =
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= lastDayOfMonth.getUTCDate() &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 14 &&
    offsetMinute <= 59 &&
    (offsetHour < 14 || offsetMinute === 0);

  if (parts === null || !validCalendarParts || Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};
