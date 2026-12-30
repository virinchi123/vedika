import { HttpError } from "../auth/http-error.js";
import type { EventServiceMode, Prisma } from "../generated/prisma/client.js";
import type { EventBookingGetPayload, EventBookingSelect } from "../generated/prisma/models/EventBooking.js";

export type ServiceConfigurationInput = {
  mode: EventServiceMode | null;
  categories: { serviceCategoryId: string; servicePackageId: string | null }[];
};

export const serviceConfigurationSelect = {
  serviceMode: true,
  serviceCategories: {
    orderBy: { serviceCategory: { name: "asc" } },
    select: {
      serviceCategory: { select: { id: true, name: true, enabled: true } },
      servicePackage: {
        select: {
          id: true,
          name: true,
          enabled: true,
          serviceCategoryGrade: { select: { serviceGrade: { select: { id: true, name: true } } } },
        },
      },
    },
  },
} satisfies EventBookingSelect;

type ServiceConfigurationRecord = EventBookingGetPayload<{ select: typeof serviceConfigurationSelect }>;

export type ServiceConfigurationResponse = {
  mode: EventServiceMode | null;
  categories: Array<{
    serviceCategory: { id: string; name: string; enabled: boolean };
    servicePackage: {
      id: string;
      name: string;
      enabled: boolean;
      serviceGrade: { id: string; name: string };
    } | null;
  }>;
};

export const serializeServiceConfiguration = ({
  serviceMode,
  serviceCategories,
}: ServiceConfigurationRecord): ServiceConfigurationResponse => ({
  mode: serviceMode,
  categories: serviceCategories.map(({ serviceCategory, servicePackage }) => {
    if (servicePackage === null) {
      return { serviceCategory, servicePackage };
    }

    const { serviceCategoryGrade, ...packageData } = servicePackage;

    return { serviceCategory, servicePackage: { ...packageData, serviceGrade: serviceCategoryGrade.serviceGrade } };
  }),
});

type LockedPackage = {
  id: string;
  name: string;
  serviceCategoryId: string;
  vendorPrice: Prisma.Decimal;
  customerPrice: Prisma.Decimal;
  enabled: boolean;
};

// Nobody can change or disable these until the transaction ends. Saving a package locks it before its category and
// their link to the grade, so another order here could end in a deadlock.
const lockChoices = async (tx: Prisma.TransactionClient, packageIds: string[], categoryIds: string[]) => {
  const packages = await tx.$queryRaw<LockedPackage[]>`
    SELECT "id", "name", "serviceCategoryId", "vendorPrice", "customerPrice", "enabled" FROM "ServicePackage"
    WHERE "id" = ANY(${packageIds}) ORDER BY "id" FOR SHARE
  `;
  const categories = await tx.$queryRaw<Array<{ id: string; name: string; enabled: boolean }>>`
    SELECT "id", "name", "enabled" FROM "ServiceCategory" WHERE "id" = ANY(${categoryIds}) ORDER BY "id" FOR SHARE
  `;
  const grades = await tx.$queryRaw<Array<{ packageId: string; enabled: boolean }>>`
    SELECT package."id" AS "packageId", link."enabled" FROM "ServiceCategoryGrade" link
    JOIN "ServicePackage" package USING ("serviceCategoryId", "serviceGradeId")
    WHERE package."id" = ANY(${packageIds}) ORDER BY link."id" FOR SHARE OF link
  `;

  return {
    packageById: new Map(packages.map((servicePackage) => [servicePackage.id, servicePackage])),
    categoryById: new Map(categories.map((category) => [category.id, category])),
    disabledGradePackageIds: new Set(grades.filter(({ enabled }) => !enabled).map(({ packageId }) => packageId)),
  };
};

// Replaces the event's whole configuration. What is disabled can stay, but can't be newly chosen, and a package that
// stays keeps the prices that were copied when it was chosen. The categories must be different ones.
export const saveServiceConfiguration = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  { mode, categories }: ServiceConfigurationInput,
): Promise<void> => {
  if (mode !== "PACKAGE_DRIVEN" && categories.some(({ servicePackageId }) => servicePackageId !== null)) {
    throw new HttpError(400, "Packages can only be chosen in Package Driven mode.");
  }

  // Comes first, because it locks the event: its categories don't change until the transaction ends.
  await tx.eventBooking.update({ where: { id: eventBookingId }, data: { serviceMode: mode }, select: { id: true } });

  const saved = await tx.eventServiceCategory.findMany({
    where: { eventBookingId },
    select: { serviceCategoryId: true, servicePackageId: true },
  });
  const savedPackageIds = new Map(
    saved.map(({ serviceCategoryId, servicePackageId }) => [serviceCategoryId, servicePackageId]),
  );
  const changed = categories.filter(
    ({ serviceCategoryId, servicePackageId }) => savedPackageIds.get(serviceCategoryId) !== servicePackageId,
  );
  const { packageById, categoryById, disabledGradePackageIds } = await lockChoices(
    tx,
    changed.flatMap(({ servicePackageId }) => servicePackageId ?? []),
    changed.map(({ serviceCategoryId }) => serviceCategoryId),
  );

  const getPackage = (id: string, category: { id: string; name: string }): LockedPackage => {
    const servicePackage = packageById.get(id);

    if (servicePackage === undefined) {
      throw new HttpError(404, "Service package not found.");
    }

    if (servicePackage.serviceCategoryId !== category.id) {
      throw new HttpError(400, "This service package isn't in this service category.");
    }

    if (!servicePackage.enabled) {
      throw new HttpError(409, `The package ${servicePackage.name} for ${category.name} is disabled. Choose another.`);
    }

    if (disabledGradePackageIds.has(id)) {
      throw new HttpError(
        409,
        `The grade of the package ${servicePackage.name} for ${category.name} is disabled. Choose another package.`,
      );
    }

    return servicePackage;
  };

  await tx.eventServiceCategory.deleteMany({
    where: { eventBookingId, serviceCategoryId: { notIn: categories.map(({ serviceCategoryId }) => serviceCategoryId) } },
  });

  for (const { serviceCategoryId, servicePackageId } of changed) {
    const category = categoryById.get(serviceCategoryId);

    if (category === undefined) {
      throw new HttpError(404, "Service category not found.");
    }

    if (!category.enabled && !savedPackageIds.has(serviceCategoryId)) {
      throw new HttpError(409, `The service category ${category.name} is disabled. Choose another.`);
    }

    const servicePackage = servicePackageId === null ? null : getPackage(servicePackageId, category);
    const data = {
      servicePackageId,
      packageVendorPrice: servicePackage?.vendorPrice ?? null,
      packageCustomerPrice: servicePackage?.customerPrice ?? null,
    };

    await tx.eventServiceCategory.upsert({
      where: { eventBookingId_serviceCategoryId: { eventBookingId, serviceCategoryId } },
      create: { eventBookingId, serviceCategoryId, ...data },
      update: data,
    });
  }
};

// Says what to choose before the event can be booked, or null when its services are complete.
const findMissingChoice = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<string | null> => {
  const { serviceMode, serviceCategories, _count } = await tx.eventBooking.findUniqueOrThrow({
    where: { id: eventBookingId },
    select: { ...serviceConfigurationSelect, _count: { select: { serviceProviders: true } } },
  });

  if (serviceCategories.length === 0) {
    return "at least one service category";
  }

  if (serviceMode === null) {
    return "a service mode";
  }

  if (serviceMode === "ALA_CARTE") {
    return _count.serviceProviders === 0 ? "at least one vendor" : null;
  }

  const withoutPackage = serviceCategories.find(({ servicePackage }) => servicePackage === null);

  return withoutPackage === undefined ? null : `a package for ${withoutPackage.serviceCategory.name}`;
};

export const areServicesComplete = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<boolean> =>
  (await findMissingChoice(tx, eventBookingId)) === null;

export const assertServicesComplete = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<void> => {
  const missingChoice = await findMissingChoice(tx, eventBookingId);

  if (missingChoice !== null) {
    throw new HttpError(409, `Choose ${missingChoice} before booking this event.`, "SERVICES_INCOMPLETE");
  }
};
