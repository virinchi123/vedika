import {
  assertNoControlCharacters,
  parseEmailAddress,
  parseIndianMobileNumber,
  parseNewPassword,
} from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { hashPassword } from "../auth/password.js";
import type { Prisma } from "../generated/prisma/client.js";
import { ensureRequiredString } from "../lib/crud-validation.js";
import { prisma } from "../lib/prisma.js";
import { lockUserAdministration } from "./user-admin-lock.js";
import { recordUserAudit } from "./user-audit.js";
import { createUserRecord } from "./user.service.js";

const actor = { id: null, name: "bootstrap command" };

const targetSelect = {
  id: true,
  name: true,
  phoneNumber: true,
  roles: { select: { role: true } },
} satisfies Prisma.UserSelect;

// Creates the first Admin, or makes the account with existingEmail the first Admin.
// For someone who is already an Admin it only resets the password.
export const bootstrapAdmin = async (input: {
  name: string;
  phoneNumber: string;
  password: string;
  existingEmail?: string;
}): Promise<{ userId: string }> => {
  const name = ensureRequiredString(input.name, "name");
  assertNoControlCharacters(name, "name");
  const phoneNumber = parseIndianMobileNumber(input.phoneNumber);
  const emailAddress =
    input.existingEmail === undefined ? null : parseEmailAddress(input.existingEmail, "existingEmail");
  const passwordHash = await hashPassword(parseNewPassword(input.password));

  return prisma.$transaction(async (transactionClient) => {
    await lockUserAdministration(transactionClient);

    const phoneOwner = await transactionClient.user.findUnique({ where: { phoneNumber }, select: targetSelect });
    const emailOwner =
      emailAddress === null
        ? null
        : await transactionClient.user.findUnique({ where: { emailAddress }, select: targetSelect });

    if (emailAddress !== null && emailOwner === null) {
      throw new HttpError(404, "No user has that email address.");
    }

    if (emailOwner !== null && phoneOwner !== null && emailOwner.id !== phoneOwner.id) {
      throw new HttpError(409, "That mobile number belongs to another user.");
    }

    const existingUser = emailOwner ?? phoneOwner;

    if (existingUser?.roles.some(({ role }) => role === "ADMIN")) {
      await transactionClient.user.update({ where: { id: existingUser.id }, data: { passwordHash } });
      await transactionClient.session.deleteMany({ where: { userId: existingUser.id } });
      await recordUserAudit(transactionClient, { action: "PASSWORD_CHANGED", actor, target: existingUser });

      return { userId: existingUser.id };
    }

    if ((await transactionClient.userRole.count({ where: { role: "ADMIN" } })) > 0) {
      throw new HttpError(409, "An Admin already exists.");
    }

    // Only existingEmail upgrades an account, so a mistyped number can't make someone else an Admin.
    if (emailOwner === null && phoneOwner !== null) {
      throw new HttpError(409, "That mobile number belongs to another user.");
    }

    if (emailOwner === null) {
      const { id } = await createUserRecord(transactionClient, { name, phoneNumber, passwordHash });
      const target = { id, name, phoneNumber };
      await transactionClient.userRole.create({ data: { userId: id, role: "ADMIN" } });
      await recordUserAudit(transactionClient, { action: "USER_CREATED", actor, target });
      await recordUserAudit(transactionClient, { action: "ROLE_ADDED", actor, target, detail: "ADMIN" });

      return { userId: id };
    }

    const target = { id: emailOwner.id, name, phoneNumber };
    await transactionClient.user.update({
      where: { id: target.id },
      data: { name, phoneNumber, passwordHash, roles: { create: { role: "ADMIN" } } },
    });
    await transactionClient.session.deleteMany({ where: { userId: target.id } });
    await recordUserAudit(transactionClient, { action: "ROLE_ADDED", actor, target, detail: "ADMIN" });
    await recordUserAudit(transactionClient, { action: "PASSWORD_CHANGED", actor, target });

    return { userId: target.id };
  });
};
