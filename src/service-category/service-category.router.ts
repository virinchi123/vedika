import { createCrudRouter } from "../lib/crud-router.js";
import {
  createServiceCategory,
  listServiceCategories,
  updateServiceCategory,
} from "./service-category.service.js";
import {
  parseCreateServiceCategoryInput,
  parseListServiceCategoriesInput,
  parseServiceCategoryId,
  parseUpdateServiceCategoryInput,
} from "./service-category.validation.js";

// Without a delete: categories are disabled instead, so vendors keep theirs.
export const serviceCategoryRouter = createCrudRouter({
  permissions: { read: "users.manage", write: "users.manage" },
  list: {
    responseKey: "serviceCategories",
    parseInput: parseListServiceCategoriesInput,
    handler: listServiceCategories,
  },
  create: {
    responseKey: "serviceCategory",
    parseInput: parseCreateServiceCategoryInput,
    handler: createServiceCategory,
  },
  update: {
    responseKey: "serviceCategory",
    parseId: parseServiceCategoryId,
    parseInput: parseUpdateServiceCategoryInput,
    handler: updateServiceCategory,
  },
});
