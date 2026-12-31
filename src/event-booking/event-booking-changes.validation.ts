import { HttpError } from "../auth/http-error.js";
import type { EventDocumentChanges } from "../file/event-documents.js";
import { EventServiceMode } from "../generated/prisma/enums.js";
import {
  assertNoControlCharacters,
  assertNoRepeats,
  ensureObject,
  ensureRequiredString,
  parseChanges,
  parseId,
  parseList,
  parseOptionalId,
} from "../lib/crud-validation.js";
import { parseEventDocumentPath, parseNewEventDocumentPath } from "../stored-file/stored-file.paths.js";
import type { EventBookingChanges } from "./event-booking-changes.service.js";
import type { EventDetails } from "./event-booking-update.js";
import {
  parseEventBookingMode,
  parseOptionalDateTime,
  parseOptionalString,
  parseRequiredDateOnly,
  parseRequiredDateTime,
  parseServiceProviderIds,
} from "./event-booking.validation.js";
import type { ServiceConfigurationInput } from "./service-configuration.js";

// Undefined for what is left out, which then stays as it is.
const parseIfSent = <TValue>(
  body: Record<string, unknown>,
  fieldName: string,
  parse: (value: unknown, fieldName: string) => TValue,
): TValue | undefined => (body[fieldName] === undefined ? undefined : parse(body[fieldName], fieldName));

const parseDetails = (value: unknown): Partial<EventDetails> => {
  const details = ensureObject(value, "details");

  return {
    mode: parseIfSent(details, "mode", parseEventBookingMode),
    eventStatusId: parseIfSent(details, "eventStatusId", parseId),
    eventTypeId: parseIfSent(details, "eventTypeId", parseId),
    bookingStart: parseIfSent(details, "bookingStart", parseRequiredDateTime),
    bookingEnd: parseIfSent(details, "bookingEnd", parseRequiredDateTime),
    muhurat: parseIfSent(details, "muhurat", parseOptionalDateTime),
    customerName: parseIfSent(details, "customerName", ensureRequiredString),
    phoneNumber1: parseIfSent(details, "phoneNumber1", ensureRequiredString),
    phoneNumber2: parseIfSent(details, "phoneNumber2", parseOptionalString),
    phoneNumber3: parseIfSent(details, "phoneNumber3", parseOptionalString),
    referredBy: parseIfSent(details, "referredBy", parseOptionalString),
  };
};

const parseDay = (value: unknown, fieldName: string): string =>
  parseRequiredDateOnly(value, fieldName).toISOString().slice(0, 10);

const parseServiceMode = (value: unknown): EventServiceMode | null => {
  const mode = Object.values(EventServiceMode).find((each) => each === value);

  if (mode === undefined && value !== null) {
    throw new HttpError(400, "mode must be ALA_CARTE, PACKAGE_DRIVEN or null.");
  }

  return mode ?? null;
};

const parseServiceConfiguration = (value: unknown): ServiceConfigurationInput => {
  const configuration = ensureObject(value, "serviceConfiguration");
  const mode = parseServiceMode(configuration.mode);
  // The list replaces the saved one, so leaving it out can't mean that it is empty.
  const categories = parseList(configuration.categories ?? null, "categories", (item, itemName) => {
    const { serviceCategoryId, servicePackageId } = ensureObject(item, itemName);

    return {
      serviceCategoryId: parseId(serviceCategoryId, "serviceCategoryId"),
      servicePackageId: parseOptionalId(servicePackageId, "servicePackageId"),
    };
  });
  assertNoRepeats(categories.map(({ serviceCategoryId }) => serviceCategoryId), "service category");

  return { mode, categories };
};

const parseDocuments = (value: unknown, eventBookingId: string): EventDocumentChanges => {
  const { add, removePaths } = ensureObject(value, "documents");

  return {
    add: parseChanges(add, "add", (item, itemName) => {
      const document = ensureObject(item, itemName);
      const originalName = ensureRequiredString(document.originalName, "originalName");
      assertNoControlCharacters(originalName, "originalName");

      return { ...parseNewEventDocumentPath(document.gcsPath, eventBookingId), originalName };
    }),
    removePaths: parseChanges(removePaths, "removePaths", (path) => parseEventDocumentPath(path, eventBookingId)),
  };
};

export const parseEventBookingChangesInput = (value: unknown, eventBookingId: string): EventBookingChanges => {
  const body = ensureObject(value, "body");

  return {
    baseUpdatedAt: parseRequiredDateTime(body.baseUpdatedAt, "baseUpdatedAt"),
    details: parseDetails(body.details ?? {}),
    nextFollowupDate: parseIfSent(body, "nextFollowupDate", parseDay),
    serviceProviderIds: parseIfSent(body, "serviceProviderIds", parseServiceProviderIds),
    serviceConfiguration: parseIfSent(body, "serviceConfiguration", parseServiceConfiguration),
    documents: parseDocuments(body.documents ?? {}, eventBookingId),
  };
};
