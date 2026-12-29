import { HttpError } from "../auth/http-error.js";
import { ensureBoolean, ensureObject, parseId } from "../lib/crud-validation.js";
import type { ServiceCategoryChanges } from "./service-category-changes.service.js";
import { parseServiceCategoryId, parseServiceCategoryName } from "./service-category.validation.js";

type CategoryUpdate = ServiceCategoryChanges["update"][number];

const maxChanges = 100;

// A list that is left out has no changes.
const parseList = <TItem>(
  value: unknown,
  fieldName: string,
  parseItem: (item: unknown, itemName: string) => TItem,
): TItem[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  if (value.length > maxChanges) {
    throw new HttpError(400, `At most ${maxChanges} changes can be saved at once.`);
  }

  return value.map((item, index) => parseItem(item, `${fieldName}[${index}]`));
};

const assertNoRepeats = (changes: { id: string }[], label: string): void => {
  if (new Set(changes.map(({ id }) => id)).size < changes.length) {
    throw new HttpError(400, `Each ${label} can be changed only once.`);
  }
};

const parseEnabled = (enabled: unknown): { enabled?: boolean } =>
  enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") };

const parseNewGrade = (value: unknown, itemName: string): CategoryUpdate["addGrades"][number] => {
  const { serviceGradeId, enabled } = ensureObject(value, itemName);

  return { serviceGradeId: parseId(serviceGradeId, "serviceGradeId"), ...parseEnabled(enabled) };
};

const parseGradeUpdate = (value: unknown, itemName: string): CategoryUpdate["updateGrades"][number] => {
  const { id, serviceGradeId, enabled } = ensureObject(value, itemName);

  if (serviceGradeId === undefined && enabled === undefined) {
    throw new HttpError(400, "At least one of serviceGradeId or enabled must be provided.");
  }

  return {
    id: parseId(id, "serviceCategoryGradeId"),
    ...(serviceGradeId === undefined ? {} : { serviceGradeId: parseId(serviceGradeId, "serviceGradeId") }),
    ...parseEnabled(enabled),
  };
};

const parseAdd = (value: unknown, itemName: string): ServiceCategoryChanges["add"][number] => {
  const { name, enabled, grades } = ensureObject(value, itemName);

  return {
    name: parseServiceCategoryName(name),
    ...parseEnabled(enabled),
    grades: parseList(grades, `${itemName}.grades`, parseNewGrade),
  };
};

const parseUpdate = (value: unknown, itemName: string): CategoryUpdate => {
  const { id, name, enabled, ...lists } = ensureObject(value, itemName);
  const addGrades = parseList(lists.addGrades, `${itemName}.addGrades`, parseNewGrade);
  const updateGrades = parseList(lists.updateGrades, `${itemName}.updateGrades`, parseGradeUpdate);

  if (name === undefined && enabled === undefined && addGrades.length + updateGrades.length === 0) {
    throw new HttpError(400, "At least one of name, enabled, addGrades or updateGrades must be provided.");
  }

  assertNoRepeats(updateGrades, "service grade");

  return {
    id: parseServiceCategoryId(id),
    ...(name === undefined ? {} : { name: parseServiceCategoryName(name) }),
    ...parseEnabled(enabled),
    addGrades,
    updateGrades,
  };
};

export const parseServiceCategoryChanges = (value: unknown): ServiceCategoryChanges => {
  const body = ensureObject(value, "body");
  const add = parseList(body.add, "add", parseAdd);
  const update = parseList(body.update, "update", parseUpdate);

  if (add.length + update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertNoRepeats(update, "service category");

  return { add, update };
};
