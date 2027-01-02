import type { Role } from "../auth/auth.types.js";
import type { Prisma } from "../generated/prisma/client.js";

export const userRolesSelect = {
  roles: {
    select: {
      role: true,
    },
  },
  vendorAssignments: {
    select: {
      id: true,
    },
    take: 1,
  },
} satisfies Prisma.UserSelect;

type UserRolesRecord = Prisma.UserGetPayload<{
  select: typeof userRolesSelect;
}>;

const roleOrder: readonly Role[] = ["ADMIN", "MANAGER", "VENDOR", "VIEWER"];

export const toRoles = ({ roles, vendorAssignments }: UserRolesRecord): Role[] => {
  const heldRoles = new Set<Role>(roles.map(({ role }) => role));

  if (vendorAssignments.length > 0) {
    heldRoles.add("VENDOR");
  }

  return roleOrder.filter((role) => heldRoles.has(role));
};
