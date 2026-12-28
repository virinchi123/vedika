import { HttpError } from "../auth/http-error.js";
import { createCrudValidators, parseId } from "../lib/crud-validation.js";
import { parseCreatedAtCursor } from "../lib/listing.js";
import { parseTimeOfDay } from "../lib/time-of-day.js";
import type {
  DefaultBookingConfigurationListCursor,
  DefaultBookingConfigurationPayload,
  ListDefaultBookingConfigurationsInput,
} from "./default-booking-configuration.service.js";

const parseDefaultDurationInMinutes = (value: unknown): number => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new HttpError(
      400,
      "defaultDurationInMinutes must be a positive integer.",
    );
  }

  return value;
};

const parseDefaultBookingConfigurationPayload = (
  payload: Record<string, unknown>,
): DefaultBookingConfigurationPayload => {
  return {
    eventTypeId: parseId(payload.eventTypeId, "eventTypeId"),
    defaultStartTime: parseTimeOfDay(payload.defaultStartTime, "defaultStartTime"),
    defaultDurationInMinutes: parseDefaultDurationInMinutes(
      payload.defaultDurationInMinutes,
    ),
  };
};

const parseDefaultBookingConfigurationListCursor = (
  value: string,
): DefaultBookingConfigurationListCursor => {
  return parseCreatedAtCursor(value);
};

const defaultBookingConfigurationValidators = createCrudValidators<
  DefaultBookingConfigurationPayload,
  DefaultBookingConfigurationListCursor
>({
  idFieldName: "defaultBookingConfigurationId",
  parseCursor: parseDefaultBookingConfigurationListCursor,
  parseCreateBody: parseDefaultBookingConfigurationPayload,
});

export const parseDefaultBookingConfigurationId =
  defaultBookingConfigurationValidators.parseId;
export const parseListDefaultBookingConfigurationsInput: (
  value: unknown,
) => ListDefaultBookingConfigurationsInput =
  defaultBookingConfigurationValidators.parseListInput;
export const parseUpdateDefaultBookingConfigurationInput =
  defaultBookingConfigurationValidators.parseUpdateInput;
