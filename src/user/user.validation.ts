import {
  assertNoControlCharacters,
  parseIndianMobileNumber,
  parseNewPassword,
  parseOptionalString,
} from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { StaffRole } from "../generated/prisma/enums.js";
import { ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import type { CreateUserInput, ListUsersInput, UserRoleFilter } from "./user.service.js";

const maxNameLength = 120;
const roleFilters: readonly UserRoleFilter[] = ["ADMIN", "MANAGER", "VENDOR", "VIEWER", "NONE"];
const excludableRoles = Object.values(StaffRole);

// A repeated value arrives as an array, which is never one of the options.
const parseOptionalChoice = <T extends string>(
  value: unknown,
  choices: readonly T[],
  invalidMessage: string,
): T | null => {
  if (value === undefined) {
    return null;
  }

  const choice = choices.find((option) => option === value);

  if (choice === undefined) {
    throw new HttpError(400, invalidMessage);
  }

  return choice;
};

export const parseListUsersInput = (value: unknown): ListUsersInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, { parseCursor: parseCreatedAtCursor });
  const search = parseOptionalString(query.search, { fieldName: "search" });
  const role = parseOptionalChoice(
    query.role,
    roleFilters,
    "role must be ADMIN, MANAGER, VENDOR, VIEWER or NONE.",
  );
  const excludeRole = parseOptionalChoice(
    query.excludeRole,
    excludableRoles,
    "excludeRole must be ADMIN, MANAGER or VIEWER.",
  );

  if (search !== null) {
    assertNoControlCharacters(search, "search");
  }

  if (role !== null && excludeRole !== null) {
    throw new HttpError(400, "Use role or excludeRole, not both.");
  }

  return { ...pageParams, search, role, excludeRole };
};

export const parseCreateUserInput = (value: unknown): CreateUserInput => {
  const body = ensureObject(value, "body");
  const name = ensureRequiredString(body.name, "User name");

  if (name.length > maxNameLength) {
    throw new HttpError(400, `User name must be ${maxNameLength} characters or fewer.`);
  }

  assertNoControlCharacters(name, "User name");

  return {
    name,
    phoneNumber: parseIndianMobileNumber(body.phoneNumber),
    password: parseNewPassword(body.password),
  };
};

export const parseUserId = (value: unknown): string => {
  const userId = ensureRequiredString(value, "userId");
  assertNoControlCharacters(userId, "userId");

  return userId;
};
