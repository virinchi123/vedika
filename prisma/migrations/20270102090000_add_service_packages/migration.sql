CREATE TABLE "ServicePackage" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "serviceCategoryId" TEXT NOT NULL,
    "serviceGradeId" TEXT NOT NULL,
    "vendorPrice" DECIMAL(10,2) NOT NULL,
    "customerPrice" DECIMAL(10,2) NOT NULL,
    "comments" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServicePackage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ServicePackage_vendorPrice_check" CHECK ("vendorPrice" >= 0),
    CONSTRAINT "ServicePackage_customerPrice_check" CHECK ("customerPrice" >= 0)
);

-- Prisma's schema can't express this index or the checks above, so they exist only here.
CREATE UNIQUE INDEX "ServicePackage_serviceCategoryId_name_lower_key" ON "ServicePackage"("serviceCategoryId", lower("name"));
CREATE UNIQUE INDEX "ServicePackage_serviceCategoryId_serviceGradeId_key" ON "ServicePackage"("serviceCategoryId", "serviceGradeId");

-- Points to the link between a category and a grade, so a package can't have a grade that its category doesn't have.
ALTER TABLE "ServicePackage" ADD CONSTRAINT "ServicePackage_serviceCategoryId_serviceGradeId_fkey" FOREIGN KEY ("serviceCategoryId", "serviceGradeId") REFERENCES "ServiceCategoryGrade"("serviceCategoryId", "serviceGradeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Both stay empty in files that the previous backend version adds.
ALTER TABLE "File"
  ADD COLUMN "servicePackageId" TEXT,
  ADD COLUMN "sizeInBytes" INTEGER;

CREATE INDEX "File_servicePackageId_idx" ON "File"("servicePackageId");

ALTER TABLE "File" ADD CONSTRAINT "File_servicePackageId_fkey" FOREIGN KEY ("servicePackageId") REFERENCES "ServicePackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
