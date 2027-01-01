// Reports on existing payments, and applies what people decide about them. Prints ids and amounts, never names.
// See docs/production-maintenance-handoff.md.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describeFailure, fail, loadSettings } from "../lib/command-line.js";
import { getErrorCode } from "../lib/error-code.js";
import type { PaymentDecisions } from "../payment/payment-review.js";

const emptyDecisions: PaymentDecisions = { customer: [], commission: [], remove: [], totals: [] };

// The files hold customer names and amounts.
const onlyForThisUser = 0o600;

// Never replaces decisions that someone may have filled in.
const writeEmptyDecisions = async (folder: string): Promise<boolean> => {
  try {
    await writeFile(join(folder, "decisions.json"), `${JSON.stringify(emptyDecisions, null, 2)}\n`, {
      flag: "wx",
      mode: onlyForThisUser,
    });
    return true;
  } catch (error) {
    if (getErrorCode(error) === "EEXIST") {
      return false;
    }

    throw error;
  }
};

const report = async (folder: string): Promise<void> => {
  const { buildPaymentReview, formatPaymentReview } = await import("../payment/payment-review.js");
  const review = await buildPaymentReview();

  try {
    // A missing folder isn't created: in a job it means that the bucket isn't mounted, and the files would be lost.
    await writeFile(join(folder, "payments.csv"), formatPaymentReview(review), { mode: onlyForThisUser });
    const written = (await writeEmptyDecisions(folder))
      ? "Wrote payments.csv and decisions.json."
      : "Wrote payments.csv. Kept the decisions.json that was there.";

    console.log(`Services that need a look: ${review.length}. ${written}`);
  } catch (error) {
    fail(`Can't write to that folder (${getErrorCode(error)}).`);
  }
};

const readDecisions = async (file: string): Promise<PaymentDecisions | null> => {
  let text: string;

  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    fail(`Can't read the decisions file (${getErrorCode(error)}).`);
    return null;
  }

  try {
    // Some editors put this mark at the start.
    const decisions: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));

    // applyPaymentDecisions checks every value itself.
    return decisions as PaymentDecisions;
  } catch {
    // The parser's own message quotes the file.
    fail("The decisions file isn't valid JSON.");
    return null;
  }
};

const apply = async (file: string, confirmed: boolean): Promise<void> => {
  const decisions = await readDecisions(file);

  if (decisions === null) {
    return;
  }

  const { applyPaymentDecisions } = await import("../payment/payment-review.js");
  const changes = await applyPaymentDecisions(decisions, { dryRun: !confirmed });

  changes.forEach((change) => console.log(change));
  console.log(
    confirmed
      ? `Changes made: ${changes.length}.`
      : `Changes: ${changes.length}. Nothing is changed yet. Run it again with --confirm to make them.`,
  );
};

const parseArguments = ([action, path, option, ...rest]: string[]): (() => Promise<void>) | null => {
  if (path === undefined || path.startsWith("--") || rest.length > 0) {
    return null;
  }

  if (action === "report" && option === undefined) {
    return () => report(path);
  }

  if (action === "apply" && (option === undefined || option === "--confirm")) {
    return () => apply(path, option === "--confirm");
  }

  return null;
};

const run = async (): Promise<void> => {
  const action = parseArguments(process.argv.slice(2));

  if (action === null) {
    fail("Use: report <folder>, or apply <decisions.json> [--confirm].");
    return;
  }

  if (!(await loadSettings())) {
    return;
  }

  const { prisma } = await import("../lib/prisma.js");

  try {
    await action();
  } finally {
    await prisma.$disconnect();
  }
};

await run().catch((error: unknown) => fail(describeFailure(error, "someone else was changing payments")));
