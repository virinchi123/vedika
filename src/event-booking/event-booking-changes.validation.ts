import { HttpError } from "../auth/http-error.js";
import { EventServiceMode } from "../generated/prisma/enums.js";
import {
  assertNoControlCharacters,
  assertNoRepeats,
  ensureObject,
  ensureRequiredString,
  parseChanges,
  parseId,
  parseIds,
  parseIfSent,
  parseList,
  parseOptionalId,
  parseOptionalText,
  parseRequiredText,
} from "../lib/crud-validation.js";
import { parseDay, parseOptionalDateTime, parseRequiredDateTime } from "../lib/date-validation.js";
import { parseEventDocumentPath, parseNewEventDocumentPath } from "../stored-file/stored-file.paths.js";
import type { EventBookingChanges } from "./event-booking-changes.service.js";
import type { EventDetails } from "./event-booking-update.js";
import { parseEventBookingMode } from "./event-booking.validation.js";
import type { ServiceConfigurationInput } from "./service-configuration.js";

const parseDetails = (value: unknown): Partial<EventDetails> => {
  const details = ensureObject(value, "details");

  return {
    mode: parseIfSent(details, "mode", parseEventBookingMode),
    eventStatusId: parseIfSent(details, "eventStatusId", parseId),
    eventTypeId: parseIfSent(details, "eventTypeId", parseId),
    bookingStart: parseIfSent(details, "bookingStart", parseRequiredDateTime),
    bookingEnd: parseIfSent(details, "bookingEnd", parseRequiredDateTime),
    muhurat: parseIfSent(details, "muhurat", parseOptionalDateTime),
    customerName: parseIfSent(details, "customerName", parseRequiredText),
    phoneNumber1: parseIfSent(details, "phoneNumber1", parseRequiredText),
    phoneNumber2: parseIfSent(details, "phoneNumber2", parseOptionalText),
    phoneNumber3: parseIfSent(details, "phoneNumber3", parseOptionalText),
    referredBy: parseIfSent(details, "referredBy", parseOptionalText),
  };
};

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

const parseDocumentName = (value: unknown): string => {
  const originalName = ensureRequiredString(value, "originalName");
  assertNoControlCharacters(originalName, "originalName");

  return originalName;
};

const parseDocuments = (value: unknown, eventBookingId: string): EventBookingChanges["documents"] => {
  const documents = ensureObject(value, "documents");
  const add = parseChanges(documents.add, "add", (item, itemName) => {
    const { gcsPath, originalName } = ensureObject(item, itemName);

    return {
      originalName: parseDocumentName(originalName),
      ...parseNewEventDocumentPath(gcsPath, eventBookingId),
    };
  });
  const rename = parseChanges(documents.rename, "rename", (item, itemName) => {
    const { gcsPath, originalName } = ensureObject(item, itemName);

    return {
      originalName: parseDocumentName(originalName),
      gcsPath: parseEventDocumentPath(gcsPath, eventBookingId),
    };
  });
  const removePaths = parseChanges(documents.removePaths, "removePaths", (path) =>
    parseEventDocumentPath(path, eventBookingId),
  );
  // Only for the names: a path can be removed twice.
  assertNoRepeats([...rename.map(({ gcsPath }) => gcsPath), ...new Set(removePaths)], "document");

  return { add, rename, removePaths };
};

export const parseEventBookingChangesInput = (value: unknown, eventBookingId: string): EventBookingChanges => {
  const body = ensureObject(value, "body");

  return {
    baseUpdatedAt: parseRequiredDateTime(body.baseUpdatedAt, "baseUpdatedAt"),
    details: parseDetails(body.details ?? {}),
    nextFollowupDate: parseIfSent(body, "nextFollowupDate", parseDay),
    serviceProviderIds: parseIfSent(body, "serviceProviderIds", parseIds),
    serviceConfiguration: parseIfSent(body, "serviceConfiguration", parseServiceConfiguration),
    documents: parseDocuments(body.documents ?? {}, eventBookingId),
  };
};
