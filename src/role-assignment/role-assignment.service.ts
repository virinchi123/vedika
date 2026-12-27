import type { PublicUser } from "../auth/auth.types.js";
import { HttpError } from "../auth/http-error.js";
import type { Prisma, StaffRole } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { withUserAdminLock } from "../user/user-admin-lock.js";
import { recordUserAudit } from "../user/user-audit.js";
import { toAuditActor } from "../user/user.service.js";

const userSummarySelect = {
  id: true,
  name: true,
  phoneNumber: true,
  emailAddress: true,
} satisfies Prisma.UserSelect;

const vendorAssignmentSelect = {
  id: true,
  user: { select: userSummarySelect },
  serviceCategory: { select: { id: true, name: true, enabled: true } },
} satisfies Prisma.VendorAssignmentSelect;

export type UserSummary = Prisma.UserGetPayload<{ select: typeof userSummarySelect }>;
export type VendorAssignment = Prisma.VendorAssignmentGetPayload<{ select: typeof vendorAssignmentSelect }>;

type StaffRoleGroup<TRole extends StaffRole> = { role: TRole; userCount: number; users: UserSummary[] };

export type RoleAssignments = {
  roles: [
    StaffRoleGroup<"ADMIN">,
    StaffRoleGroup<"MANAGER">,
    { role: "VENDOR"; userCount: number; assignments: VendorAssignment[] },
    StaffRoleGroup<"VIEWER">,
  ];
};

export type StaffRoleAssignment = { role: StaffRole; userId: string };
export type VendorPair = { userId: string; serviceCategoryId: string };

// "accent" ignores capitals but not accents.
const { compare: compareNames } = new Intl.Collator("en", { sensitivity: "accent" });

const compareIds = (first: string, second: string): number => (first < second ? -1 : first > second ? 1 : 0);

const compareUsers = (first: UserSummary, second: UserSummary): number =>
  compareNames(first.name ?? "", second.name ?? "") || compareIds(first.id, second.id);

const compareVendorAssignments = (first: VendorAssignment, second: VendorAssignment): number =>
  compareUsers(first.user, second.user) ||
  compareNames(first.serviceCategory.name, second.serviceCategory.name) ||
  compareIds(first.id, second.id);

// Several statements, so the caller provides one moment for all of them: a snapshot or the lock.
const readRoleAssignments = async (transactionClient: Prisma.TransactionClient): Promise<RoleAssignments> => {
  const userRoles = await transactionClient.userRole.findMany({
    select: { role: true, user: { select: userSummarySelect } },
  });
  const assignments = await transactionClient.vendorAssignment.findMany({ select: vendorAssignmentSelect });

  const toStaffRoleGroup = <TRole extends StaffRole>(role: TRole): StaffRoleGroup<TRole> => {
    const users = userRoles
      .filter((userRole) => userRole.role === role)
      .map(({ user }) => user)
      .sort(compareUsers);

    return { role, userCount: users.length, users };
  };

  return {
    roles: [
      toStaffRoleGroup("ADMIN"),
      toStaffRoleGroup("MANAGER"),
      {
        role: "VENDOR",
        userCount: new Set(assignments.map(({ user }) => user.id)).size,
        assignments: assignments.sort(compareVendorAssignments),
      },
      toStaffRoleGroup("VIEWER"),
    ],
  };
};

export const listRoleAssignments = (): Promise<RoleAssignments> =>
  prisma.$transaction(readRoleAssignments, { isolationLevel: "RepeatableRead" });

const assertAllUsersExist = (foundCount: number, selectedCount: number): void => {
  if (foundCount < selectedCount) {
    throw new HttpError(404, "One of the selected users no longer exists.");
  }
};

const roleAssignmentNotFound = (): HttpError => new HttpError(404, "Role assignment not found.");

const assertCategoryIsEnabled = ({ enabled }: { enabled: boolean }): void => {
  if (!enabled) {
    throw new HttpError(409, "This service category is disabled. Choose another.");
  }
};

const serviceCategoryNotFound = (): HttpError => new HttpError(404, "Service category not found.");

export const assignStaffRole = async (
  actor: PublicUser,
  { role, userIds }: { role: StaffRole; userIds: string[] },
): Promise<RoleAssignments> => {
  return withUserAdminLock(actor.id, async (transactionClient) => {
    const users = await transactionClient.user.findMany({
      where: { id: { in: userIds } },
      select: { ...userSummarySelect, roles: { where: { role }, select: { role: true } } },
    });
    assertAllUsersExist(users.length, userIds.length);

    const newHolders = users.filter(({ roles }) => roles.length === 0);
    await transactionClient.userRole.createMany({ data: newHolders.map(({ id }) => ({ userId: id, role })) });

    for (const target of newHolders) {
      await recordUserAudit(transactionClient, {
        action: "ROLE_ADDED",
        actor: toAuditActor(actor),
        target,
        detail: role,
      });
    }

    return readRoleAssignments(transactionClient);
  });
};

export const removeStaffRole = async (actor: PublicUser, { role, userId }: StaffRoleAssignment): Promise<void> => {
  await withUserAdminLock(actor.id, async (transactionClient) => {
    const where = { userId_role: { userId, role } };
    const userRole = await transactionClient.userRole.findUnique({
      where,
      select: { user: { select: userSummarySelect } },
    });

    if (userRole === null) {
      throw roleAssignmentNotFound();
    }

    // Admins can remove their own role, so this could be the last one.
    if (role === "ADMIN" && (await transactionClient.userRole.count({ where: { role } })) === 1) {
      throw new HttpError(409, "At least one Admin is required.");
    }

    await transactionClient.userRole.delete({ where });
    await recordUserAudit(transactionClient, {
      action: "ROLE_REMOVED",
      actor: toAuditActor(actor),
      target: userRole.user,
      detail: role,
    });
  });
};

export const assignVendors = async (actor: PublicUser, pairs: VendorPair[]): Promise<RoleAssignments> => {
  return withUserAdminLock(actor.id, async (transactionClient) => {
    const userIds = new Set(pairs.map(({ userId }) => userId));
    const users = await transactionClient.user.findMany({
      where: { id: { in: [...userIds] } },
      select: { ...userSummarySelect, vendorAssignments: { select: { serviceCategoryId: true } } },
    });
    assertAllUsersExist(users.length, userIds.size);

    const categories = await transactionClient.serviceCategory.findMany({
      where: { id: { in: [...new Set(pairs.map(({ serviceCategoryId }) => serviceCategoryId))] } },
      select: { id: true, name: true, enabled: true },
    });
    const usersById = new Map(users.map((user) => [user.id, user]));
    const categoriesById = new Map(categories.map((category) => [category.id, category]));

    const newAssignments = pairs.flatMap(({ userId, serviceCategoryId }) => {
      const user = usersById.get(userId)!;
      const category = categoriesById.get(serviceCategoryId);

      if (category === undefined) {
        throw serviceCategoryNotFound();
      }

      // Nothing changes for a pair that exists, so its category may be disabled.
      if (user.vendorAssignments.some((assignment) => assignment.serviceCategoryId === serviceCategoryId)) {
        return [];
      }

      assertCategoryIsEnabled(category);

      return [{ user, category }];
    });

    await transactionClient.vendorAssignment.createMany({
      data: newAssignments.map(({ user, category }) => ({ userId: user.id, serviceCategoryId: category.id })),
    });

    for (const { user, category } of newAssignments) {
      await recordUserAudit(transactionClient, {
        action: "VENDOR_CATEGORY_ADDED",
        actor: toAuditActor(actor),
        target: user,
        detail: category.name,
      });
    }

    return readRoleAssignments(transactionClient);
  });
};

const getVendorAssignment = async (
  transactionClient: Prisma.TransactionClient,
  id: string,
): Promise<VendorAssignment> => {
  const assignment = await transactionClient.vendorAssignment.findUnique({
    where: { id },
    select: vendorAssignmentSelect,
  });

  if (assignment === null) {
    throw roleAssignmentNotFound();
  }

  return assignment;
};

export const changeVendorCategory = async (
  actor: PublicUser,
  id: string,
  serviceCategoryId: string,
): Promise<RoleAssignments> => {
  return withUserAdminLock(actor.id, async (transactionClient) => {
    const { user, serviceCategory: currentCategory } = await getVendorAssignment(transactionClient, id);

    // Saving without a change is allowed, even when the category has been disabled.
    if (currentCategory.id === serviceCategoryId) {
      return readRoleAssignments(transactionClient);
    }

    const newCategory = await transactionClient.serviceCategory.findUnique({
      where: { id: serviceCategoryId },
      select: { name: true, enabled: true },
    });

    if (newCategory === null) {
      throw serviceCategoryNotFound();
    }

    assertCategoryIsEnabled(newCategory);

    const existingAssignment = await transactionClient.vendorAssignment.findUnique({
      where: { userId_serviceCategoryId: { userId: user.id, serviceCategoryId } },
      select: { id: true },
    });

    if (existingAssignment !== null) {
      throw new HttpError(409, "This user is already assigned to that service category.");
    }

    await transactionClient.vendorAssignment.update({ where: { id }, data: { serviceCategoryId } });

    for (const [action, { name }] of [
      ["VENDOR_CATEGORY_REMOVED", currentCategory],
      ["VENDOR_CATEGORY_ADDED", newCategory],
    ] as const) {
      await recordUserAudit(transactionClient, { action, actor: toAuditActor(actor), target: user, detail: name });
    }

    return readRoleAssignments(transactionClient);
  });
};

export const removeVendorAssignment = async (actor: PublicUser, id: string): Promise<void> => {
  await withUserAdminLock(actor.id, async (transactionClient) => {
    const { user, serviceCategory } = await getVendorAssignment(transactionClient, id);

    await transactionClient.vendorAssignment.delete({ where: { id } });
    await recordUserAudit(transactionClient, {
      action: "VENDOR_CATEGORY_REMOVED",
      actor: toAuditActor(actor),
      target: user,
      detail: serviceCategory.name,
    });
  });
};
