import { randomUUID } from "node:crypto";

import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { buildCreatedAtDescCursorOrderBy } from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { lockUserAdministration } from "../user/user-admin-lock.js";
import {
  serviceCategoryConflictMessages,
  serviceCategorySelect,
  type ServiceCategoryResponse,
} from "./service-category.service.js";

type NewGrade = { serviceGradeId: string; enabled?: boolean }; // enabled defaults to true

// In update and updateGrades, a field that is left out keeps its value.
export type ServiceCategoryChanges = {
  add: { name: string; enabled?: boolean; grades: NewGrade[] }[]; // enabled defaults to true
  update: {
    id: string;
    name?: string;
    enabled?: boolean;
    addGrades: NewGrade[];
    updateGrades: { id: string; serviceGradeId?: string; enabled?: boolean }[]; // The id is the link's.
  }[];
};

const conflictMessages = {
  ...serviceCategoryConflictMessages,
  "serviceCategoryId,serviceGradeId": "This service grade is already in this service category.",
} as const;

const currentCategorySelect = {
  id: true,
  name: true,
  grades: {
    select: {
      id: true,
      serviceGradeId: true,
      enabled: true,
      createdAt: true,
      serviceGrade: { select: { name: true } },
      servicePackage: { select: { id: true } },
    },
  },
} satisfies Prisma.ServiceCategorySelect;

type CurrentCategory = Prisma.ServiceCategoryGetPayload<{ select: typeof currentCategorySelect }>;

// Locks the rows in the order of their ids. Locking them one by one as they are written could end in a deadlock.
const lockCategories = async (
  transactionClient: Prisma.TransactionClient,
  ids: string[],
): Promise<Map<string, CurrentCategory>> => {
  const locked = await transactionClient.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ServiceCategory" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR NO KEY UPDATE
  `;

  if (locked.length < ids.length) {
    throw new HttpError(404, "Service category not found.");
  }

  // FOR UPDATE also waits for packages that are being added to these links, and holds back new ones. So the packages
  // read below are the ones that count until this save ends.
  await transactionClient.$queryRaw`
    SELECT "id" FROM "ServiceCategoryGrade" WHERE "serviceCategoryId" = ANY(${ids}) ORDER BY "id" FOR UPDATE
  `;

  const categories = await transactionClient.serviceCategory.findMany({
    where: { id: { in: ids } },
    select: currentCategorySelect,
  });

  return new Map(categories.map((category) => [category.id, category]));
};

const serviceGradeNotFound = (): HttpError => new HttpError(404, "Service grade not found.");

const assertGradesExist = async (
  transactionClient: Prisma.TransactionClient,
  { add, update }: ServiceCategoryChanges,
): Promise<void> => {
  const ids = new Set([
    ...add.flatMap(({ grades }) => grades.map(({ serviceGradeId }) => serviceGradeId)),
    ...update.flatMap(({ addGrades, updateGrades }) =>
      [...addGrades, ...updateGrades].flatMap(({ serviceGradeId }) => serviceGradeId ?? []),
    ),
  ]);

  if ((await transactionClient.serviceGrade.count({ where: { id: { in: [...ids] } } })) < ids.size) {
    throw serviceGradeNotFound();
  }
};

// Rows are sorted by age, so the ones added in one save are 1 ms apart, starting here.
const getFirstTime = (existing: { createdAt: Date }[]): number =>
  Math.max(Date.now(), ...existing.map(({ createdAt }) => createdAt.getTime() + 1));

const buildNewLinks = (serviceCategoryId: string, grades: NewGrade[], existing: { createdAt: Date }[]) => {
  const firstTime = getFirstTime(existing);

  return grades.map(({ serviceGradeId, enabled = true }, index) => ({
    serviceCategoryId,
    serviceGradeId,
    enabled,
    createdAt: new Date(firstTime + index),
  }));
};

const saveCategories = async (
  transactionClient: Prisma.TransactionClient,
  { add, update }: ServiceCategoryChanges,
  currentById: Map<string, CurrentCategory>,
) => {
  const renamedIds = update
    .filter(({ id, name }) => name !== undefined && name !== currentById.get(id)?.name)
    .map(({ id }) => id);

  // Frees the old names first. Otherwise two categories that swap names would break the unique index halfway.
  // No real name starts with a line break, so these can't be taken.
  await transactionClient.$executeRaw`
    UPDATE "ServiceCategory" SET "name" = chr(10) || "id" WHERE "id" = ANY(${renamedIds})
  `;

  for (const { id, name, enabled } of update) {
    if (name !== undefined || enabled !== undefined) {
      await transactionClient.serviceCategory.update({ where: { id }, data: { name, enabled } });
    }
  }

  const newest = await transactionClient.serviceCategory.findMany({
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: 1,
    select: { createdAt: true },
  });
  const lastTime = getFirstTime(newest) + add.length - 1;
  const added = add.map(({ name, enabled = true, grades }, index) => ({
    category: { id: randomUUID(), name, enabled, createdAt: new Date(lastTime - index) },
    grades,
  }));

  await transactionClient.serviceCategory.createMany({ data: added.map(({ category }) => category) });

  return added.map(({ category, grades }) => ({ id: category.id, grades }));
};

const saveLinks = async (
  transactionClient: Prisma.TransactionClient,
  { update }: ServiceCategoryChanges,
  currentById: Map<string, CurrentCategory>,
  addedCategories: { id: string; grades: NewGrade[] }[],
): Promise<void> => {
  const changedLinks = update.flatMap(({ id: serviceCategoryId, updateGrades }) =>
    updateGrades.map(({ id, serviceGradeId, enabled }) => {
      const category = currentById.get(serviceCategoryId);
      const link = category?.grades.find((candidate) => candidate.id === id);

      if (category === undefined || link === undefined) {
        throw serviceGradeNotFound();
      }

      const isMoved = serviceGradeId !== undefined && serviceGradeId !== link.serviceGradeId;

      if (isMoved && link.servicePackage !== null) {
        throw new HttpError(
          409,
          `A service package uses ${link.serviceGrade.name} in ${category.name}. Disable that grade and add another.`,
        );
      }

      return {
        isMoved,
        data: {
          id,
          serviceCategoryId,
          serviceGradeId: serviceGradeId ?? link.serviceGradeId,
          enabled: enabled ?? link.enabled,
          createdAt: link.createdAt,
        },
      };
    }),
  );

  for (const enabled of [true, false]) {
    const ids = changedLinks
      .filter(({ isMoved, data }) => !isMoved && data.enabled === enabled)
      .map(({ data }) => data.id);

    await transactionClient.serviceCategoryGrade.updateMany({ where: { id: { in: ids } }, data: { enabled } });
  }

  // A link that gets another grade is deleted and inserted again. Updated one by one, two links that swap grades would
  // break the unique index halfway.
  const movedLinks = changedLinks.filter(({ isMoved }) => isMoved).map(({ data }) => data);

  await transactionClient.serviceCategoryGrade.deleteMany({ where: { id: { in: movedLinks.map(({ id }) => id) } } });
  await transactionClient.serviceCategoryGrade.createMany({
    data: [
      ...movedLinks,
      ...addedCategories.flatMap(({ id, grades }) => buildNewLinks(id, grades, [])),
      ...update.flatMap(({ id, addGrades }) => buildNewLinks(id, addGrades, currentById.get(id)?.grades ?? [])),
    ],
  });
};

// Under the lock that role changes take, as updateServiceCategory is.
export const saveServiceCategoryChanges = async (
  changes: ServiceCategoryChanges,
): Promise<ServiceCategoryResponse[]> => {
  try {
    return await prisma.$transaction(async (transactionClient) => {
      await lockUserAdministration(transactionClient);

      const currentById = await lockCategories(
        transactionClient,
        changes.update.map(({ id }) => id),
      );
      await assertGradesExist(transactionClient, changes);

      const addedCategories = await saveCategories(transactionClient, changes, currentById);
      await saveLinks(transactionClient, changes, currentById, addedCategories);

      return transactionClient.serviceCategory.findMany({
        orderBy: buildCreatedAtDescCursorOrderBy(),
        select: serviceCategorySelect,
      });
    });
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, conflictMessages);

    throw conflictMessage === null ? error : new HttpError(409, conflictMessage);
  }
};
