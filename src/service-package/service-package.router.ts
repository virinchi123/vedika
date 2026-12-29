import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import {
  createServicePackage,
  listServicePackages,
  setServicePackageEnabled,
  updateServicePackage,
} from "./service-package.service.js";
import {
  parseCreateServicePackageInput,
  parseServicePackageEnabled,
  parseServicePackageId,
  parseUpdateServicePackageInput,
} from "./service-package.validation.js";

// Without a delete: packages are disabled instead.
export const servicePackageRouter = createCrudRouter({
  create: {
    responseKey: "servicePackage",
    parseInput: parseCreateServicePackageInput,
    handler: createServicePackage,
  },
  update: {
    responseKey: "servicePackage",
    parseId: parseServicePackageId,
    parseInput: parseUpdateServicePackageInput,
    handler: updateServicePackage,
  },
});

servicePackageRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      servicePackages: await listServicePackages(),
    });
  }),
);

servicePackageRouter.patch(
  "/:id",
  asyncHandler(async (request, response) => {
    const servicePackage = await setServicePackageEnabled(
      parseServicePackageId(request.params.id),
      parseServicePackageEnabled(request.body),
    );

    response.status(200).json({
      servicePackage,
    });
  }),
);
