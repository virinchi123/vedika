import { assertNoControlCharacters } from "../lib/crud-validation.js";
import { normalizeIndianPhoneNumber } from "../lib/phone-number.js";
import {HttpError} from "./http-error.js";

const emailPattern = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;
// The pattern's cost grows with the square of the length, so longer values never reach it.
const maxEmailAddressLength = 254;
const indianMobileNumberPattern = /^[6-9]\d{9}$/;
type OptionalStringParserOptions = {
  fieldName: string;
  maxLength?: number;
  trim?: boolean;
};

const ensureString = (value: unknown, fieldName: string, trim = true): string => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  const normalizedValue = trim ? value.trim() : value;

  if (!normalizedValue) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  return normalizedValue;
};

export const normalizeEmailAddress = (emailAddress: string): string => {
  return emailAddress.trim().toLowerCase();
};

export const parseEmailAddress = (value: unknown, fieldName = "emailAddress"): string => {
  const emailAddress = normalizeEmailAddress(ensureString(value, fieldName));

  if (emailAddress.length > maxEmailAddressLength || !emailPattern.test(emailAddress)) {
    throw new HttpError(400, `${fieldName} must be a valid email address.`);
  }

  return emailAddress;
};

export type LoginIdentifier = { phoneNumber: string } | { emailAddress: string };

export const parseLoginIdentifier = (phoneNumber: unknown, emailAddress: unknown): LoginIdentifier => {
  const hasPhoneNumber = phoneNumber !== undefined && phoneNumber !== null;
  const hasEmailAddress = emailAddress !== undefined && emailAddress !== null;

  if (hasPhoneNumber === hasEmailAddress) {
    throw new HttpError(400, "Provide either phoneNumber or emailAddress.");
  }

  return hasPhoneNumber
    ? { phoneNumber: parseIndianMobileNumber(phoneNumber) }
    : { emailAddress: parseEmailAddress(emailAddress) };
};

export const parsePassword = (value: unknown): string => {
  const password = ensureString(value, "password", false);

  if (password.length < 8) {
    throw new HttpError(400, "password must be at least 8 characters long.");
  }

  return password;
};

// Has no length rule: a password that is too short is just an incorrect one.
export const parseCurrentPassword = (value: unknown): string => {
  return ensureString(value, "currentPassword", false);
};

export const parseNewPassword = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 128 ||
    !/\p{L}/u.test(value) ||
    !/\d/.test(value) ||
    !/[^\p{L}\d\s]/u.test(value)
  ) {
    throw new HttpError(
      400,
      "Password must be 8 to 128 characters and include a letter, a number and a special character.",
    );
  }

  return value;
};

const toCanonicalPhoneNumber = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  try {
    return normalizeIndianPhoneNumber(value, "phoneNumber");
  } catch {
    return null;
  }
};

export const parseIndianMobileNumber = (value: unknown): string => {
  const phoneNumber = toCanonicalPhoneNumber(value);
  // toCanonicalPhoneNumber drops the plus sign, so a foreign or incomplete number could pass as 10 digits.
  const hasWrongCountryCode =
    typeof value === "string" && value.trim().startsWith("+") && !/^91\d{10}$/.test(value.replace(/\D/g, ""));

  if (phoneNumber === null || hasWrongCountryCode || !indianMobileNumberPattern.test(phoneNumber)) {
    throw new HttpError(400, "Enter a valid 10-digit Indian mobile number.");
  }

  return phoneNumber;
};

// Null means text that isn't an Indian mobile number, such as the number of a foreign SIM.
export const parseDevicePhoneNumber = (value: unknown): string | null => {
  if (typeof value !== "string") {
    throw new HttpError(400, "phoneNumber must be a string.");
  }

  try {
    return parseIndianMobileNumber(value);
  } catch {
    return null;
  }
};

export const parseRefreshToken = (value: unknown): string => {
  return ensureString(value, "refreshToken");
};

export const parseOptionalString = (
  value: unknown,
  { fieldName, maxLength, trim = true }: OptionalStringParserOptions,
): string | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  const normalizedValue = trim ? value.trim() : value;

  if (!normalizedValue) {
    return null;
  }

  if (typeof maxLength === "number") {
    return normalizedValue.slice(0, maxLength);
  }

  return normalizedValue;
};

export const parseDeviceName = (value: unknown): string | null => {
  const deviceName = parseOptionalString(value, { fieldName: "deviceName" });

  if (deviceName === null) {
    return null;
  }

  assertNoControlCharacters(deviceName, "deviceName");

  return deviceName.slice(0, 120);
};
