import type { Role } from "../auth/auth.types.js";

export type Permission = "users.manage" | "business.read" | "business.write" | "event.changeTimes";

const allowedRoles: Readonly<Record<Permission, readonly Role[]>> = {
  "users.manage": ["ADMIN"],
  "business.read": ["ADMIN", "MANAGER", "VIEWER"],
  "business.write": ["ADMIN", "MANAGER"],
  // The booking start and end of a saved event. Everything else about it needs business.write only.
  "event.changeTimes": ["ADMIN"],
};

export const isAllowed = (roles: readonly Role[], permission: Permission): boolean =>
  roles.some((role) => allowedRoles[permission].includes(role));
