import type { PublicUser, Role } from "../auth/auth.types.js";
import { HttpError } from "../auth/http-error.js";
import { hashPassword } from "../auth/password.js";
import { Prisma, type StaffRole } from "../generated/prisma/client.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorPageParams,
  type PageInfo,
} from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { withUserAdminLock } from "./user-admin-lock.js";
import { recordUserAudit } from "./user-audit.js";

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

export type UserRoleFilter = Role | "NONE";

export type ListUsersInput = CursorPageParams<CreatedAtCursor> & {
  search: string | null;
  role: UserRoleFilter | null;
  excludeRole: StaffRole | null;
};

export type CreateUserInput = { name: string; phoneNumber: string; password: string };

// Prisma passes these to LIKE unchanged, where they are wildcards and the escape character.
const escapeLikePattern = (value: string): string => value.replace(/[\\%_]/g, "\\$&");

// Text that can only be a mobile number is searched from its first digit. Other text needs a few digits, so that
// "Manager 1" doesn't match every number with a 1.
const phoneTextPattern = /^[\d\s+()-]+$/;
const minPhoneDigitsInOtherText = 3;

// Numbers are stored as 10 digits, so this drops what people may write before them: 0, 91, +91 or 0091.
const toPhoneSearchDigits = (search: string): string => {
  const allDigits = search.replace(/\D/g, "");
  const digits = allDigits.length > 10 ? allDigits.replace(/^0+/, "") : allDigits;
  // "+9" is a +91 that is still being typed.
  const hasCountryCode =
    search === "+9" || search.startsWith("+91") || (digits.length > 10 && digits.startsWith("91"));

  return hasCountryCode ? digits.slice(2) : digits;
};

const buildSearchWhere = (search: string): Prisma.UserWhereInput => {
  const nameMatches: Prisma.UserWhereInput = {
    name: { contains: escapeLikePattern(search), mode: "insensitive" },
  };
  const isPhoneText = phoneTextPattern.test(search);
  const digits = toPhoneSearchDigits(isPhoneText ? search.replace(/[\s()-]/g, "") : search);

  // With no digits left, every number would match.
  if (digits.length < (isPhoneText ? 1 : minPhoneDigitsInOtherText)) {
    return nameMatches;
  }

  return { OR: [nameMatches, { phoneNumber: { contains: digits } }] };
};

const buildRoleWhere = (role: UserRoleFilter): Prisma.UserWhereInput => {
  switch (role) {
    case "NONE":
      return { roles: { none: {} }, vendorAssignments: { none: {} } };
    case "VENDOR":
      return { vendorAssignments: { some: {} } };
    default:
      return { roles: { some: { role } } };
  }
};

export const listUsers = async ({
  search,
  role,
  excludeRole,
  limit,
  cursor,
}: ListUsersInput): Promise<{ users: PublicUser[]; total: number; pageInfo: PageInfo }> => {
  const where: Prisma.UserWhereInput = {
    AND: [
      search === null ? {} : buildSearchWhere(search),
      role === null ? {} : buildRoleWhere(role),
      excludeRole === null ? {} : { roles: { none: { role: excludeRole } } },
    ],
  };

  // One snapshot, so a change in between can't make the page, its roles and the total disagree.
  const [users, total] = await prisma.$transaction(
    [
      prisma.user.findMany({
        where: { AND: [where, buildCreatedAtDescCursorWhere(cursor) ?? {}] },
        orderBy: buildCreatedAtDescCursorOrderBy(),
        take: limit + 1,
        select: publicUserSelect,
      }),
      prisma.user.count({ where }),
    ],
    { isolationLevel: "RepeatableRead" },
  );
  const { items, pageInfo } = buildCursorPage({
    items: users.map(toPublicUser),
    limit,
    getCursor: getCreatedAtCursor,
  });

  return { users: items, total, pageInfo };
};

export const toAuditActor = ({ id, name, phoneNumber, emailAddress }: PublicUser): { id: string; name: string } => ({
  id,
  name: name ?? phoneNumber ?? emailAddress ?? id,
});

export const createUser = async (
  actor: PublicUser,
  { name, phoneNumber, password }: CreateUserInput,
): Promise<PublicUser> => {
  // Slow, so it runs before the transaction takes the lock.
  const passwordHash = await hashPassword(password);

  return withUserAdminLock(actor.id, async (transactionClient) => {
    const user = await createUserRecord(transactionClient, { name, phoneNumber, passwordHash });
    await recordUserAudit(transactionClient, { action: "USER_CREATED", actor: toAuditActor(actor), target: user });

    return user;
  });
};

// An Admin always remains: the lock proves that the actor is still one, and they can't delete themselves.
export const deleteUser = async (actor: PublicUser, userId: string): Promise<void> => {
  await withUserAdminLock(actor.id, async (transactionClient) => {
    if (userId === actor.id) {
      throw new HttpError(409, "You can't delete your own account.");
    }

    const target = await transactionClient.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, phoneNumber: true },
    });

    if (target === null) {
      throw new HttpError(404, "User not found.");
    }

    // The database also deletes the user's sessions, roles and vendor assignments.
    await transactionClient.user.delete({ where: { id: userId } });
    await recordUserAudit(transactionClient, { action: "USER_DELETED", actor: toAuditActor(actor), target });
  });
};
