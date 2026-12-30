import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";

export type PackageCombination = {
  serviceCategoryId: string;
  serviceGradeId: string;
};

const nameTakenMessage = "A service package with this name already exists in this service category.";
const combinationTakenMessage = "This service category and grade already have a service package.";

// The unique index on the name uses lower(name). Prisma's adapter cuts that at its first closing bracket.
export const packageConflictMessages = {
  "lower(name,serviceCategoryId": nameTakenMessage,
  "serviceCategoryId,serviceGradeId": combinationTakenMessage,
} as const;

// Locks the category and then its link to the grade, in the order in which saving categories locks them. Neither can
// be changed or disabled until the transaction ends. A new package has no current combination.
export const assertCombinationAllowed = async (
  transactionClient: Prisma.TransactionClient,
  { serviceCategoryId, serviceGradeId }: PackageCombination,
  current: PackageCombination | null,
): Promise<void> => {
  const [category] = await transactionClient.$queryRaw<Array<{ enabled: boolean }>>`
    SELECT "enabled" FROM "ServiceCategory" WHERE "id" = ${serviceCategoryId} FOR SHARE
  `;

  if (category === undefined) {
    throw new HttpError(404, "Service category not found.");
  }

  const [link] = await transactionClient.$queryRaw<Array<{ enabled: boolean }>>`
    SELECT "enabled" FROM "ServiceCategoryGrade"
    WHERE "serviceCategoryId" = ${serviceCategoryId} AND "serviceGradeId" = ${serviceGradeId}
    FOR SHARE
  `;

  if (link === undefined) {
    throw (await transactionClient.serviceGrade.count({ where: { id: serviceGradeId } })) === 0
      ? new HttpError(404, "Service grade not found.")
      : new HttpError(400, "This service grade isn't in this service category.");
  }

  const statusCode = current === null ? 400 : 409;
  const isNewCategory = serviceCategoryId !== current?.serviceCategoryId;

  if (!category.enabled && isNewCategory) {
    throw new HttpError(statusCode, "This service category is disabled. Choose another.");
  }

  // The switch belongs to the link, so the same grade in another category counts as a new one.
  if (!link.enabled && (isNewCategory || serviceGradeId !== current?.serviceGradeId)) {
    throw new HttpError(statusCode, "This service grade is disabled. Choose another.");
  }
};

// An event keeps the category and grade of its package. Events lock a package before they choose it, so none can start
// using this one after the caller has locked it.
export const assertCanMove = async (
  transactionClient: Prisma.TransactionClient,
  servicePackageId: string,
  { serviceCategoryId, serviceGradeId }: PackageCombination,
  current: PackageCombination,
): Promise<void> => {
  if (serviceCategoryId === current.serviceCategoryId && serviceGradeId === current.serviceGradeId) {
    return;
  }

  if ((await transactionClient.eventServiceCategory.count({ where: { servicePackageId } })) > 0) {
    throw new HttpError(409, "This package is used by an event. Add a new package instead.");
  }
};

// The unique indexes refuse these too, but which of them answers first isn't fixed.
export const assertNotTaken = async (
  transactionClient: Prisma.TransactionClient,
  { name, serviceCategoryId, serviceGradeId }: PackageCombination & { name: string },
  ownId: string | null,
): Promise<void> => {
  const taken = await transactionClient.$queryRaw<Array<{ hasName: boolean }>>`
    SELECT lower("name") = lower(${name}) AS "hasName" FROM "ServicePackage"
    WHERE "serviceCategoryId" = ${serviceCategoryId}
      AND "id" IS DISTINCT FROM ${ownId}
      AND (lower("name") = lower(${name}) OR "serviceGradeId" = ${serviceGradeId})
  `;

  if (taken.length > 0) {
    throw new HttpError(409, taken.some(({ hasName }) => hasName) ? nameTakenMessage : combinationTakenMessage);
  }
};
