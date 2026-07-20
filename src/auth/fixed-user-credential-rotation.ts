import type { PrismaClient } from "../generated/prisma/client.js";
import {
  normalizeEmailAddress,
  parseEmailAddress,
  parsePassword,
} from "./auth.validation.js";
import {
  auditStoredUserEmails,
  lockFixedUserAdministration,
} from "./fixed-user-provisioning.js";
import { hashPassword } from "./password.js";

type RotationEnvironment = Record<string, string | undefined>;

export type FixedUserCredentialRotationInput = {
  configuredEmailAddresses: readonly [string, string];
  targetEmailAddress: string;
  newPassword: string;
};

const requireEnvironmentValue = (
  environment: RotationEnvironment,
  name: string,
): string => {
  const value = environment[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set.`);
  }
  return value;
};

export const buildFixedUserCredentialRotationConfirmation = (
  targetEmailAddress: string,
): string => {
  return `rotate-one-fixed-vedika-user:${normalizeEmailAddress(targetEmailAddress)}:and-revoke-all-sessions`;
};

export const parseFixedUserCredentialRotationEnvironment = (
  environment: RotationEnvironment,
): FixedUserCredentialRotationInput => {
  if (environment.NODE_ENV !== "production") {
    throw new Error("Fixed-user credential rotation may run only with NODE_ENV=production.");
  }

  const adminEmail = parseEmailAddress(
    requireEnvironmentValue(environment, "VEDIKA_ADMIN_EMAIL"),
  );
  const managerEmail = parseEmailAddress(
    requireEnvironmentValue(environment, "VEDIKA_MANAGER_EMAIL"),
  );
  if (adminEmail === managerEmail) {
    throw new Error("VEDIKA_ADMIN_EMAIL and VEDIKA_MANAGER_EMAIL must be different.");
  }

  const targetEmailAddress = parseEmailAddress(
    requireEnvironmentValue(environment, "VEDIKA_FIXED_USER_ROTATION_EMAIL"),
  );
  if (targetEmailAddress !== adminEmail && targetEmailAddress !== managerEmail) {
    throw new Error(
      "VEDIKA_FIXED_USER_ROTATION_EMAIL must match the configured admin or manager email.",
    );
  }

  const expectedConfirmation = buildFixedUserCredentialRotationConfirmation(
    targetEmailAddress,
  );
  if (
    environment.FIXED_USER_CREDENTIAL_ROTATION_CONFIRMATION !==
    expectedConfirmation
  ) {
    throw new Error(
      `FIXED_USER_CREDENTIAL_ROTATION_CONFIRMATION must equal ${expectedConfirmation}.`,
    );
  }

  return {
    configuredEmailAddresses: [adminEmail, managerEmail],
    targetEmailAddress,
    newPassword: parsePassword(
      requireEnvironmentValue(environment, "VEDIKA_FIXED_USER_NEW_PASSWORD"),
    ),
  };
};

export type FixedUserCredentialRotationResult = {
  emailAddress: string;
  revokedSessionCount: number;
};

export const rotateFixedUserCredential = async (
  client: PrismaClient,
  input: FixedUserCredentialRotationInput,
): Promise<FixedUserCredentialRotationResult> => {
  const configuredEmails = input.configuredEmailAddresses.map(normalizeEmailAddress);
  if (new Set(configuredEmails).size !== 2) {
    throw new Error("Configured fixed-user email addresses must be different.");
  }
  const targetEmailAddress = normalizeEmailAddress(input.targetEmailAddress);
  if (!configuredEmails.includes(targetEmailAddress)) {
    throw new Error("Credential rotation target must be a configured fixed user.");
  }

  const passwordHash = await hashPassword(parsePassword(input.newPassword));

  return client.$transaction(async (tx) => {
    await lockFixedUserAdministration(tx);

    const users = await tx.user.findMany({
      select: { id: true, emailAddress: true },
      orderBy: { emailAddress: "asc" },
    });
    const storedEmails = auditStoredUserEmails(
      users.map((user) => user.emailAddress),
      "rotate fixed-user credentials",
    );
    const expectedEmails = [...configuredEmails].sort();
    if (
      storedEmails.length !== expectedEmails.length ||
      storedEmails.some((emailAddress, index) => emailAddress !== expectedEmails[index])
    ) {
      throw new Error(
        "Refusing credential rotation because the database does not contain exactly the configured admin and manager accounts.",
      );
    }

    const targetUser = users.find(
      (user) => user.emailAddress === targetEmailAddress,
    );
    if (!targetUser) {
      throw new Error("Refusing credential rotation because the configured target account is missing.");
    }

    await tx.user.update({
      where: { id: targetUser.id },
      data: { passwordHash },
    });
    const revoked = await tx.session.updateMany({
      where: {
        userId: targetUser.id,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    await tx.refreshTokenReplay.deleteMany({
      where: {
        session: { userId: targetUser.id },
      },
    });

    return {
      emailAddress: targetEmailAddress,
      revokedSessionCount: revoked.count,
    };
  });
};
