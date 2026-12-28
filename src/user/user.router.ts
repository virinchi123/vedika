import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createUser, deleteUser, listUsers } from "./user.service.js";
import { parseCreateUserInput, parseListUsersInput, parseUserId } from "./user.validation.js";

// The routes are added here because they need the caller, or return a total.
export const userRouter = createCrudRouter({
  permissions: { read: "users.manage", write: "users.manage" },
});

userRouter.get(
  "/",
  asyncHandler(async (request, response) => {
    response.status(200).json(await listUsers(parseListUsersInput(request.query)));
  }),
);

userRouter.post(
  "/",
  asyncHandler(async (request, response) => {
    const user = await createUser(request.user!, parseCreateUserInput(request.body));

    response.status(201).json({ user });
  }),
);

userRouter.delete(
  "/:id",
  asyncHandler(async (request, response) => {
    await deleteUser(request.user!, parseUserId(request.params.id));

    response.status(204).send();
  }),
);
