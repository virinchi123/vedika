import type { PublicUser, Role } from "../auth/auth.types.js";
import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";

export const publicUserSelect = {
  id: true,
  name: true,
  emailAddress: true,
  phoneNumber: true,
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
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

export type PublicUserRecord = Prisma.UserGetPayload<{
  select: typeof publicUserSelect;
}>;

const roleOrder: readonly Role[] = ["ADMIN", "MANAGER", "VENDOR", "VIEWER"];

const toRoles = ({ roles, vendorAssignments }: PublicUserRecord): Role[] => {
  const heldRoles = new Set<Role>(roles.map(({ role }) => role));

  if (vendorAssignments.length > 0) {
    heldRoles.add("VENDOR");
  }

  return roleOrder.filter((role) => heldRoles.has(role));
};

export const toPublicUser = (user: PublicUserRecord): PublicUser => {
  return {
    id: user.id,
    name: user.name,
    emailAddress: user.emailAddress,
    phoneNumber: user.phoneNumber,
    roles: toRoles(user),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
};

const createUserConflictMessages = {
  phoneNumber: "A user with this mobile number already exists.",
} as const;

export const createUserRecord = async (
  transactionClient: Prisma.TransactionClient,
  { name, phoneNumber, passwordHash }: { name: string; phoneNumber: string; passwordHash: string },
): Promise<PublicUser> => {
  try {
    const user = await transactionClient.user.create({
      data: {
        name,
        phoneNumber,
        passwordHash,
      },
      select: publicUserSelect,
    });

    return toPublicUser(user);
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, createUserConflictMessages);
    if (conflictMessage !== null) {
      throw new HttpError(409, conflictMessage);
    }

    throw error;
  }
};
