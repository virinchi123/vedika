import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { saveServiceCategoryChanges } from "./service-category-changes.service.js";
import { parseServiceCategoryChanges } from "./service-category-changes.validation.js";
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
  permissions: { read: "business.read", write: "users.manage" },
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

serviceCategoryRouter.patch(
  "/",
  asyncHandler(async (request, response) => {
    const serviceCategories = await saveServiceCategoryChanges(parseServiceCategoryChanges(request.body));

    response.status(200).json({
      serviceCategories,
    });
  }),
);
