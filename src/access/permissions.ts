import type { Role } from "../auth/auth.types.js";

export type Permission = "users.manage" | "business.read" | "business.write";

const allowedRoles: Readonly<Record<Permission, readonly Role[]>> = {
  "users.manage": ["ADMIN"],
  "business.read": ["ADMIN", "MANAGER", "VIEWER"],
  "business.write": ["ADMIN", "MANAGER"],
};

export const isAllowed = (roles: readonly Role[], permission: Permission): boolean =>
  roles.some((role) => allowedRoles[permission].includes(role));
