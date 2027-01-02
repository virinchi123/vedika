import { HttpError } from "../auth/http-error.js";
import {
  ensureBoolean,
  ensureObject,
  parseId,
  parseIfSent,
  parseList,
  parseOptionalText,
} from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { decimalPattern, largestAmount } from "../lib/money.js";
import { parseNewPackageFile, type PackageFileChanges } from "./package-files.js";
import type { ServicePackagePayload, ServicePackageUpdate } from "./service-package.service.js";

const maxCommentsLength = 500;

export const parseServicePackageId = (value: unknown): string => parseId(value, "servicePackageId");

const parseName = (value: unknown): string => parseDisplayName(value, "Service package name");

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
  const comments = parseOptionalText(value, "comments");

  if (comments !== null && comments.length > maxCommentsLength) {
    throw new HttpError(400, `comments must be ${maxCommentsLength} characters or fewer.`);
  }

  return comments;
};

export const parseCreateServicePackageInput = (
  value: unknown,
): ServicePackagePayload & Pick<PackageFileChanges, "addFiles"> => {
  const body = ensureObject(value, "body");

  return {
    name: parseName(body.name),
    serviceCategoryId: parseId(body.serviceCategoryId, "serviceCategoryId"),
    serviceGradeId: parseId(body.serviceGradeId, "serviceGradeId"),
    vendorPrice: parsePrice(body.vendorPrice, "vendorPrice"),
    customerPrice: parsePrice(body.customerPrice, "customerPrice"),
    comments: parseComments(body.comments),
    addFiles: parseList(body.addFiles, "addFiles", parseNewPackageFile),
  };
};

export const parseUpdateServicePackageInput = (value: unknown): ServicePackageUpdate & PackageFileChanges => {
  const body = ensureObject(value, "body");

  return {
    name: parseIfSent(body, "name", parseName),
    serviceCategoryId: parseIfSent(body, "serviceCategoryId", parseId),
    serviceGradeId: parseIfSent(body, "serviceGradeId", parseId),
    vendorPrice: parseIfSent(body, "vendorPrice", parsePrice),
    customerPrice: parseIfSent(body, "customerPrice", parsePrice),
    comments: parseIfSent(body, "comments", parseComments),
    addFiles: parseList(body.addFiles, "addFiles", parseNewPackageFile),
    removeFileIds: parseList(body.removeFileIds, "removeFileIds", parseId),
  };
};

export const parseServicePackageEnabled = (value: unknown): boolean =>
  ensureBoolean(ensureObject(value, "body").enabled, "enabled");
