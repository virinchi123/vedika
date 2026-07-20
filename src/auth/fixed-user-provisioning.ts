import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { normalizeEmailAddress, parseEmailAddress, parsePassword } from "./auth.validation.js";
import { hashPassword } from "./password.js";

export const FIXED_USER_PROVISION_CONFIRMATION =
  "provision-exactly-two-vedika-users";

export type FixedUserProvisioningInput = {
  accounts: readonly [
    { label: "ADMIN"; emailAddress: string; password: string },
    { label: "MANAGER"; emailAddress: string; password: string },
  ];
};

type ProvisioningEnvironment = Record<string, string | undefined>;

const requireEnvironmentValue = (
  environment: ProvisioningEnvironment,
  name: string,
): string => {
  const value = environment[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set.`);
  }
  return value;
};

export const parseFixedUserProvisioningEnvironment = (
  environment: ProvisioningEnvironment,
): FixedUserProvisioningInput => {
  if (environment.NODE_ENV !== "production") {
    throw new Error("Fixed-user provisioning may run only with NODE_ENV=production.");
  }
  if (
    environment.FIXED_USER_PROVISION_CONFIRMATION !==
    FIXED_USER_PROVISION_CONFIRMATION
  ) {
    throw new Error(
      `FIXED_USER_PROVISION_CONFIRMATION must equal ${FIXED_USER_PROVISION_CONFIRMATION}.`,
    );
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

  return {
    accounts: [
      {
        label: "ADMIN",
        emailAddress: adminEmail,
        password: parsePassword(
          requireEnvironmentValue(environment, "VEDIKA_ADMIN_PASSWORD"),
        ),
      },
      {
        label: "MANAGER",
        emailAddress: managerEmail,
        password: parsePassword(
          requireEnvironmentValue(environment, "VEDIKA_MANAGER_PASSWORD"),
        ),
      },
    ],
  };
};

export type FixedUserProvisioningResult = {
  createdLabels: Array<"ADMIN" | "MANAGER">;
  existingLabels: Array<"ADMIN" | "MANAGER">;
};

export const auditStoredUserEmails = (
  emailAddresses: readonly string[],
  operation = "provision fixed users",
): string[] => {
  const normalizedEmails = emailAddresses.map(normalizeEmailAddress);
  if (new Set(normalizedEmails).size !== normalizedEmails.length) {
    throw new Error(
      `Refusing to ${operation} because the database contains duplicate normalized email addresses.`,
    );
  }
  if (
    emailAddresses.some(
      (emailAddress, index) => emailAddress !== normalizedEmails[index],
    )
  ) {
    throw new Error(
      `Refusing to ${operation} because the database contains noncanonical email addresses.`,
    );
  }

  return normalizedEmails;
};

/**
 * Serializes the explicit fixed-user administration commands and excludes
 * unsupported direct User writes while they audit the two-account invariant.
 * The historical advisory-lock key is retained so this also coordinates with
 * an older deployment running the existing provisioning command.
 */
export const lockFixedUserAdministration = async (
  tx: Prisma.TransactionClient,
): Promise<void> => {
  await tx.$queryRaw<Array<{ lock: string }>>`
    SELECT pg_advisory_xact_lock(
      hashtext('vedika-fixed-user-provisioning'),
      2
    )::text AS "lock"
  `;
  await tx.$executeRaw`LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE`;
};

export const provisionFixedUsers = async (
  client: PrismaClient,
  input: FixedUserProvisioningInput,
): Promise<FixedUserProvisioningResult> => {
  const preparedAccounts = await Promise.all(
    input.accounts.map(async (account) => ({
      ...account,
      emailAddress: normalizeEmailAddress(account.emailAddress),
      passwordHash: await hashPassword(account.password),
    })),
  );

  return client.$transaction(async (tx) => {
    await lockFixedUserAdministration(tx);
    // Registration is disabled in production, and this table lock also makes
    // the provisioning audit atomic with respect to any direct/concurrent User
    // write that may still be running during a deployment.
    const allowedEmails = preparedAccounts.map((account) => account.emailAddress);
    const existingUsers = await tx.user.findMany({
      select: { emailAddress: true },
      orderBy: { emailAddress: "asc" },
    });
    const existingEmails = auditStoredUserEmails(
      existingUsers.map((user) => user.emailAddress),
    );
    const unexpectedEmails = existingEmails
      .filter((emailAddress) => !allowedEmails.includes(emailAddress));
    if (unexpectedEmails.length > 0) {
      throw new Error(
        "Refusing to provision fixed users because the database contains accounts outside the configured admin and manager emails.",
      );
    }

    const existingEmailSet = new Set(existingEmails);
    const result: FixedUserProvisioningResult = {
      createdLabels: [],
      existingLabels: [],
    };
    for (const account of preparedAccounts) {
      if (existingEmailSet.has(account.emailAddress)) {
        // Create-only by design: rerunning a deployment must not rotate a
        // password or revoke sessions unexpectedly.
        result.existingLabels.push(account.label);
        continue;
      }
      await tx.user.create({
        data: {
          emailAddress: account.emailAddress,
          passwordHash: account.passwordHash,
        },
      });
      result.createdLabels.push(account.label);
    }
    return result;
  });
};
