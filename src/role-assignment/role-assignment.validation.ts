import { assertNoControlCharacters } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { StaffRole } from "../generated/prisma/enums.js";
import { ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import { parseServiceCategoryId } from "../service-category/service-category.validation.js";
import { parseUserId } from "../user/user.validation.js";
import type { StaffRoleAssignment, VendorPair } from "./role-assignment.service.js";

const maxItems = 100;
const staffRoles = Object.values(StaffRole);

const parseStaffRole = (value: unknown): StaffRole => {
  const role = staffRoles.find((option) => option === value);

  if (role === undefined) {
    throw new HttpError(400, "role must be ADMIN, MANAGER or VIEWER.");
  }

  return role;
};

const parseItems = (value: unknown, fieldName: string, itemsLabel: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  if (value.length === 0 || value.length > maxItems) {
    throw new HttpError(400, `Select between 1 and ${maxItems} ${itemsLabel}.`);
  }

  return value;
};

const parseSelectedCategoryId = (value: unknown): string => {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    throw new HttpError(400, "Select a service category for every Vendor.");
  }

  return parseServiceCategoryId(value);
};

export const parseAssignStaffRoleInput = (value: unknown): { role: StaffRole; userIds: string[] } => {
  const body = ensureObject(value, "body");
  const role = parseStaffRole(body.role);
  const userIds = parseItems(body.userIds, "userIds", "users").map(parseUserId);

  return { role, userIds: [...new Set(userIds)] };
};

export const parseStaffRoleAssignment = (params: Record<string, unknown>): StaffRoleAssignment => ({
  role: parseStaffRole(params.role),
  userId: parseUserId(params.userId),
});

export const parseAssignVendorsInput = (value: unknown): VendorPair[] => {
  const body = ensureObject(value, "body");
  const pairs = parseItems(body.assignments, "assignments", "Vendor assignments").map((item): VendorPair => {
    const assignment = ensureObject(item, "assignment");

    return {
      userId: parseUserId(assignment.userId),
      serviceCategoryId: parseSelectedCategoryId(assignment.serviceCategoryId),
    };
  });

  // Keeps each pair once.
  return [
    ...new Map(pairs.map((pair) => [JSON.stringify([pair.userId, pair.serviceCategoryId]), pair])).values(),
  ];
};

export const parseChangeVendorCategoryInput = (value: unknown): string =>
  parseSelectedCategoryId(ensureObject(value, "body").serviceCategoryId);

export const parseVendorAssignmentId = (value: unknown): string => {
  const vendorAssignmentId = ensureRequiredString(value, "vendorAssignmentId");
  assertNoControlCharacters(vendorAssignmentId, "vendorAssignmentId");

  return vendorAssignmentId;
};
