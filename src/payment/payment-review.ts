// Reports on the payments and totals from before payments had a kind, and applies what people decide about them.
// See docs/production-maintenance-handoff.md.
import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";
import type { PaymentKind, PaymentMode } from "../generated/prisma/enums.js";
import { getDayInIndia } from "../lib/day-in-india.js";
import { decimalPattern, isSameAmount, largestAmount } from "../lib/money.js";
import { prisma } from "../lib/prisma.js";
import {
  lockServicesPaidTotals,
  setPaidTotal,
  totalFields,
  type PaidTotalKind,
} from "./paid-totals.js";

type ReviewedPayment = {
  id: string;
  date: string;
  mode: PaymentMode;
  amount: string;
  kind: PaymentKind;
};

export type ReviewedService = {
  serviceId: string;
  customerName: string;
  eventDate: string;
  vendorName: string;
  customerPaid: string | null;
  commissionPaid: string | null;
  paymentSums: Record<PaymentKind, string>;
  payments: ReviewedPayment[];
};

export type PaymentReview = ReviewedService[];

type TotalCorrection = { was: string | null; correct: string };

type ServiceCorrection = {
  serviceId: string;
  customerPaid?: TotalCorrection;
  commissionPaid?: TotalCorrection;
};

// The lists hold payment ids.
export type PaymentDecisions = {
  customer: string[];
  commission: string[];
  remove: string[];
  totals: ServiceCorrection[];
};

const transactionTimeoutMilliseconds = 60_000;

const totalKinds = { customerPaid: "CUSTOMER", commissionPaid: "COMMISSION" } as const satisfies Record<
  string,
  PaidTotalKind
>;
const totalNames = Object.keys(totalKinds) as Array<keyof typeof totalKinds>;

const serviceSelect = {
  id: true,
  customerPaidAmount: true,
  commissionPaidAmount: true,
  serviceProvider: { select: { name: true } },
  eventBooking: { select: { customerName: true, bookingStart: true } },
  payments: {
    where: { removedAt: null },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, date: true, mode: true, amount: true, kind: true },
  },
} satisfies Prisma.ServiceSelect;

type ServiceRecord = Prisma.ServiceGetPayload<{ select: typeof serviceSelect }>;

const sumPayments = ({ payments }: ServiceRecord, kind: PaymentKind): Prisma.Decimal =>
  payments
    .filter((payment) => payment.kind === kind)
    .reduce((sum, { amount }) => sum.plus(amount), new Prisma.Decimal(0));

const needsLook = (service: ServiceRecord): boolean => {
  const { payments, customerPaidAmount, commissionPaidAmount } = service;
  const differentPayments = new Set(
    payments.map(({ amount, date, mode }) => [amount.toFixed(2), date.toISOString(), mode].join()),
  );

  return (
    payments.some(({ kind }) => kind === "UNSORTED") ||
    differentPayments.size < payments.length ||
    !sumPayments(service, "CUSTOMER").equals(customerPaidAmount ?? 0) ||
    !sumPayments(service, "COMMISSION").equals(commissionPaidAmount ?? 0)
  );
};

const describeService = (service: ServiceRecord): ReviewedService => ({
  serviceId: service.id,
  customerName: service.eventBooking.customerName,
  eventDate: getDayInIndia(service.eventBooking.bookingStart),
  vendorName: service.serviceProvider.name,
  customerPaid: service.customerPaidAmount?.toFixed(2) ?? null,
  commissionPaid: service.commissionPaidAmount?.toFixed(2) ?? null,
  paymentSums: {
    CUSTOMER: sumPayments(service, "CUSTOMER").toFixed(2),
    COMMISSION: sumPayments(service, "COMMISSION").toFixed(2),
    UNSORTED: sumPayments(service, "UNSORTED").toFixed(2),
  },
  payments: service.payments.map(({ id, date, mode, amount, kind }) => ({
    id,
    date: date.toISOString().slice(0, 10),
    mode,
    amount: amount.toFixed(2),
    kind,
  })),
});

export const buildPaymentReview = async (): Promise<PaymentReview> => {
  // Prisma reads the payments in a query of their own. At this level both queries see the same moment.
  const services = await prisma.$transaction(
    (tx) =>
      tx.service.findMany({
        orderBy: [{ eventBooking: { bookingStart: "asc" } }, { id: "asc" }],
        select: serviceSelect,
      }),
    { isolationLevel: "RepeatableRead", timeout: transactionTimeoutMilliseconds },
  );

  return services.filter(needsLook).map(describeService);
};

// Spreadsheet programs run a cell that starts like this as a formula.
const formulaPattern = /^\s*[=+\-@＝＋－＠]/;

const formatCell = (value: string | null): string => {
  const text = value ?? "";

  return `"${(formulaPattern.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};

const csvHeadings = [
  "Service id",
  "Customer",
  "Event date",
  "Vendor",
  "Customer paid total",
  "Commission paid total",
  "Sum of customer payments",
  "Sum of commission payments",
  "Sum of unsorted payments",
  "Payment id",
  "Payment date",
  "Mode",
  "Amount",
  "Kind",
];

// One row per payment. A service without payments has one row, with those columns empty.
export const formatPaymentReview = (review: PaymentReview): string => {
  const rows = review.flatMap((service) => {
    const serviceCells = [
      service.serviceId,
      service.customerName,
      service.eventDate,
      service.vendorName,
      service.customerPaid,
      service.commissionPaid,
      service.paymentSums.CUSTOMER,
      service.paymentSums.COMMISSION,
      service.paymentSums.UNSORTED,
    ];
    const payments =
      service.payments.length > 0
        ? service.payments.map(({ id, date, mode, amount, kind }) => [id, date, mode, amount, kind])
        : [["", "", "", "", ""]];

    return payments.map((paymentCells) => [...serviceCells, ...paymentCells]);
  });

  // Without the mark at the start, Excel misreads names that aren't in English.
  return `\uFEFF${[csvHeadings, ...rows].map((cells) => `${cells.map(formatCell).join()}\r\n`).join("")}`;
};

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const invalidDecisionsError = (message: string) => new HttpError(400, message);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAmount = (value: unknown): value is string =>
  typeof value === "string" && decimalPattern.test(value) && !largestAmount.lessThan(value);

const amountDescription = `an amount in quotes, such as "1200.00", of at most ${largestAmount.toFixed(2)}`;

// These messages end up in a log, so they say where a wrong value is, never what it is.
const checkId = (value: unknown, position: string): void => {
  if (typeof value !== "string" || !idPattern.test(value)) {
    throw invalidDecisionsError(`${position} isn't an id from the report.`);
  }
};

const checkListedOnce = (ids: string[], label: string): void => {
  const repeatedId = ids.find((id, index) => ids.indexOf(id) !== index);

  if (repeatedId !== undefined) {
    throw invalidDecisionsError(`${label} ${repeatedId} is listed more than once.`);
  }
};

const checkCorrection = (value: unknown, position: string): void => {
  if (!isObject(value) || Object.keys(value).sort().join() !== "correct,was") {
    throw invalidDecisionsError(`${position} must have was and correct, and nothing else.`);
  }

  if (value.was !== null && !isAmount(value.was)) {
    throw invalidDecisionsError(`${position}.was must be null or ${amountDescription}.`);
  }

  if (!isAmount(value.correct)) {
    throw invalidDecisionsError(`${position}.correct must be ${amountDescription}.`);
  }
};

const checkServiceCorrection = (value: unknown, position: string): void => {
  const names = isObject(value) ? Object.keys(value).filter((key) => key !== "serviceId") : [];

  if (
    !isObject(value) ||
    !("serviceId" in value) ||
    names.length === 0 ||
    names.some((name) => !Object.hasOwn(totalKinds, name))
  ) {
    throw invalidDecisionsError(
      `${position} must have a serviceId, customerPaid or commissionPaid or both, and nothing else.`,
    );
  }

  checkId(value.serviceId, `${position}.serviceId`);
  names.forEach((name) => checkCorrection(value[name], `${position}.${name}`));
};

const checkList = (value: unknown, name: string, checkItem: (item: unknown, position: string) => void): void => {
  if (!Array.isArray(value)) {
    throw invalidDecisionsError(`${name} must be a list.`);
  }

  value.forEach((item, index) => checkItem(item, `${name}[${index}]`));
};

// People fill in the decisions by hand, so the type alone proves nothing.
const checkDecisions = (decisions: PaymentDecisions): void => {
  if (!isObject(decisions) || Object.keys(decisions).sort().join() !== "commission,customer,remove,totals") {
    throw invalidDecisionsError(
      "The decisions must be an object with exactly customer, commission, remove and totals.",
    );
  }

  checkList(decisions.customer, "customer", checkId);
  checkList(decisions.commission, "commission", checkId);
  checkList(decisions.remove, "remove", checkId);
  checkList(decisions.totals, "totals", checkServiceCorrection);
  checkListedOnce([...decisions.customer, ...decisions.commission, ...decisions.remove], "Payment");
  checkListedOnce(
    decisions.totals.map(({ serviceId }) => serviceId),
    "Service",
  );
};

const formatTotal = (total: Prisma.Decimal | null): string => total?.toFixed(2) ?? "empty";

// Removing a payment doesn't change a total, so a person has to decide about the one that it counts in. The comparison
// of that total with the report also shows whether another payment was removed since.
const assertTotalIsDecided = (
  paymentId: string,
  { serviceId, kind }: { serviceId: string; kind: PaymentKind },
  totals: ServiceCorrection[],
): void => {
  const correction = totals.find((each) => each.serviceId === serviceId);
  // An UNSORTED payment can count in either total.
  const names = totalNames.filter((name) => kind === "UNSORTED" || totalKinds[name] === kind);

  if (!names.some((name) => correction?.[name] !== undefined)) {
    throw invalidDecisionsError(
      `Payment ${paymentId} is in remove, so totals must have ${names.join(" or ")} for its service.`,
    );
  }
};

// Checks everything before it changes anything. A dry run stops in between.
export const applyPaymentDecisions = async (
  decisions: PaymentDecisions,
  { dryRun }: { dryRun: boolean },
): Promise<string[]> => {
  checkDecisions(decisions);

  const paymentIds = [...decisions.customer, ...decisions.commission, ...decisions.remove];

  return prisma.$transaction(
    async (tx) => {
      // A payment never moves to another service, so this can be read before the lock.
      const paymentServices = await tx.payment.findMany({
        where: { id: { in: paymentIds } },
        select: { serviceId: true },
      });
      const lockedTotals = await lockServicesPaidTotals(tx, [
        ...new Set([...paymentServices, ...decisions.totals].map(({ serviceId }) => serviceId)),
      ]);
      // After the lock, so that nobody can change or remove a payment in between.
      const payments = new Map(
        (
          await tx.payment.findMany({
            where: { id: { in: paymentIds } },
            select: { id: true, serviceId: true, amount: true, kind: true, removedAt: true },
          })
        ).map((payment) => [payment.id, payment]),
      );

      const describePayment = (id: string, change: string, isSorting: boolean): string => {
        const payment = payments.get(id);

        if (payment === undefined) {
          throw new HttpError(404, `Payment ${id} doesn't exist.`);
        }

        if (payment.removedAt !== null) {
          throw new HttpError(409, `Payment ${id} is removed already.`);
        }

        if (isSorting && payment.kind !== "UNSORTED") {
          throw new HttpError(409, `Payment ${id} is sorted already.`);
        }

        if (!isSorting) {
          assertTotalIsDecided(id, payment, decisions.totals);
        }

        return `Payment ${id} of service ${payment.serviceId}, ${payment.amount.toFixed(2)}: ${change}`;
      };

      const changes = [
        ...decisions.customer.map((id) => describePayment(id, "sorted as CUSTOMER", true)),
        ...decisions.commission.map((id) => describePayment(id, "sorted as COMMISSION", true)),
        ...decisions.remove.map((id) => describePayment(id, "removed", false)),
      ];
      const corrections: Array<{ serviceId: string; kind: PaidTotalKind; correct: Prisma.Decimal }> = [];

      for (const { serviceId, ...correctionsByName } of decisions.totals) {
        const totals = lockedTotals.get(serviceId);

        if (totals === undefined) {
          throw new HttpError(404, `Service ${serviceId} doesn't exist.`);
        }

        for (const name of totalNames) {
          const correction = correctionsByName[name];

          if (correction === undefined) {
            continue;
          }

          const kind = totalKinds[name];
          const total = totals[totalFields[kind]];
          const was = correction.was === null ? null : new Prisma.Decimal(correction.was);
          const correct = new Prisma.Decimal(correction.correct);

          if (!isSameAmount(total, was)) {
            throw new HttpError(
              409,
              `Service ${serviceId}: ${name} is ${formatTotal(total)} now, not ${formatTotal(was)}. Run the report again.`,
            );
          }

          changes.push(`Service ${serviceId}: ${name} from ${formatTotal(total)} to ${formatTotal(correct)}`);
          corrections.push({ serviceId, kind, correct });
        }
      }

      if (!dryRun) {
        await tx.payment.updateMany({ where: { id: { in: decisions.customer } }, data: { kind: "CUSTOMER" } });
        await tx.payment.updateMany({ where: { id: { in: decisions.commission } }, data: { kind: "COMMISSION" } });
        await tx.payment.updateMany({ where: { id: { in: decisions.remove } }, data: { removedAt: new Date() } });

        for (const { serviceId, kind, correct } of corrections) {
          await setPaidTotal(tx, serviceId, kind, correct);
        }
      }

      return changes;
    },
    { timeout: transactionTimeoutMilliseconds },
  );
};
