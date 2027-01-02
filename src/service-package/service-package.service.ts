import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { ServicePackageGetPayload, ServicePackageSelect } from "../generated/prisma/models/ServicePackage.js";
import { buildCreatedAtDescCursorOrderBy } from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { deleteStoredFile } from "../stored-file/stored-file.service.js";
import { packageFileConflictMessages, savePackageFiles, type PackageFileChanges } from "./package-files.js";
import {
  assertCanMove,
  assertCombinationAllowed,
  assertNotTaken,
  packageConflictMessages,
  type PackageCombination,
} from "./package-rules.js";

const servicePackageSelect = {
  id: true,
  name: true,
  enabled: true,
  vendorPrice: true,
  customerPrice: true,
  comments: true,
  createdAt: true,
  updatedAt: true,
  serviceCategoryGrade: {
    select: {
      enabled: true,
      serviceCategory: { select: { id: true, name: true, enabled: true } },
      serviceGrade: { select: { id: true, name: true } },
    },
  },
  files: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, gcsPath: true, extension: true, originalName: true, sizeInBytes: true },
  },
} satisfies ServicePackageSelect;

type ServicePackageRecord = ServicePackageGetPayload<{
  select: typeof servicePackageSelect;
}>;

type PackageFileResponse = {
  id: string;
  gcsPath: string;
  extension: string;
  originalName: string;
  sizeInBytes: number;
};

type SwitchableItem = { id: string; name: string; enabled: boolean };

export type ServicePackageResponse = Omit<
  ServicePackageRecord,
  "vendorPrice" | "customerPrice" | "serviceCategoryGrade" | "files"
> & {
  vendorPrice: string;
  customerPrice: string;
  serviceCategory: SwitchableItem;
  serviceGrade: SwitchableItem; // Its switch in this category.
  files: PackageFileResponse[];
};

export type ServicePackagePayload = PackageCombination & {
  name: string;
  vendorPrice: string;
  customerPrice: string;
  comments: string | null;
};

// A field that is left out keeps its value.
export type ServicePackageUpdate = Partial<ServicePackagePayload>;

const servicePackageNotFound = (): HttpError => new HttpError(404, "Service package not found.");

const serializeServicePackage = ({
  vendorPrice,
  customerPrice,
  serviceCategoryGrade: { enabled, serviceCategory, serviceGrade },
  files,
  ...servicePackage
}: ServicePackageRecord): ServicePackageResponse => ({
  ...servicePackage,
  vendorPrice: vendorPrice.toFixed(2),
  customerPrice: customerPrice.toFixed(2),
  serviceCategory,
  serviceGrade: { ...serviceGrade, enabled },
  // Every file of a package was added with a name and a size.
  files: files as PackageFileResponse[],
});

const readServicePackage = async (
  transactionClient: Prisma.TransactionClient,
  id: string,
): Promise<ServicePackageResponse> =>
  serializeServicePackage(
    await transactionClient.servicePackage.findUniqueOrThrow({ where: { id }, select: servicePackageSelect }),
  );

// Any fixed number works, as long as nothing else in this database locks the same one.
const servicePackageChangesLockKey = 1_920_004;

// Makes saves run one at a time. Two that swap names or grades could otherwise end in a deadlock on the unique indexes.
// The work returns the id of the saved package.
const savePackage = async (
  work: (transactionClient: Prisma.TransactionClient) => Promise<string>,
): Promise<ServicePackageResponse> => {
  try {
    return await prisma.$transaction(async (transactionClient) => {
      // $queryRaw can't read this function's void result.
      await transactionClient.$executeRaw`SELECT pg_advisory_xact_lock(${servicePackageChangesLockKey}::bigint)`;

      return readServicePackage(transactionClient, await work(transactionClient));
    });
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, {
      ...packageConflictMessages,
      ...packageFileConflictMessages,
    });

    throw conflictMessage === null ? error : new HttpError(409, conflictMessage);
  }
};

// The list is read in several queries. They have to see the same data, or a package could seem to have a grade that its
// category doesn't have.
export const listServicePackages = async (): Promise<ServicePackageResponse[]> => {
  const servicePackages = await prisma.$transaction(
    (transactionClient) =>
      transactionClient.servicePackage.findMany({
        orderBy: buildCreatedAtDescCursorOrderBy(),
        select: servicePackageSelect,
      }),
    { isolationLevel: "RepeatableRead" },
  );

  return servicePackages.map(serializeServicePackage);
};

export const createServicePackage = ({
  addFiles,
  ...data
}: ServicePackagePayload & Pick<PackageFileChanges, "addFiles">): Promise<ServicePackageResponse> =>
  savePackage(async (transactionClient) => {
    await assertCombinationAllowed(transactionClient, data, null);
    await assertNotTaken(transactionClient, data, null);

    const { id } = await transactionClient.servicePackage.create({ data, select: { id: true } });
    await savePackageFiles(transactionClient, id, { addFiles, removeFileIds: [] });

    return id;
  });

export const updateServicePackage = async (
  id: string,
  { addFiles, removeFileIds, ...data }: ServicePackageUpdate & PackageFileChanges,
): Promise<ServicePackageResponse> => {
  let removedPaths: string[] = [];
  const servicePackage = await savePackage(async (transactionClient) => {
    const [current] = await transactionClient.$queryRaw<Array<PackageCombination & { name: string }>>`
      SELECT "serviceCategoryId", "serviceGradeId", "name" FROM "ServicePackage" WHERE "id" = ${id} FOR NO KEY UPDATE
    `;

    if (current === undefined) {
      throw servicePackageNotFound();
    }

    // The rules compare these three with other packages, so they need the ones that stay too.
    const next = {
      name: data.name ?? current.name,
      serviceCategoryId: data.serviceCategoryId ?? current.serviceCategoryId,
      serviceGradeId: data.serviceGradeId ?? current.serviceGradeId,
    };

    await assertCanMove(transactionClient, id, next, current);
    await assertCombinationAllowed(transactionClient, next, current);
    await assertNotTaken(transactionClient, next, id);
    await transactionClient.servicePackage.update({ where: { id }, data: { ...data, ...next }, select: { id: true } });
    removedPaths = await savePackageFiles(transactionClient, id, { addFiles, removeFileIds });

    return id;
  });

  // The package is saved, so a failure, which is logged there, doesn't matter to it.
  await Promise.allSettled(removedPaths.map((gcsPath) => deleteStoredFile({ gcsPath, onlyIfUnsaved: false })));

  return servicePackage;
};

export const setServicePackageEnabled = (id: string, enabled: boolean): Promise<ServicePackageResponse> =>
  prisma.$transaction(async (transactionClient) => {
    const { count } = await transactionClient.servicePackage.updateMany({ where: { id }, data: { enabled } });

    if (count === 0) {
      throw servicePackageNotFound();
    }

    return readServicePackage(transactionClient, id);
  });
