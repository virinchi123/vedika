import { HttpError } from "../auth/http-error.js";
import type { ServiceGradeGetPayload, ServiceGradeSelect } from "../generated/prisma/models/ServiceGrade.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";

const serviceGradeSelect = {
  id: true,
  name: true,
  createdAt: true,
  updatedAt: true,
} satisfies ServiceGradeSelect;

export type ServiceGradePayload = { name: string };

export type ServiceGradeResponse = ServiceGradeGetPayload<{
  select: typeof serviceGradeSelect;
}>;

// The unique index is on lower(name). Prisma's adapter cuts that at its first closing bracket.
const serviceGradeConflictMessages = {
  "lower(name": "A service grade with this name already exists.",
} as const;

// "accent" ignores capitals but not accents.
const { compare: compareNames } = new Intl.Collator("en", { sensitivity: "accent" });

// Sorted here, because the order of capitals in PostgreSQL depends on how the database was set up.
export const listServiceGrades = async (): Promise<ServiceGradeResponse[]> => {
  const serviceGrades = await prisma.serviceGrade.findMany({ select: serviceGradeSelect });

  return serviceGrades.sort((first, second) => compareNames(first.name, second.name));
};

export const createServiceGrade = async (data: ServiceGradePayload): Promise<ServiceGradeResponse> => {
  try {
    return await prisma.serviceGrade.create({ data, select: serviceGradeSelect });
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, serviceGradeConflictMessages);

    throw conflictMessage === null ? error : new HttpError(409, conflictMessage);
  }
};
