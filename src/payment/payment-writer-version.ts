import type { Prisma } from "../generated/prisma/client.js";

export const CLASSIFIED_PAYMENT_WRITER_VERSION = "2";

export const authorizeClassifiedPaymentWrite = async (
  tx: Prisma.TransactionClient,
): Promise<void> => {
  const result = await tx.$queryRaw<Array<{ writerVersion: string }>>`
    SELECT set_config(
      'vedika.payment_writer_version',
      ${CLASSIFIED_PAYMENT_WRITER_VERSION},
      true
    ) AS "writerVersion"
  `;

  if (result[0]?.writerVersion !== CLASSIFIED_PAYMENT_WRITER_VERSION) {
    throw new Error("Failed to set the classified payment writer version.");
  }
};
