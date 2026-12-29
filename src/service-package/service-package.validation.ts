import { HttpError } from "../auth/http-error.js";
import { parseOptionalString } from "../auth/auth.validation.js";
import { ensureBoolean, ensureObject, parseId } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { largestAmount } from "../payment/paid-totals.js";
import { decimalPattern } from "../payment/payment.validation.js";
import { parseNewPackageFile, type PackageFileChanges } from "./package-files.js";
import type { ServicePackagePayload } from "./service-package.service.js";

const maxCommentsLength = 500;

export const parseServicePackageId = (value: unknown): string => parseId(value, "servicePackageId");

const parsePrice = (value: unknown, fieldName: string): string => {
  const price = typeof value === "string" ? value.trim() : "";

  if (!decimalPattern.test(price) || largestAmount.lessThan(price)) {
    throw new HttpError(
      400,
      `${fieldName} must be from 0 to ${largestAmount.toFixed(2)}, with up to 2 decimal places.`,
    );
  }

  return price;
};

const parseComments = (value: unknown): string | null => {
  const comments = parseOptionalString(value, { fieldName: "comments" });

  if (comments === null) {
    return null;
  }

  if (comments.length > maxCommentsLength) {
    throw new HttpError(400, `comments must be ${maxCommentsLength} characters or fewer.`);
  }

  // Every control character except tabs and line breaks.
  if (/[^\P{Cc}\t\r\n]/u.test(comments)) {
    throw new HttpError(400, "comments must not contain control characters.");
  }

  return comments;
};

// A list that is left out has no items.
const parseList = <TItem>(
  value: unknown,
  fieldName: string,
  parseItem: (item: unknown, itemName: string) => TItem,
): TItem[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  return value.map((item, index) => parseItem(item, `${fieldName}[${index}]`));
};

export const parseCreateServicePackageInput = (
  value: unknown,
): ServicePackagePayload & Pick<PackageFileChanges, "addFiles"> => {
  const body = ensureObject(value, "body");

  return {
    name: parseDisplayName(body.name, "Service package name"),
    serviceCategoryId: parseId(body.serviceCategoryId, "serviceCategoryId"),
    serviceGradeId: parseId(body.serviceGradeId, "serviceGradeId"),
    vendorPrice: parsePrice(body.vendorPrice, "vendorPrice"),
    customerPrice: parsePrice(body.customerPrice, "customerPrice"),
    comments: parseComments(body.comments),
    addFiles: parseList(body.addFiles, "addFiles", parseNewPackageFile),
  };
};

export const parseUpdateServicePackageInput = (value: unknown): ServicePackagePayload & PackageFileChanges => {
  const body = ensureObject(value, "body");

  return {
    ...parseCreateServicePackageInput(body),
    removeFileIds: parseList(body.removeFileIds, "removeFileIds", parseId),
  };
};

export const parseServicePackageEnabled = (value: unknown): boolean =>
  ensureBoolean(ensureObject(value, "body").enabled, "enabled");
