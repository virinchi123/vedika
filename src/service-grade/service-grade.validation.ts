import { ensureObject } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import type { ServiceGradePayload } from "./service-grade.service.js";

export const parseCreateServiceGradeInput = (value: unknown): ServiceGradePayload => ({
  name: parseDisplayName(ensureObject(value, "body").name, "Service grade name"),
});
