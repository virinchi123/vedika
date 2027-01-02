CREATE TABLE "ServiceProviderCategory" (
    "serviceProviderId" TEXT NOT NULL,
    "serviceCategoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceProviderCategory_pkey" PRIMARY KEY ("serviceProviderId", "serviceCategoryId")
);

CREATE INDEX "ServiceProviderCategory_serviceCategoryId_idx" ON "ServiceProviderCategory"("serviceCategoryId");

-- The previous backend version doesn't know this table, and can still delete a provider that has categories.
ALTER TABLE "ServiceProviderCategory" ADD CONSTRAINT "ServiceProviderCategory_serviceProviderId_fkey" FOREIGN KEY ("serviceProviderId") REFERENCES "ServiceProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ServiceProviderCategory" ADD CONSTRAINT "ServiceProviderCategory_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
