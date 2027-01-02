import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { EventStatusType, StaffRole } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetStoredFileStorageForTesting,
  setStoredFileStorageForTesting,
} from "../src/stored-file/stored-file.service.js";
import {
  assertAnswer,
  createEventBooking,
  createFollowup,
  createStatus,
  createType,
  dayAfter,
  readFollowups,
} from "./event-test-utils.js";
import {
  api,
  authenticateAs,
  bookable,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { MemoryStorage } from "./memory-storage.js";

const start = "2027-04-20T10:00:00.000Z";
const end = "2027-04-20T12:00:00.000Z";
const eventChanged = {
  error: "Someone else has changed this event. Check it and save again.",
  code: "EVENT_CHANGED",
};
const onlyAdmin = { error: "Only an Admin can change the booking start and end." };
const endBeforeStart = { error: "The booking end must be after the start." };
const notOfEvent = { error: "This file isn't a document of this event." };

let storage: MemoryStorage;

setupIntegrationTestLifecycle();

beforeEach(() => {
  storage = new MemoryStorage();
  setStoredFileStorageForTesting(storage);
});

afterEach(resetStoredFileStorageForTesting);

const send = async (method: "get" | "post" | "put" | "patch" | "delete", url: string, token: string, body?: object) =>
  api[method](url).set("Authorization", `Bearer ${token}`).send(body);

type Response = Awaited<ReturnType<typeof send>>;

const createEvent = (statusType: EventStatusType = "PURSUIT", options: { vendorIds?: string[] } = {}) =>
  createEventBooking(statusType, {
    createdAt: new Date("2026-04-12T10:00:00.000Z"),
    bookingStart: start,
    bookingEnd: end,
    muhurat: "2027-04-20T09:30:00.000Z",
    phoneNumber2: "9123456780",
    referredBy: "Cousin",
    ...options,
  });

// Lighting has the package Gold and Sound has Basic. The vendors are Lamps and Speakers. Ids are the names in small
// letters.
const createCatalogue = async () => {
  await prisma.serviceGrade.create({ data: { id: "a", name: "A" } });

  for (const [category, name] of [
    ["Lighting", "Gold"],
    ["Sound", "Basic"],
  ] as const) {
    const id = category.toLowerCase();
    await prisma.serviceCategory.create({
      data: { id, name: category, grades: { create: { serviceGradeId: "a" } } },
    });
    await prisma.servicePackage.create({
      data: {
        id: name.toLowerCase(),
        name,
        serviceCategoryId: id,
        serviceGradeId: "a",
        vendorPrice: "100",
        customerPrice: "150",
      },
    });
  }

  await prisma.serviceProvider.createMany({
    data: ["Lamps", "Speakers"].map((name) => ({ id: name.toLowerCase(), name, commissionRate: 10 })),
  });
};

// Everything that a Save can change, also in the storage.
const readAll = async (id: string) => ({
  event: await prisma.eventBooking.findUniqueOrThrow({
    where: { id },
    include: {
      serviceProviders: { orderBy: { id: "asc" }, select: { id: true } },
      services: { orderBy: { serviceProviderId: "asc" } },
      serviceCategories: { orderBy: { serviceCategoryId: "asc" } },
      followups: { orderBy: { dueDate: "asc" } },
    },
  }),
  files: await prisma.file.findMany({ orderBy: { gcsPath: "asc" } }),
  stored: [...storage.files.keys()].sort(),
});

const loadedAt = async (id: string): Promise<string> => (await readAll(id)).event.updatedAt.toISOString();

const patch = async (token: string, id: string, changes: object, baseUpdatedAt?: string) =>
  send("patch", `/event-bookings/${id}`, token, { baseUpdatedAt: baseUpdatedAt ?? (await loadedAt(id)), ...changes });

// As an app sends it that writes the whole event back.
const put = async (token: string, id: string, changes: object) => {
  const { event } = await readAll(id);

  return send("put", `/event-bookings/${id}`, token, {
    ...event,
    serviceProviderIds: event.serviceProviders.map((provider) => provider.id),
    ...changes,
  });
};

const documentPath = (eventId: string, name = "menu.pdf", folder = "pdfs") => `documents/${eventId}/${folder}/${name}`;

const readDocumentList = async (
  id: string,
): Promise<{ gcsPath: string; labels: Record<string, string> }[]> => {
  const response = await send(
    "get",
    `/stored-files?eventBookingId=${id}&kind=documents`,
    await authenticateAs("VIEWER"),
  );
  assertAnswer(response, 200);

  return response.body.files;
};

const listDocuments = async (id: string): Promise<string[]> =>
  (await readDocumentList(id)).map(({ gcsPath }) => gcsPath).sort();

const readDocumentNames = async (id: string) =>
  Object.fromEntries((await readDocumentList(id)).map(({ gcsPath, labels }) => [gcsPath, labels.originalName]));

const addPaymentWithProof = async (eventId: string, gcsPath: string, removedAt: Date | null = null) => {
  const service = await prisma.service.findFirstOrThrow({ where: { eventBookingId: eventId } });

  return prisma.payment.create({
    data: {
      mode: "UPI",
      amount: "100",
      date: new Date("2026-04-12"),
      kind: "CUSTOMER",
      service: { connect: { id: service.id } },
      paymentProofFile: { connect: { gcsPath } },
      removedAt,
    },
  });
};

// An event with the vendor Lamps, a stored file, and the request that registers it as older apps do.
const prepareRegistered = async (name?: string, folder?: string) => {
  await createCatalogue();
  const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
  const gcsPath = documentPath(id, name, folder);
  storage.add(gcsPath);
  const token = await authenticateAs("MANAGER");
  const register = (originalName: string) =>
    send("post", "/files", token, { gcsPath, extension: gcsPath.split(".").at(-1), originalName, eventBookingId: id });

  return { id, gcsPath, register };
};

const lightingWithGold = {
  mode: "PACKAGE_DRIVEN",
  categories: [{ serviceCategoryId: "lighting", servicePackageId: "gold" }],
};

// An event with the vendor Lamps, a follow-up and the document old.pdf, and a request that changes every part of it.
const prepareFullChange = async () => {
  await createCatalogue();
  const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
  const followupId = await createFollowup(id, "2030-01-05");
  const oldPath = documentPath(id, "old.pdf");
  const newPath = documentPath(id, "new.pdf");
  storage.add(oldPath);
  storage.add(newPath, { labels: { state: "draft" } });
  await prisma.file.create({ data: { gcsPath: oldPath, extension: "pdf", eventBookingId: id } });
  const eventStatusId = await createStatus("CONFIRMED");
  const eventTypeId = await createType();

  return {
    id,
    followupId,
    oldPath,
    newPath,
    changes: {
      details: {
        mode: "PHONE_OUT",
        eventStatusId,
        eventTypeId,
        bookingStart: "2027-05-01T10:00:00.000Z",
        bookingEnd: "2027-05-02T10:00:00.000Z",
        muhurat: null,
        customerName: "  Ananya Rao ",
        phoneNumber1: "9000000001",
        phoneNumber2: "",
        phoneNumber3: "9000000003",
        referredBy: null,
      },
      nextFollowupDate: "2030-01-12",
      serviceProviderIds: ["speakers"],
      serviceConfiguration: lightingWithGold,
      documents: { add: [{ gcsPath: newPath, originalName: "Menu.pdf" }], removePaths: [oldPath] },
    },
  };
};

describe("PATCH /event-bookings/:id", () => {
  it("saves every part at once, and answers like GET", async () => {
    const token = await authenticateAs("ADMIN");
    const { id, followupId, oldPath, newPath, changes } = await prepareFullChange();
    const before = await loadedAt(id);

    const response = await patch(token, id, changes);

    assertAnswer(response, 200, (await send("get", `/event-bookings/${id}`, token)).body);
    const { event, files, stored } = await readAll(id);
    assert.ok(event.updatedAt.toISOString() > before);
    assert.deepEqual(
      Object.fromEntries(Object.keys(changes.details).map((key) => [key, response.body.eventBooking[key]])),
      { ...changes.details, customerName: "Ananya Rao", phoneNumber2: null },
    );
    assert.deepEqual(event.serviceProviders, [{ id: "speakers" }]);
    assert.deepEqual(event.services.map(({ serviceProviderId }) => serviceProviderId), ["speakers"]);
    assert.equal(event.serviceMode, "PACKAGE_DRIVEN");
    assert.deepEqual(event.serviceCategories.map(({ servicePackageId }) => servicePackageId), ["gold"]);
    assert.deepEqual(await readFollowups(id), ["1 2030-01-12"]);
    assert.equal(event.followups[0]!.id, followupId);
    assert.deepEqual(
      files.map(({ gcsPath, extension, originalName, eventBookingId, removedAt }) => ({
        gcsPath,
        extension,
        originalName,
        eventBookingId,
        isRemoved: removedAt !== null,
      })),
      [
        { gcsPath: newPath, extension: "pdf", originalName: "Menu.pdf", eventBookingId: id, isRemoved: false },
        { gcsPath: oldPath, extension: "pdf", originalName: null, eventBookingId: id, isRemoved: true },
      ],
    );
    assert.deepEqual(stored, [newPath]);
    assert.deepEqual(await listDocuments(id), [newPath]);
  });

  it("keeps every part and field that is left out", async () => {
    const token = await authenticateAs("MANAGER");
    await createCatalogue();
    const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
    await bookable(id);
    await createFollowup(id, "2030-01-05");
    const { event: before } = await readAll(id);

    assertAnswer(await patch(token, id, { details: { phoneNumber2: null } }), 200);

    const { event: after } = await readAll(id);
    assert.deepEqual(after, { ...before, phoneNumber2: null, updatedAt: after.updatedAt });
  });

  it("changes updatedAt also when it changes nothing else", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    await createFollowup(id, "2030-01-05");
    const before = await loadedAt(id);

    assertAnswer(await patch(token, id, {}), 200);
    assert.ok((await loadedAt(id)) > before);
  });

  it("saves nothing when any part has a fault", async (context) => {
    context.mock.method(console, "error", () => undefined);
    const token = await authenticateAs("ADMIN");
    const { id, oldPath, changes } = await prepareFullChange();
    const otherId = await createEvent();
    const proofPath = documentPath(id, "proof.jpg", "payment-proofs");
    storage.add(proofPath);
    await prisma.file.create({ data: { gcsPath: proofPath, extension: "jpg", eventBookingId: id } });
    await prisma.service.create({ data: { eventBookingId: otherId, serviceProviderId: "speakers" } });
    await addPaymentWithProof(otherId, proofPath);
    await prisma.serviceCategory.create({ data: { id: "tent", name: "Tent", enabled: false } });
    const withDetails = (details: object) => ({ details: { ...changes.details, ...details } });
    const withServices = (serviceConfiguration: object) => ({ serviceConfiguration });
    const lighting = { serviceCategoryId: "lighting" };
    const add = (gcsPath: string, originalName: unknown = "Menu.pdf") => ({
      documents: { add: [{ gcsPath, originalName }] },
    });
    const remove = (gcsPath: string) => ({ documents: { removePaths: [gcsPath] } });
    const types = "Documents must be PDF, JPG, JPEG, PNG, WEBP, HEIC, HEIF, DOC, DOCX, XLS or XLSX files.";
    const elsewhere = "Vendor invoices and voice notes can't be changed here.";
    const isProof = "This file is the proof of a payment, so it can't be changed here.";
    const incomplete = (choice: string) => `Choose ${choice} before booking this event.`;
    const before = await readAll(id);

    for (const [fault, status, error, code] of [
      [withDetails({ customerName: " " }), 400, "customerName is required."],
      [withDetails({ customerName: "Priya\0" }), 400, "customerName must not contain control characters."],
      [withDetails({ referredBy: "a\0b" }), 400, "referredBy must not contain control characters."],
      [withDetails({ phoneNumber1: null }), 400, "phoneNumber1 must be a string."],
      [withDetails({ mode: "FAX" }), 400, "mode must be one of PHONE_IN, WALK_IN, PHONE_OUT."],
      [withDetails({ bookingEnd: changes.details.bookingStart }), 400, endBeforeStart.error],
      [withDetails({ eventStatusId: "unknown" }), 404, "Event status not found."],
      [withDetails({ eventStatusId: await createStatus("CLOSED") }), 409, "An event can't move from Pursuit to Closed."],
      [withDetails({ eventTypeId: await createType(false) }), 409, "This event type is disabled. Choose another."],
      [{ details: [] }, 400, "details must be an object."],
      [{ nextFollowupDate: null }, 400, "nextFollowupDate must be a string."],
      [{ nextFollowupDate: "2030-02-30" }, 400, "nextFollowupDate must be a valid date in YYYY-MM-DD format."],
      [{ serviceProviderIds: null }, 400, "serviceProviderIds must be an array."],
      [{ serviceProviderIds: ["unknown"] }, 404, "Service provider not found."],
      [withServices({ categories: [] }), 400, "mode must be ALA_CARTE, PACKAGE_DRIVEN or null."],
      [withServices({ mode: null }), 400, "categories must be an array."],
      [
        withServices({ ...lightingWithGold, categories: [lighting, ...lightingWithGold.categories] }),
        400,
        "Each service category can be changed only once.",
      ],
      [
        withServices({ mode: "ALA_CARTE", categories: lightingWithGold.categories }),
        400,
        "Packages can only be chosen in Package Driven mode.",
      ],
      [
        withServices({ mode: "PACKAGE_DRIVEN", categories: [{ ...lighting, servicePackageId: "basic" }] }),
        400,
        "This service package isn't in this service category.",
        "PACKAGE_NOT_IN_CATEGORY",
      ],
      [
        withServices({ mode: "ALA_CARTE", categories: [{ serviceCategoryId: "tent" }] }),
        409,
        "The service category Tent is disabled. Choose another.",
      ],
      [
        withServices({ mode: "PACKAGE_DRIVEN", categories: [lighting] }),
        409,
        incomplete("a package for Lighting"),
        "SERVICES_INCOMPLETE",
      ],
      [
        { serviceProviderIds: [], ...withServices({ mode: "ALA_CARTE", categories: [lighting] }) },
        409,
        incomplete("at least one vendor"),
        "SERVICES_INCOMPLETE",
      ],
      [add(documentPath(id, "missing.pdf")), 400, "Menu.pdf hasn't been uploaded. Add it again.", "DOCUMENT_NOT_UPLOADED"],
      [add(documentPath(id), " "), 400, "originalName is required."],
      [add(documentPath(id, "menu.txt")), 400, types],
      [add(documentPath(otherId)), 400, notOfEvent.error],
      [add(documentPath(id, "bill.pdf", "service-invoices")), 400, elsewhere],
      [add(proofPath), 400, isProof, "PAYMENT_PROOF"],
      [remove(documentPath(otherId)), 400, notOfEvent.error],
      [remove("documents/service-packages/gold.pdf"), 400, notOfEvent.error],
      [remove(`walk-ins/${id}/note.m4a`), 400, notOfEvent.error],
      [remove(`documents/${id}/../${otherId}/menu.pdf`), 400, "gcsPath is invalid."],
      [remove("call-recordings/incoming/a.mp3"), 400, "This file can't be changed."],
      [remove(documentPath(id, "bill.pdf", "service-invoices")), 400, elsewhere],
      [remove(documentPath(id, "note.m4a", "voice-notes")), 400, elsewhere],
      [remove(proofPath), 400, isProof, "PAYMENT_PROOF"],
    ] as [object, number, string, string?][]) {
      const response = await patch(token, id, { ...changes, ...fault });

      assertAnswer(response, status, code === undefined ? { error } : { error, code });
      assert.deepEqual(await readAll(id), before, error);
    }

    storage.failures.set("find", new Error("no"));
    assertAnswer(await patch(token, id, changes), 502, { error: "File storage could not be reached." });
    storage.failures.clear();
    assert.equal(storage.calls.includes("remove"), false);
    assert.deepEqual(await readAll(id), before);

    // The request itself was right.
    assertAnswer(await patch(token, id, changes), 200);
    assert.equal(storage.files.has(oldPath), false);
  });

  it("refuses to take off a vendor with payments, and saves nothing", async () => {
    const token = await authenticateAs("ADMIN");
    const { id, oldPath, changes } = await prepareFullChange();
    await addPaymentWithProof(id, oldPath);
    const before = await readAll(id);

    assertAnswer(await patch(token, id, { ...changes, documents: undefined }), 409, {
      error: "Lamps can't be taken off this event, because payments are recorded for them.",
    });
    assert.deepEqual(await readAll(id), before);
  });

  it("answers 404 to an unknown event and 400 without the time it was loaded", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();

    assertAnswer(await patch(token, "unknown", {}, start), 404, { error: "Event booking not found." });
    assertAnswer(await send("patch", `/event-bookings/${id}`, token, {}), 400, {
      error: "baseUpdatedAt must be a string.",
    });
    assertAnswer(await patch(token, id, {}, "yesterday"), 400, {
      error: "baseUpdatedAt must be a valid ISO-8601 datetime string.",
    });
  });

  it("is refused for a Viewer", async () => {
    const id = await createEvent();
    const before = await readAll(id);

    assertAnswer(await patch(await authenticateAs("VIEWER"), id, { details: { customerName: "Ananya Rao" } }), 403, {
      error: "You are not authorized to perform this action.",
    });
    assert.deepEqual(await readAll(id), before);
  });
});

describe("an event that was changed since it was loaded", () => {
  it("is not saved, and the same request twice changes nothing the second time", async () => {
    const token = await authenticateAs("ADMIN");
    const { id, changes } = await prepareFullChange();
    const base = await loadedAt(id);
    assertAnswer(await patch(token, id, changes, base), 200);
    const before = await readAll(id);

    assertAnswer(await patch(token, id, changes, base), 409, eventChanged);
    assertAnswer(await patch(token, id, { details: { customerName: "Someone" } }, base), 409, eventChanged);
    assert.deepEqual(await readAll(id), before);
  });

  it("keeps the change of the first of two people who save at the same moment", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    const base = await loadedAt(id);
    const details = [{ customerName: "Ananya Rao" }, { phoneNumber1: "9000000001" }];

    const responses = await Promise.all(details.map((each) => patch(token, id, { details: each }, base)));

    const saved = responses.findIndex(({ status }) => status === 200);
    assertAnswer(responses[saved]!, 200);
    assertAnswer(responses[1 - saved]!, 409, eventChanged);
    const { customerName, phoneNumber1 } = (await readAll(id)).event;
    assert.deepEqual(
      { customerName, phoneNumber1 },
      { customerName: "Priya Sharma", phoneNumber1: "9876543210", ...details[saved] },
    );
  });

  it("counts a follow-up that was done, or that an older app replaced", async () => {
    const token = await authenticateAs("MANAGER");
    const replace = async (id: string, followupId: string) => {
      await send("post", "/followups", token, { type: "BOOKING", eventBookingId: id, dueDate: "2030-01-20" });
      assertAnswer(await send("delete", `/followups/${followupId}`, token), 204);
    };

    for (const change of [
      async (_id: string, followupId: string) =>
        assertAnswer(await send("post", `/followups/${followupId}/done`, token), 200),
      replace,
    ]) {
      const id = await createEvent();
      const followupId = await createFollowup(id, "2030-01-05");
      const base = await loadedAt(id);
      await change(id, followupId);
      const before = await readAll(id);

      assertAnswer(await patch(token, id, { nextFollowupDate: "2030-01-12" }, base), 409, eventChanged);
      assert.deepEqual(await readAll(id), before);
    }
  });

  it("counts an amount that was agreed with a vendor, so the page before it can't take the vendor off", async () => {
    const token = await authenticateAs("MANAGER");
    await createCatalogue();
    const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
    const base = await loadedAt(id);
    const serviceId = (await readAll(id)).event.services[0]!.id;
    const amounts = { contractedAmount: "500000.00", grossCommission: "50000.00" };
    assertAnswer(await send("patch", `/services/${serviceId}`, token, amounts), 200);
    const before = await readAll(id);

    assertAnswer(await patch(token, id, { serviceProviderIds: [] }, base), 409, eventChanged);
    assert.deepEqual(await readAll(id), before);
  });
});

describe("the booking start and end", () => {
  const save = {
    PATCH: (token: string, id: string, times: object) =>
      patch(token, id, { details: { customerName: "Ananya Rao", ...times } }),
    PUT: (token: string, id: string, times: object) => put(token, id, { customerName: "Ananya Rao", ...times }),
  };

  for (const [method, request] of Object.entries(save)) {
    it(`can't be changed by a Manager with ${method}, who can send the stored ones back`, async () => {
      const token = await authenticateAs("MANAGER", "VIEWER");
      const id = await createEvent();
      const before = await readAll(id);

      for (const times of [
        { bookingStart: "2027-04-20T09:00:00.000Z", bookingEnd: end },
        { bookingStart: start, bookingEnd: "2027-04-20T12:00:00.001Z" },
      ]) {
        assertAnswer(await request(token, id, times), 403, onlyAdmin);
        assert.deepEqual(await readAll(id), before);
      }

      // The same times, one of them written for India.
      assertAnswer(await request(token, id, { bookingStart: "2027-04-20T15:30:00+05:30", bookingEnd: end }), 200);
      const { event } = await readAll(id);
      assert.deepEqual(
        [event.customerName, event.bookingStart, event.bookingEnd],
        ["Ananya Rao", before.event.bookingStart, before.event.bookingEnd],
      );
    });

    for (const roles of [["ADMIN"], ["ADMIN", "MANAGER"]] satisfies StaffRole[][]) {
      it(`can be changed with ${method} by someone who is ${roles.join(" and ")}`, async () => {
        const id = await createEvent();

        assertAnswer(
          await request(await authenticateAs(...roles), id, { bookingStart: "2027-04-19T10:00:00.000Z", bookingEnd: end }),
          200,
        );
        assert.equal((await readAll(id)).event.bookingStart.toISOString(), "2027-04-19T10:00:00.000Z");
      });
    }

    it(`must be in order with ${method} only when one of them changes`, async () => {
      const token = await authenticateAs("ADMIN");
      const id = await createEvent();
      await prisma.eventBooking.update({ where: { id }, data: { bookingEnd: new Date(start) } });

      assertAnswer(await request(token, id, { bookingStart: start, bookingEnd: start }), 200);
      const before = await readAll(id);

      // Compared with the stored start or end when only one is sent.
      for (const times of [{ bookingEnd: "2027-04-20T09:00:00.000Z" }, { bookingStart: end }]) {
        assertAnswer(await request(token, id, times), 400, endBeforeStart);
        assert.deepEqual(await readAll(id), before);
      }

      // Who may change them comes first.
      assertAnswer(await request(await authenticateAs("MANAGER"), id, { bookingStart: end }), 403, onlyAdmin);
      assertAnswer(await request(token, id, { bookingEnd: end }), 200);
    });
  }

});

describe("the services of an event", () => {
  it("can be chosen in the request that books it", async () => {
    const token = await authenticateAs("MANAGER");
    await createCatalogue();
    const id = await createEvent();
    const details = { eventStatusId: await createStatus("CONFIRMED") };

    assertAnswer(await patch(token, id, { details }), 409, {
      error: "Choose at least one service category before booking this event.",
      code: "SERVICES_INCOMPLETE",
    });
    assertAnswer(
      await patch(token, id, {
        details,
        serviceProviderIds: ["lamps"],
        serviceConfiguration: { mode: "ALA_CARTE", categories: [{ serviceCategoryId: "lighting" }] },
      }),
      200,
    );
    assert.equal((await readAll(id)).event.eventStatusId, details.eventStatusId);
  });

  it("can be taken from a booked event only when they were never complete", async () => {
    const token = await authenticateAs("MANAGER");
    const nothing = { serviceConfiguration: { mode: null, categories: [] } };
    const incompleteId = await createEvent("CONFIRMED");
    const completeId = await createEvent("CONFIRMED");
    await bookable(completeId);

    assertAnswer(await patch(token, incompleteId, { details: { customerName: "Ananya Rao" }, ...nothing }), 200);
    assertAnswer(await patch(token, completeId, nothing), 409, {
      error: "Choose at least one service category before booking this event.",
      code: "SERVICES_INCOMPLETE",
    });
  });
});

describe("the next follow-up", () => {
  const rename = { details: { customerName: "Ananya Rao" } };

  for (const [type, hasNext] of [
    ["PURSUIT", true],
    ["CONFIRMED", true],
    ["CLOSED", false],
    ["CANCELLED", false],
    ["CLOSED_LOST", false],
  ] as const) {
    it(`is ${hasNext ? "" : "not "}created with the suggested date for a ${type} event that has none`, async () => {
      const token = await authenticateAs("MANAGER");
      const id = await createEvent(type);
      const today = dayAfter(Date.now(), 0);

      assertAnswer(await patch(token, id, rename), 200);
      assert.deepEqual(await readFollowups(id), hasNext ? [`1 ${today}`] : []);
    });
  }

  it("follows the status that the event gets", async () => {
    const token = await authenticateAs("MANAGER");
    const lostId = await createEvent();

    assertAnswer(await patch(token, lostId, { details: { eventStatusId: await createStatus("CLOSED_LOST") } }), 200);
    assert.deepEqual(await readFollowups(lostId), []);
  });

  it("is created when the status is changed alone to one that needs it, and isn't doubled", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent("CLOSED_LOST");
    await createFollowup(id, "2030-01-02", { number: 1, completedAt: new Date() });
    const changeStatus = async (type: EventStatusType) =>
      assertAnswer(
        await send("patch", `/event-bookings/${id}/status`, token, { eventStatusId: await createStatus(type) }),
        200,
      );

    await changeStatus("PURSUIT");
    assert.deepEqual(await readFollowups(id), ["1 2030-01-02 done", "2 2030-01-05"]);

    await bookable(id);
    await changeStatus("CONFIRMED");
    assert.deepEqual(await readFollowups(id), ["1 2030-01-02 done", "2 2030-01-05"]);
  });

  it("is left to the app that changes the status with PUT", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent("CLOSED_LOST");
    await createFollowup(id, "2030-01-02", { number: 1, completedAt: new Date() });

    assertAnswer(await put(token, id, { eventStatusId: await createStatus("PURSUIT") }), 200);
    assert.deepEqual(await readFollowups(id), ["1 2030-01-02 done"]);
  });

  it("gets the date that was chosen, stored or not, and counts from the done ones", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    await createFollowup(id, "2030-01-02", { completedAt: new Date() });

    for (const nextFollowupDate of ["2030-01-12", "2030-01-10"]) {
      assertAnswer(await patch(token, id, { nextFollowupDate }), 200);
      assert.deepEqual(await readFollowups(id), ["null 2030-01-02 done", `2 ${nextFollowupDate}`]);
    }

    assertAnswer(await patch(token, id, rename), 200);
    assert.deepEqual(await readFollowups(id), ["null 2030-01-02 done", "2 2030-01-10"]);
  });
});

describe("the documents of an event", () => {
  it("are listed as soon as a draft is saved, and not before", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    const [draft, older] = [documentPath(id), documentPath(id, "older.docx", "files")];
    storage.add(draft, { labels: { state: "draft" } });
    storage.add(older);
    assert.deepEqual(await listDocuments(id), [older]);

    assertAnswer(
      await patch(token, id, { documents: { add: [draft, draft].map((gcsPath) => ({ gcsPath, originalName: "M" })) } }),
      200,
    );
    assert.deepEqual(await listDocuments(id), [older, draft].sort());

    // An app that registered it already, or that asks again after it loaded the event again.
    assertAnswer(await patch(token, id, { documents: { add: [{ gcsPath: draft, originalName: "Other" }] } }), 200);
    assert.deepEqual((await readAll(id)).files.map(({ originalName }) => originalName), ["M"]);
  });

  it("stay away once they are removed, also without a row and when deleting the object fails", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    // As older apps named them.
    const paths = [`documents/${id}/Older menu (పెళ్లి).PDF`, `documents/${id}/notes`];
    paths.forEach((path) => storage.add(path));
    storage.failures.set("remove", new Error("no"));
    assert.equal((await listDocuments(id)).length, 2);

    assertAnswer(await patch(token, id, { documents: { removePaths: paths } }), 200);

    assert.equal(storage.files.size, 2);
    assert.equal(logError.mock.callCount(), 2);
    assert.deepEqual(await listDocuments(id), []);
    const { files } = await readAll(id);
    assert.deepEqual(files.map(({ extension }) => extension).sort(), ["", "pdf"]);

    // Removed again by a page that still showed them. The time stays, and the objects go.
    storage.failures.clear();
    assertAnswer(await patch(token, id, { documents: { removePaths: paths } }), 200);
    assert.deepEqual((await readAll(id)).files.map(({ removedAt }) => removedAt), files.map(({ removedAt }) => removedAt));
    assert.equal(storage.files.size, 0);
  });

  it("don't come back when they are added again after they were removed", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    const gcsPath = documentPath(id);
    storage.add(gcsPath);
    assertAnswer(await patch(token, id, { documents: { removePaths: [gcsPath] } }), 200);
    storage.add(gcsPath);

    assertAnswer(await patch(token, id, { documents: { add: [{ gcsPath, originalName: "Menu.pdf" }] } }), 409, {
      error: "Menu.pdf was removed from this event. Add it again.",
      code: "DOCUMENT_REMOVED",
    });
    assert.deepEqual(await listDocuments(id), []);
  });

  it("come back when they are uploaded and registered again, and can then be the proof of a payment", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered("proof.jpg", "payment-proofs");
    const { body: first } = await register("Receipt.jpg");
    assertAnswer(await patch(token, id, { documents: { removePaths: [gcsPath] } }), 200);
    storage.add(gcsPath);
    // Someone else opens the file at the same moment.
    storage.beforeSetLabels = () => {
      storage.beforeSetLabels = () => undefined;
      storage.change(gcsPath, {});
    };

    const again = await register("Receipt 2.jpg");

    assertAnswer(again, 200, {
      file: { ...first.file, originalName: "Receipt 2.jpg", updatedAt: again.body.file.updatedAt },
    });
    assert.deepEqual(await listDocuments(id), [gcsPath]);
    const { id: serviceId } = await prisma.service.findFirstOrThrow();
    assertAnswer(
      await send("post", "/payments", token, {
        mode: "UPI",
        amount: "100",
        date: "2026-04-12",
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
        serviceId,
        paymentProofFileId: first.file.id,
      }),
      201,
    );
  });

  for (const [change, storeAgain] of [
    ["uploaded and registered", (gcsPath: string) => storage.add(gcsPath, { generation: "2" })],
    ["registered", () => undefined],
  ] as const) {
    it(`stay when they are ${change} again before the old file is deleted`, async (context) => {
      context.mock.method(console, "error", () => undefined);
      const token = await authenticateAs("MANAGER");
      const { id, gcsPath, register } = await prepareRegistered();
      await register("Menu.pdf");
      let again: Response | undefined;
      storage.beforeRemove = async () => {
        storeAgain(gcsPath);
        again = await register("Menu.pdf");
      };

      assertAnswer(await patch(token, id, { documents: { removePaths: [gcsPath] } }), 200);

      assertAnswer(again!, 200);
      assert.deepEqual(await listDocuments(id), [gcsPath]);
    });
  }

  it("stay away when they are registered again without their file", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    await register("Menu.pdf");
    assertAnswer(await patch(token, id, { documents: { removePaths: [gcsPath] } }), 200);
    const before = await readAll(id);

    assertAnswer(await register("Menu.pdf"), 404, { error: "This file isn't stored any more. Upload it again." });
    assert.deepEqual(await readAll(id), before);

    storage.add(gcsPath);
    assertAnswer(await register("Menu.pdf"), 200);
    assert.deepEqual(await listDocuments(id), [gcsPath]);
  });

  it("include a proof, which can go once no payment uses it", async () => {
    const token = await authenticateAs("MANAGER");
    await createCatalogue();
    const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
    const gcsPath = documentPath(id, "proof.jpg", "payment-proofs");
    storage.add(gcsPath);
    await prisma.file.create({ data: { gcsPath, extension: "jpg", eventBookingId: id } });
    await addPaymentWithProof(id, gcsPath, new Date());

    assertAnswer(await patch(token, id, { documents: { removePaths: [gcsPath] } }), 200);
    assert.deepEqual(await listDocuments(id), []);
  });

  it("keep a proof whose payment is still being saved", async () => {
    const token = await authenticateAs("MANAGER");
    await createCatalogue();
    const id = await createEvent("PURSUIT", { vendorIds: ["lamps"] });
    const gcsPath = documentPath(id, "proof.jpg", "payment-proofs");
    storage.add(gcsPath);
    const file = await prisma.file.create({ data: { gcsPath, extension: "jpg", eventBookingId: id } });
    const service = await prisma.service.findFirstOrThrow();
    let pending: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          mode: "UPI",
          amount: "100",
          date: new Date("2026-04-12"),
          serviceId: service.id,
          paymentProofFileId: file.id,
        },
      });
      pending = patch(token, id, { documents: { removePaths: [gcsPath] } });
      await waitForBlockedStatement('SELECT "id" FROM "File"');
    });

    assertAnswer(await pending!, 400, {
      error: "This file is the proof of a payment, so it can't be changed here.",
      code: "PAYMENT_PROOF",
    });
    assert.deepEqual(await listDocuments(id), [gcsPath]);
  });

  const deleteUnsaved = (token: string, gcsPath: string) =>
    send("post", "/stored-files/deletions", token, { gcsPath, onlyIfUnsaved: true });

  it("aren't saved when the clean-up of unsaved uploads deletes the file at the same moment", async () => {
    const token = await authenticateAs("MANAGER");
    const id = await createEvent();
    const gcsPath = documentPath(id);
    storage.add(gcsPath, { labels: { state: "draft" } });
    let pending: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventBooking" WHERE "id" = ${id} FOR NO KEY UPDATE`;
      // It has seen the file by the time it waits for the event.
      pending = patch(token, id, { documents: { add: [{ gcsPath, originalName: "Menu.pdf" }] } });
      await waitForBlockedStatement('SELECT "eventStatusId"');
      assertAnswer(await deleteUnsaved(token, gcsPath), 204);
    });

    assertAnswer(await pending!, 409, {
      error: "Menu.pdf was removed from this event. Add it again.",
      code: "DOCUMENT_REMOVED",
    });
    assert.equal(storage.files.size, 0);
    assert.equal(await prisma.file.count({ where: { removedAt: null } }), 0);
  });

  it("keep a file that the clean-up of unsaved uploads meets while it is being saved", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath: otherPath, register } = await prepareRegistered("old.pdf");
    await register("Old.pdf");
    const gcsPath = documentPath(id);
    storage.add(gcsPath, { labels: { state: "draft" } });
    let saving: Promise<Response> | undefined;
    let deleting: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "File" WHERE "gcsPath" = ${otherPath} FOR UPDATE`;
      saving = patch(token, id, {
        documents: { add: [{ gcsPath, originalName: "Menu.pdf" }], removePaths: [otherPath] },
      });
      // The new document has its row by then, but nobody else can see it yet.
      await waitForBlockedStatement('SELECT "id" FROM "File"');
      deleting = deleteUnsaved(token, gcsPath);
      await waitForBlockedStatement("INSERT");
    });

    assertAnswer(await saving!, 200);
    assertAnswer(await deleting!, 204);
    assert.deepEqual(await listDocuments(id), [gcsPath]);
  });

  it("keep a file that an older app registers just before the clean-up of unsaved uploads deletes it", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    let registered: Response | undefined;
    storage.beforeRemove = async () => {
      registered = await register("Menu.pdf");
    };

    assertAnswer(await deleteUnsaved(token, gcsPath), 204);

    assertAnswer(registered!, 200);
    assert.deepEqual(await listDocuments(id), [gcsPath]);
  });

  it("keep the proof of a payment when an older app registers another file and then deletes the proof", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered("new.jpg", "payment-proofs");
    const proof = documentPath(id, "old.jpg", "payment-proofs");
    storage.add(proof);
    await prisma.file.create({ data: { gcsPath: proof, extension: "jpg", eventBookingId: id } });
    await addPaymentWithProof(id, proof);
    assertAnswer(await register("Receipt.jpg"), 201);
    const before = await readAll(id);

    assertAnswer(await send("post", "/stored-files/deletions", token, { gcsPath: proof }), 204);

    assert.deepEqual(await readAll(id), before);
    assert.deepEqual(await listDocuments(id), [gcsPath, proof].sort());
  });

  for (const hasRecord of [true, false]) {
    const record = hasRecord ? "with" : "without";

    it(`${record} a record stay when they are registered again before POST /stored-files/deletions deletes the file`, async () => {
      const token = await authenticateAs("MANAGER");
      const { id, gcsPath, register } = await prepareRegistered();
      let again: Response | undefined;
      storage.beforeRemove = async () => {
        again = await register("Menu.pdf");
      };

      if (hasRecord) {
        await register("Menu.pdf");
      }

      assertAnswer(await send("post", "/stored-files/deletions", token, { gcsPath }), 204);

      assertAnswer(again!, 200);
      assert.deepEqual(await listDocuments(id), [gcsPath]);
      assert.equal(await prisma.file.count({ where: { gcsPath, removedAt: null } }), 1);
    });

    for (const operation of ["find", "remove"] as const) {
      it(`${record} a record count as removed when ${operation} fails in POST /stored-files/deletions`, async (context) => {
        context.mock.method(console, "error", () => undefined);
        const token = await authenticateAs("MANAGER");
        const { id, gcsPath, register } = await prepareRegistered();
        storage.failures.set(operation, new Error("no"));

        if (hasRecord) {
          await register("Menu.pdf");
        }

        assertAnswer(await send("post", "/stored-files/deletions", token, { gcsPath }), 502, {
          error: "File storage could not be reached.",
        });
        assert.deepEqual([...storage.files.keys()], [gcsPath]);
        assert.deepEqual(await listDocuments(id), []);

        storage.failures.clear();
        assertAnswer(await send("post", "/stored-files/deletions", token, { gcsPath }), 204);
        assert.equal(storage.files.size, 0);
      });
    }
  }
});

describe("the names of an event's documents", () => {
  const rename = (...names: [gcsPath: string, originalName: unknown][]) => ({
    documents: { rename: names.map(([gcsPath, originalName]) => ({ gcsPath, originalName })) },
  });

  it("can be changed, also of a document without a record or a name", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath: registered, register } = await prepareRegistered();
    await register("Menu.pdf");
    const unregistered = documentPath(id, "photo.jpg", "images");
    storage.add(unregistered, { labels: { originalName: "IMG_1.JPG", serviceId: "service-1" } });
    // As older apps named them.
    const unnamed = `documents/${id}/notes`;
    storage.add(unnamed);
    const unchanged = documentPath(id, "plan.pdf");
    storage.add(unchanged, { labels: { originalName: "Plan.pdf" } });
    const { files: before } = await readAll(id);

    assertAnswer(
      await patch(
        token,
        id,
        rename([registered, "  పెళ్లి menu.PDF "], [unregistered, "Stage.jpg"], [unnamed, "Notes of the visit"]),
      ),
      200,
    );

    assert.deepEqual(await readDocumentNames(id), {
      [registered]: "పెళ్లి menu.PDF",
      [unregistered]: "Stage.jpg",
      [unnamed]: "Notes of the visit",
      [unchanged]: "Plan.pdf",
    });
    const { files } = await readAll(id);
    assert.deepEqual(
      files.map(({ gcsPath, extension, eventBookingId, removedAt }) => [gcsPath, extension, eventBookingId, removedAt]),
      [
        [unregistered, "jpg", id, null],
        [unnamed, "", id, null],
        [registered, "pdf", id, null],
      ],
    );
    assert.equal(files.find(({ gcsPath }) => gcsPath === registered)!.id, before[0]!.id);
    // The other labels stay.
    const photo = (await readDocumentList(id)).find(({ gcsPath }) => gcsPath === unregistered);
    assert.equal(photo!.labels.serviceId, "service-1");
  });

  it("keep their last name when they are changed again", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    await register("Menu.pdf");

    for (const name of ["Lunch.pdf", "Dinner.pdf"]) {
      assertAnswer(await patch(token, id, rename([gcsPath, name])), 200);
      assert.deepEqual(await readDocumentNames(id), { [gcsPath]: name });
    }
  });

  it("stay when any of the changes is refused", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    await register("Menu.pdf");
    const otherId = await createEvent();
    const photo = documentPath(id, "photo.jpg", "images");
    storage.add(photo, { labels: { originalName: "Stage.jpg" } });
    const proof = documentPath(id, "proof.jpg", "payment-proofs");
    storage.add(proof);
    await prisma.file.create({ data: { gcsPath: proof, extension: "jpg", eventBookingId: id } });
    await addPaymentWithProof(id, proof);
    const fromOther = documentPath(id, "other.pdf");
    storage.add(fromOther);
    await prisma.file.create({ data: { gcsPath: fromOther, extension: "pdf", eventBookingId: otherId } });
    const before = await readAll(id);
    const elsewhere = "Vendor invoices and voice notes can't be changed here.";
    const extensionChanged = (name: string) => `The new name of ${name} must keep its file extension.`;
    const repeated = "Each document can be changed only once.";

    for (const [changes, error, code] of [
      [rename([gcsPath, undefined]), "originalName must be a string."],
      [rename([gcsPath, " "]), "originalName is required."],
      [rename([gcsPath, "a\nb.pdf"]), "originalName must not contain control characters."],
      [rename([photo, "Front.jpg"], [gcsPath, "Menu.docx"]), extensionChanged("Menu.pdf")],
      [rename([gcsPath, "Menu"]), extensionChanged("Menu.pdf")],
      [rename([gcsPath, ".pdf"]), extensionChanged("Menu.pdf")],
      [rename([photo, "Stage.png"]), extensionChanged("Stage.jpg")],
      [rename([gcsPath, "Lunch.pdf"], [gcsPath, "Dinner.pdf"]), repeated],
      [{ documents: { ...rename([gcsPath, "Lunch.pdf"]).documents, removePaths: [gcsPath] } }, repeated],
      [{ documents: { rename: "Lunch.pdf" } }, "rename must be an array."],
      [{ documents: { rename: ["Lunch.pdf"] } }, "rename[0] must be an object."],
      [
        rename(...Array.from({ length: 101 }, (): [string, string] => [gcsPath, "Lunch.pdf"])),
        "At most 100 changes can be saved at once.",
      ],
      [rename([documentPath(otherId), "Lunch.pdf"]), notOfEvent.error],
      [rename([fromOther, "Lunch.pdf"]), notOfEvent.error],
      [rename(["call-recordings/incoming/a.mp3", "b.mp3"]), "This file can't be changed."],
      [rename([documentPath(id, "bill.pdf", "service-invoices"), "Bill 2.pdf"]), elsewhere],
      [rename([documentPath(id, "note.m4a", "voice-notes"), "Note 2.m4a"]), elsewhere],
      [
        rename([proof, "Receipt.jpg"]),
        "This file is the proof of a payment, so it can't be changed here.",
        "PAYMENT_PROOF",
      ],
    ] as [object, string, string?][]) {
      const response = await patch(token, id, { details: { customerName: "Ananya Rao" }, ...changes });

      assertAnswer(response, 400, code === undefined ? { error } : { error, code });
      assert.deepEqual(await readAll(id), before, error);
    }
  });

  it("aren't changed by someone who loaded the event before its last change, or by a Viewer", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    await register("Menu.pdf");
    const base = await loadedAt(id);
    assertAnswer(await patch(token, id, rename([gcsPath, "Lunch.pdf"]), base), 200);

    assertAnswer(await patch(token, id, rename([gcsPath, "Dinner.pdf"]), base), 409, eventChanged);
    assertAnswer(await patch(await authenticateAs("VIEWER"), id, rename([gcsPath, "Dinner.pdf"])), 403);
    assert.deepEqual(await readDocumentNames(id), { [gcsPath]: "Lunch.pdf" });
  });

  it("are left alone when the event doesn't have the document, as when it is removed again", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath: removed, register } = await prepareRegistered();
    await register("Menu.pdf");
    assertAnswer(await patch(token, id, { documents: { removePaths: [removed] } }), 200);
    const draft = documentPath(id, "draft.pdf");
    storage.add(draft, { labels: { state: "draft", originalName: "Draft.pdf" } });
    const { files: before } = await readAll(id);

    assertAnswer(
      await patch(
        token,
        id,
        rename([removed, "Lunch.pdf"], [draft, "Lunch.pdf"], [documentPath(id, "never-stored.pdf"), "Lunch.pdf"]),
      ),
      200,
    );

    assert.deepEqual((await readAll(id)).files, before);
    assert.deepEqual(await listDocuments(id), []);
  });

  it("don't bring back a document that is deleted at the same moment", async () => {
    const token = await authenticateAs("MANAGER");
    const { id, gcsPath, register } = await prepareRegistered();
    await register("Menu.pdf");
    let pending: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventBooking" WHERE "id" = ${id} FOR NO KEY UPDATE`;
      // It has seen the file by the time it waits for the event.
      pending = patch(token, id, rename([gcsPath, "Lunch.pdf"]));
      await waitForBlockedStatement('SELECT "eventStatusId"');
      assertAnswer(await send("post", "/stored-files/deletions", token, { gcsPath }), 204);
    });

    assertAnswer(await pending!, 200);
    assert.deepEqual(await listDocuments(id), []);
    assert.equal(await prisma.file.count({ where: { removedAt: null } }), 0);
  });
});
