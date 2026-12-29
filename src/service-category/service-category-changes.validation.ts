import { HttpError } from "../auth/http-error.js";
import { ensureBoolean, ensureObject, parseId, parseList } from "../lib/crud-validation.js";
import type { ServiceCategoryChanges } from "./service-category-changes.service.js";
import { parseServiceCategoryId, parseServiceCategoryName } from "./service-category.validation.js";

type CategoryUpdate = ServiceCategoryChanges["update"][number];

const maxChanges = 100;

const parseChanges: typeof parseList = (value, fieldName, parseItem) => {
  if (Array.isArray(value) && value.length > maxChanges) {
    throw new HttpError(400, `At most ${maxChanges} changes can be saved at once.`);
  }

  return parseList(value, fieldName, parseItem);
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
    grades: parseChanges(grades, `${itemName}.grades`, parseNewGrade),
  };
};

const parseUpdate = (value: unknown, itemName: string): CategoryUpdate => {
  const { id, name, enabled, ...lists } = ensureObject(value, itemName);
  const addGrades = parseChanges(lists.addGrades, `${itemName}.addGrades`, parseNewGrade);
  const updateGrades = parseChanges(lists.updateGrades, `${itemName}.updateGrades`, parseGradeUpdate);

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
  const add = parseChanges(body.add, "add", parseAdd);
  const update = parseChanges(body.update, "update", parseUpdate);

  if (add.length + update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertNoRepeats(update, "service category");

  return { add, update };
};
