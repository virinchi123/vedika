CREATE TYPE "EventServiceMode" AS ENUM ('ALA_CARTE', 'PACKAGE_DRIVEN');

-- Stays empty in events that the previous backend version adds.
ALTER TABLE "EventBooking" ADD COLUMN "serviceMode" "EventServiceMode";

-- The key below needs it.
CREATE UNIQUE INDEX "ServicePackage_id_serviceCategoryId_key" ON "ServicePackage"("id", "serviceCategoryId");

CREATE TABLE "EventServiceCategory" (
    "eventBookingId" TEXT NOT NULL,
    "serviceCategoryId" TEXT NOT NULL,
    "servicePackageId" TEXT,
    "packageVendorPrice" DECIMAL(10,2),
    "packageCustomerPrice" DECIMAL(10,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventServiceCategory_pkey" PRIMARY KEY ("eventBookingId", "serviceCategoryId"),
    -- Prisma's schema can't express this check, so it exists only here.
    CONSTRAINT "EventServiceCategory_package_prices_check" CHECK (
        ("servicePackageId" IS NULL) = ("packageVendorPrice" IS NULL)
        AND ("servicePackageId" IS NULL) = ("packageCustomerPrice" IS NULL)
    )
);

CREATE INDEX "EventServiceCategory_serviceCategoryId_idx" ON "EventServiceCategory"("serviceCategoryId");
CREATE INDEX "EventServiceCategory_servicePackageId_idx" ON "EventServiceCategory"("servicePackageId");

ALTER TABLE "EventServiceCategory" ADD CONSTRAINT "EventServiceCategory_eventBookingId_fkey" FOREIGN KEY ("eventBookingId") REFERENCES "EventBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EventServiceCategory" ADD CONSTRAINT "EventServiceCategory_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Points to a package together with its category, so an event can't have a package of another category.
ALTER TABLE "EventServiceCategory" ADD CONSTRAINT "EventServiceCategory_servicePackageId_serviceCategoryId_fkey" FOREIGN KEY ("servicePackageId", "serviceCategoryId") REFERENCES "ServicePackage"("id", "serviceCategoryId") ON DELETE RESTRICT ON UPDATE RESTRICT;
