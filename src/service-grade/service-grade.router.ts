import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createServiceGrade, listServiceGrades } from "./service-grade.service.js";
import { parseCreateServiceGradeInput } from "./service-grade.validation.js";

// Without a delete: a grade is disabled in each service category instead.
export const serviceGradeRouter = createCrudRouter({
  permissions: { read: "business.read", write: "users.manage" },
  create: {
    responseKey: "serviceGrade",
    parseInput: parseCreateServiceGradeInput,
    handler: createServiceGrade,
  },
});

serviceGradeRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      serviceGrades: await listServiceGrades(),
    });
  }),
);
