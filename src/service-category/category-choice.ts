import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";

type LockedCategory = { id: string; name: string; enabled: boolean };

// Nobody can change or disable these until the transaction ends.
export const lockCategoryChoices = async (
  tx: Prisma.TransactionClient,
  ids: string[],
): Promise<Map<string, LockedCategory>> => {
  const categories = await tx.$queryRaw<LockedCategory[]>`
    SELECT "id", "name", "enabled" FROM "ServiceCategory" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR SHARE
  `;

  return new Map(categories.map((category) => [category.id, category]));
};

// What is disabled can stay where it is saved, but can't be newly chosen.
export const getCategoryChoice = (
  categoryById: Map<string, LockedCategory>,
  id: string,
  isSaved: boolean,
): LockedCategory => {
  const category = categoryById.get(id);

  if (category === undefined) {
    throw new HttpError(404, "Service category not found.");
  }

  if (!category.enabled && !isSaved) {
    throw new HttpError(409, `The service category ${category.name} is disabled. Choose another.`);
  }

  return category;
};
