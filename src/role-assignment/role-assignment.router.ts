import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import {
  assignStaffRole,
  assignVendors,
  changeVendorCategory,
  listRoleAssignments,
  removeStaffRole,
  removeVendorAssignment,
} from "./role-assignment.service.js";
import {
  parseAssignStaffRoleInput,
  parseAssignVendorsInput,
  parseChangeVendorCategoryInput,
  parseStaffRoleAssignment,
  parseVendorAssignmentId,
} from "./role-assignment.validation.js";

// The routes are added here because they need the caller, and staff roles and vendors have their own paths.
export const roleAssignmentRouter = createCrudRouter({
  permissions: { read: "users.manage", write: "users.manage" },
});

roleAssignmentRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json(await listRoleAssignments());
  }),
);

roleAssignmentRouter.post(
  "/staff",
  asyncHandler(async (request, response) => {
    response.status(200).json(await assignStaffRole(request.user!, parseAssignStaffRoleInput(request.body)));
  }),
);

roleAssignmentRouter.delete(
  "/staff/:role/:userId",
  asyncHandler(async (request, response) => {
    await removeStaffRole(request.user!, parseStaffRoleAssignment(request.params));

    response.status(204).send();
  }),
);

roleAssignmentRouter.post(
  "/vendors",
  asyncHandler(async (request, response) => {
    response.status(200).json(await assignVendors(request.user!, parseAssignVendorsInput(request.body)));
  }),
);

roleAssignmentRouter.patch(
  "/vendors/:id",
  asyncHandler(async (request, response) => {
    const id = parseVendorAssignmentId(request.params.id);

    response
      .status(200)
      .json(await changeVendorCategory(request.user!, id, parseChangeVendorCategoryInput(request.body)));
  }),
);

roleAssignmentRouter.delete(
  "/vendors/:id",
  asyncHandler(async (request, response) => {
    await removeVendorAssignment(request.user!, parseVendorAssignmentId(request.params.id));

    response.status(204).send();
  }),
);
