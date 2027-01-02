import { HttpError } from "../auth/http-error.js";
import { ensureRequiredString } from "./crud-validation.js";

const timeOfDayPattern = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

// A time of day is stored without a date or time zone. Prisma reads and writes it as that time on 1 January 1970 in UTC.
export const parseTimeOfDay = (value: unknown, fieldName: string): Date => {
  const timeMatch = ensureRequiredString(value, fieldName).match(timeOfDayPattern);

  if (timeMatch === null) {
    throw new HttpError(400, `${fieldName} must be a valid time of day in HH:mm or HH:mm:ss format.`);
  }

  const [, hours, minutes, seconds = "00"] = timeMatch;

  return new Date(Date.UTC(1970, 0, 1, Number(hours), Number(minutes), Number(seconds)));
};

export const formatTimeOfDay = (value: Date): string => {
  const hours = String(value.getUTCHours()).padStart(2, "0");
  const minutes = String(value.getUTCMinutes()).padStart(2, "0");
  const seconds = String(value.getUTCSeconds()).padStart(2, "0");

  return `${hours}:${minutes}:${seconds}`;
};
