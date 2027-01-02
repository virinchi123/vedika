import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CustomerInteractionType,
  EventBookingMode,
} from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { withOldLinks } from "./old-call-links.js";

const customerInteractionTableExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'CustomerInteraction'
    ) AS "exists"
  `;

  return result[0]?.exists ?? false;
})();

const createEventBookingReferences = async () => {
  const eventStatus = await prisma.eventStatus.create({
    data: {
      name: `Event Status ${crypto.randomUUID()}`,
    },
  });
  const eventType = await prisma.eventType.create({
    data: {
      name: `Event Type ${crypto.randomUUID()}`,
    },
  });

  return {
    eventStatus,
    eventType,
  };
};

const createEventBookingRecord = async (
  references: Awaited<ReturnType<typeof createEventBookingReferences>>,
) => {
  return prisma.eventBooking.create({
    data: {
      mode: EventBookingMode.PHONE_IN,
      eventStatusId: references.eventStatus.id,
      eventTypeId: references.eventType.id,
      bookingStart: new Date("2026-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
      muhurat: new Date("2026-04-20T09:30:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
      phoneNumber2: null,
      phoneNumber3: null,
      referredBy: null,
      serviceProviders: {
        connect: [],
      },
    },
  });
};

type VoiceNotePayload = {
  gcsPath: string;
  extension: string;
  originalName: string | null;
};

type CustomerInteractionPayloadOverrides = Partial<{
  interactionType: CustomerInteractionType | string;
  occurredAt: string;
  eventBookingIds: string[];
  voiceNote: VoiceNotePayload | null;
  clearVoiceNote: boolean;
}>;

const buildVoiceNotePayload = (
  overrides: Partial<{
    gcsPath: string;
    extension: string;
    originalName: string | null;
  }> = {},
) => {
  return {
    gcsPath: `voice-notes/${crypto.randomUUID()}.m4a`,
    extension: "m4a",
    originalName: "walk-in-note.m4a",
    ...overrides,
  };
};

const buildIgnoreCustomerInteractionPayload = (
  ignored: boolean | unknown = true,
) => ({
  ignored,
});

const buildReplaceEventBookingsPayload = (
  eventBookingIds: string[] | unknown = [],
) => ({
  eventBookingIds,
});

const buildCustomerInteractionPayload = (
  overrides: CustomerInteractionPayloadOverrides = {},
) => {
  return {
    interactionType: CustomerInteractionType.PHONE_IN,
    occurredAt: "2026-04-19T11:15:00.000Z",
    eventBookingIds: undefined,
    ...overrides,
  };
};

const createFileRecord = async ({
  gcsPath = `voice-notes/${crypto.randomUUID()}.m4a`,
  extension = "m4a",
  originalName = "walk-in-note.m4a",
}: Partial<{
  gcsPath: string;
  extension: string;
  originalName: string | null;
}> = {}) => {
  return prisma.file.create({
    data: {
      gcsPath,
      extension,
      originalName,
    },
  });
};

const createVoiceNoteRecord = async (
  customerInteractionId: string,
  fileOverrides: Partial<{
    gcsPath: string;
    extension: string;
    originalName: string | null;
  }> = {},
) => {
  const file = await createFileRecord(fileOverrides);
  const voiceNote = await prisma.voiceNote.create({
    data: {
      customerInteractionId,
      fileId: file.id,
    },
  });

  return {
    file,
    voiceNote,
  };
};

const createCustomerInteractionRecord = async (
  overrides: Partial<{
  interactionType: CustomerInteractionType;
  occurredAt: string;
  createdAt: string;
  ignoredOn: Date | null;
  eventBookingIds: string[];
  voiceNote: Partial<{
    gcsPath: string;
    extension: string;
    originalName: string | null;
  }>;
}> = {},
) => {
  const {
    interactionType = CustomerInteractionType.PHONE_IN,
    createdAt = "2026-04-19T11:15:00.000Z",
    ignoredOn = null,
    eventBookingIds = [],
    voiceNote,
  } = overrides;
  const occurredAt = overrides.occurredAt ?? createdAt;

  const customerInteraction = await prisma.customerInteraction.create({
    data: {
      interactionType,
      occurredAt: new Date(occurredAt),
      createdAt: new Date(createdAt),
      ignoredOn,
      eventBookings: {
        connect: eventBookingIds.map((id) => ({ id })),
      },
    },
  });

  if (voiceNote !== undefined) {
    await createVoiceNoteRecord(customerInteraction.id, voiceNote);
  }

  return customerInteraction;
};

setupIntegrationTestLifecycle();

describe("customer interaction routes", { skip: !customerInteractionTableExists }, () => {
  it("gets a customer interaction by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
    const customerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      occurredAt: "2026-04-22T08:00:00.000Z",
      eventBookingIds: [eventBooking.id],
    });
    const { voiceNote } = await createVoiceNoteRecord(customerInteraction.id);

    const response = await api
      .get(`/customer-interactions/${customerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.id, customerInteraction.id);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.MISSED_CALL,
    );
    assert.equal(
      response.body.customerInteraction.occurredAt,
      "2026-04-22T08:00:00.000Z",
    );
    assert.equal(response.body.customerInteraction.ignoredOn, null);
    assert.equal(response.body.customerInteraction.gcsPath, null);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
  });

  it("answers a voice note's path in voiceNoteGcsPath, and a call recording's in gcsPath with its length", async () => {
    const accessToken = await registerAndAuthenticate();
    const walkIn = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
    });
    const { voiceNote, file: voiceNoteFile } = await createVoiceNoteRecord(walkIn.id, {
      gcsPath: `walk-ins/${crypto.randomUUID()}/${crypto.randomUUID()}.m4a`,
    });
    const call = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-12T10:00:00.000Z",
    });
    const callRecording = await createFileRecord({
      gcsPath: "call-recordings/incoming/2026/04/12/recording.mp3",
      extension: "mp3",
      originalName: "recording.mp3",
    });
    await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        callerNumber: "9000000001",
        receiverNumber: "9111111111",
        occurredAt: new Date("2026-04-12T10:00:00.000Z"),
        durationMs: 75_250,
        customerInteractionId: call.id,
        fileId: callRecording.id,
      },
    });

    const [listResponse, walkInResponse, callResponse] = await Promise.all(
      ["", `/${walkIn.id}`, `/${call.id}`].map((path) =>
        api
          .get(`/customer-interactions${path}`)
          .set("Authorization", `Bearer ${accessToken}`),
      ),
    );

    const readPaths = ({
      id,
      gcsPath,
      voiceNoteId,
      voiceNoteGcsPath,
      recordingDurationMs,
    }: Record<string, unknown>) => ({ id, gcsPath, voiceNoteId, voiceNoteGcsPath, recordingDurationMs });
    const expectedWalkIn = {
      id: walkIn.id,
      gcsPath: null,
      voiceNoteId: voiceNote.id,
      voiceNoteGcsPath: voiceNoteFile.gcsPath,
      recordingDurationMs: null,
    };
    const expectedCall = {
      id: call.id,
      gcsPath: callRecording.gcsPath,
      voiceNoteId: null,
      voiceNoteGcsPath: null,
      recordingDurationMs: 75_250,
    };

    assert.deepEqual(readPaths(walkInResponse.body.customerInteraction), expectedWalkIn);
    assert.deepEqual(readPaths(callResponse.body.customerInteraction), expectedCall);
    assert.deepEqual(listResponse.body.customerInteractions.map(readPaths), [
      expectedCall,
      expectedWalkIn,
    ]);
  });

  it("answers the numbers of a call, and null without a call record", async () => {
    const accessToken = await registerAndAuthenticate();
    const withoutCallRecord = await createCustomerInteractionRecord({ createdAt: "2026-04-11T10:00:00.000Z" });
    const call = await createCustomerInteractionRecord({ createdAt: "2026-04-12T10:00:00.000Z" });
    await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        callerNumber: "9000000001",
        receiverNumber: "9111111111",
        occurredAt: call.occurredAt,
        customerInteractionId: call.id,
      },
    });

    const [listResponse, callResponse] = await Promise.all(
      ["", `/${call.id}`].map((path) =>
        api.get(`/customer-interactions${path}`).set("Authorization", `Bearer ${accessToken}`),
      ),
    );

    const readNumbers = ({ id, callerNumber, receiverNumber }: Record<string, unknown>) => [
      id,
      callerNumber,
      receiverNumber,
    ];
    const expectedCall = [call.id, "9000000001", "9111111111"];

    assert.deepEqual(readNumbers(callResponse.body.customerInteraction), expectedCall);
    assert.deepEqual(listResponse.body.customerInteractions.map(readNumbers), [
      expectedCall,
      [withoutCallRecord.id, null, null],
    ]);
  });

  it("returns not found when getting an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get(`/customer-interactions/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });

  it("lists customer interactions with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    const oldestCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
    });
    const newestCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
    });
    const callRecording = await createFileRecord({
      gcsPath: "call-recordings/incoming/2026/04/12/recording.mp3",
      extension: "mp3",
      originalName: "recording.mp3",
    });
    await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        callerNumber: "9000000001",
        receiverNumber: "9111111111",
        occurredAt: new Date("2026-04-12T10:00:00.000Z"),
        customerInteractionId: newestCustomerInteraction.id,
        fileId: callRecording.id,
      },
    });

    const response = await api
      .get("/customer-interactions")
      .query({
        limit: "2",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.customerInteractions.map(
        (customerInteraction: { interactionType: CustomerInteractionType }) =>
          customerInteraction.interactionType,
      ),
      [CustomerInteractionType.MISSED_CALL, CustomerInteractionType.PHONE_IN],
    );
    assert.equal(response.body.customerInteractions[0].id, newestCustomerInteraction.id);
    assert.notEqual(response.body.customerInteractions[0].id, oldestCustomerInteraction.id);
    assert.equal(response.body.pageInfo.limit, 2);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
    assert.equal(response.body.customerInteractions[0].ignoredOn, null);
    assert.equal(response.body.customerInteractions[0].gcsPath, callRecording.gcsPath);
    assert.equal(response.body.customerInteractions[0].voiceNoteId, null);
    assert.deepEqual(response.body.customerInteractions[0].eventBookingIds, []);
    assert.equal(response.body.customerInteractions[1].gcsPath, null);
  });

  it("lists the next page when a cursor is provided", async () => {
    const accessToken = await registerAndAuthenticate();
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
    });

    const firstPageResponse = await api
      .get("/customer-interactions")
      .query({
        limit: "1",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstPageResponse.status, 200);
    assert.ok(typeof firstPageResponse.body.pageInfo.nextCursor === "string");

    const response = await api
      .get("/customer-interactions")
      .query({
        limit: "1",
        cursor: firstPageResponse.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.customerInteractions.map(
        (customerInteraction: { interactionType: CustomerInteractionType }) =>
          customerInteraction.interactionType,
      ),
      [CustomerInteractionType.PHONE_IN],
    );
    assert.equal(response.body.pageInfo.limit, 1);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
  });

  it("filters customer interactions by inclusive Asia/Kolkata occurred-at dates alongside existing filters and cursors", async () => {
    const accessToken = await registerAndAuthenticate();
    const targetReferences = await createEventBookingReferences();
    const otherReferences = await createEventBookingReferences();
    const targetEventBooking = await createEventBookingRecord(targetReferences);
    const otherEventBooking = await createEventBookingRecord(otherReferences);
    const beforeRange = await createCustomerInteractionRecord({
      occurredAt: "2026-07-19T18:29:59.999Z",
      eventBookingIds: [targetEventBooking.id],
    });
    const rangeStart = await createCustomerInteractionRecord({
      occurredAt: "2026-07-19T18:30:00.000Z",
      eventBookingIds: [targetEventBooking.id],
    });
    const rangeMiddle = await createCustomerInteractionRecord({
      occurredAt: "2026-07-20T12:00:00.000Z",
      eventBookingIds: [targetEventBooking.id],
    });
    await createCustomerInteractionRecord({
      occurredAt: "2026-07-20T18:29:59.999Z",
      eventBookingIds: [otherEventBooking.id],
    });
    const afterRange = await createCustomerInteractionRecord({
      occurredAt: "2026-07-20T18:30:00.000Z",
      eventBookingIds: [targetEventBooking.id],
    });
    await createCustomerInteractionRecord({
      occurredAt: "2026-07-20T12:30:00.000Z",
      eventBookingIds: [targetEventBooking.id],
      ignoredOn: new Date("2026-07-20T12:00:00.000Z"),
    });

    const firstPage = await api
      .get("/customer-interactions")
      .query({
        eventBookingId: targetEventBooking.id,
        fromDate: "2026-07-20",
        toDate: "2026-07-20",
        ignored: "false",
        limit: "1",
      })
      .set("Authorization", `Bearer ${accessToken}`);
    const secondPage = await api
      .get("/customer-interactions")
      .query({
        eventBookingId: targetEventBooking.id,
        fromDate: "2026-07-20",
        toDate: "2026-07-20",
        ignored: "false",
        limit: "1",
        cursor: firstPage.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);
    const fromOnly = await api
      .get("/customer-interactions")
      .query({ fromDate: "2026-07-21" })
      .set("Authorization", `Bearer ${accessToken}`);
    const toOnly = await api
      .get("/customer-interactions")
      .query({ toDate: "2026-07-19" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstPage.status, 200);
    assert.deepEqual(
      firstPage.body.customerInteractions.map((customerInteraction: { id: string }) => customerInteraction.id),
      [rangeMiddle.id],
    );
    assert.deepEqual(
      secondPage.body.customerInteractions.map((customerInteraction: { id: string }) => customerInteraction.id),
      [rangeStart.id],
    );
    assert.deepEqual(
      fromOnly.body.customerInteractions.map((customerInteraction: { id: string }) => customerInteraction.id),
      [afterRange.id],
    );
    assert.deepEqual(
      toOnly.body.customerInteractions.map((customerInteraction: { id: string }) => customerInteraction.id),
      [beforeRange.id],
    );
  });

  it("validates customer-interaction list date filters", async () => {
    const accessToken = await registerAndAuthenticate();
    const malformedFromDate = await api
      .get("/customer-interactions")
      .query({ fromDate: "2026-7-20" })
      .set("Authorization", `Bearer ${accessToken}`);
    const malformedToDate = await api
      .get("/customer-interactions")
      .query({ toDate: "2026-07-20T00:00:00Z" })
      .set("Authorization", `Bearer ${accessToken}`);
    const reversedRange = await api
      .get("/customer-interactions")
      .query({ fromDate: "2026-07-21", toDate: "2026-07-20" })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(malformedFromDate.status, 400);
    assert.equal(malformedFromDate.body.error, "fromDate must be a valid date in YYYY-MM-DD format.");
    assert.equal(malformedToDate.status, 400);
    assert.equal(malformedToDate.body.error, "toDate must be a valid date in YYYY-MM-DD format.");
    assert.equal(reversedRange.status, 400);
    assert.equal(reversedRange.body.error, "fromDate must be less than or equal to toDate.");
  });

  it("lists customer interactions filtered by event booking id", () =>
    withOldLinks(async () => {
      const accessToken = await registerAndAuthenticate();
      const targetReferences = await createEventBookingReferences();
      const otherReferences = await createEventBookingReferences();
      const thirdReferences = await createEventBookingReferences();
      const targetEventBooking = await createEventBookingRecord(targetReferences);
      const otherEventBooking = await createEventBookingRecord(otherReferences);
      const thirdEventBooking = await createEventBookingRecord(thirdReferences);
      await createCustomerInteractionRecord({
        interactionType: CustomerInteractionType.WALK_IN,
        createdAt: "2026-04-10T10:00:00.000Z",
        eventBookingIds: [otherEventBooking.id],
      });
      await createCustomerInteractionRecord({
        interactionType: CustomerInteractionType.PHONE_IN,
        createdAt: "2026-04-11T10:00:00.000Z",
        eventBookingIds: [targetEventBooking.id],
      });
      await createCustomerInteractionRecord({
        interactionType: CustomerInteractionType.MISSED_CALL,
        createdAt: "2026-04-12T10:00:00.000Z",
        eventBookingIds: [thirdEventBooking.id, targetEventBooking.id],
      });

      const response = await api
        .get("/customer-interactions")
        .query({
          eventBookingId: targetEventBooking.id,
        })
        .set("Authorization", `Bearer ${accessToken}`);

      assert.equal(response.status, 200);
      assert.deepEqual(
        response.body.customerInteractions.map(
          (customerInteraction: { interactionType: CustomerInteractionType }) =>
            customerInteraction.interactionType,
        ),
        [CustomerInteractionType.MISSED_CALL, CustomerInteractionType.PHONE_IN],
      );
      assert.deepEqual(response.body.customerInteractions[0].eventBookingIds, [
        targetEventBooking.id,
        thirdEventBooking.id,
      ].sort());
      assert.deepEqual(response.body.customerInteractions[1].eventBookingIds, [
        targetEventBooking.id,
      ]);
    }));

  it("lists only unlinked customer interactions when unlinkedOnly is true", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
      eventBookingIds: [eventBooking.id],
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
    });

    const response = await api
      .get("/customer-interactions")
      .query({
        unlinkedOnly: "true",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.customerInteractions.map(
        (customerInteraction: { interactionType: CustomerInteractionType }) =>
          customerInteraction.interactionType,
      ),
      [CustomerInteractionType.MISSED_CALL, CustomerInteractionType.WALK_IN],
    );
    assert.deepEqual(response.body.customerInteractions[0].eventBookingIds, []);
    assert.deepEqual(response.body.customerInteractions[1].eventBookingIds, []);
  });

  it("lists customer interactions filtered by ignored=true", async () => {
    const accessToken = await registerAndAuthenticate();
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
      ignoredOn: null,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
      ignoredOn: new Date("2026-04-11T12:00:00.000Z"),
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
      ignoredOn: new Date("2026-04-12T12:00:00.000Z"),
    });

    const response = await api
      .get("/customer-interactions")
      .query({
        ignored: "true",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.customerInteractions.map(
        (customerInteraction: {
          interactionType: CustomerInteractionType;
          ignoredOn: string | null;
        }) => ({
          interactionType: customerInteraction.interactionType,
          ignoredOn: customerInteraction.ignoredOn,
        }),
      ),
      [
        {
          interactionType: CustomerInteractionType.MISSED_CALL,
          ignoredOn: "2026-04-12T12:00:00.000+05:30",
        },
        {
          interactionType: CustomerInteractionType.PHONE_IN,
          ignoredOn: "2026-04-11T12:00:00.000+05:30",
        },
      ],
    );
  });

  it("lists customer interactions filtered by ignored=false", async () => {
    const accessToken = await registerAndAuthenticate();
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
      ignoredOn: new Date("2026-04-10T12:00:00.000Z"),
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
      ignoredOn: null,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
      ignoredOn: null,
    });

    const response = await api
      .get("/customer-interactions")
      .query({
        ignored: "false",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.customerInteractions.map(
        (customerInteraction: {
          interactionType: CustomerInteractionType;
          ignoredOn: string | null;
        }) => ({
          interactionType: customerInteraction.interactionType,
          ignoredOn: customerInteraction.ignoredOn,
        }),
      ),
      [
        {
          interactionType: CustomerInteractionType.MISSED_CALL,
          ignoredOn: null,
        },
        {
          interactionType: CustomerInteractionType.PHONE_IN,
          ignoredOn: null,
        },
      ],
    );
  });

  it("rejects using eventBookingId and unlinkedOnly together", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get("/customer-interactions")
      .query({
        eventBookingId: crypto.randomUUID(),
        unlinkedOnly: "true",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "eventBookingId and unlinkedOnly cannot be used together.",
    );
  });

  it("rejects an invalid unlinkedOnly value", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get("/customer-interactions")
      .query({
        unlinkedOnly: "maybe",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "unlinkedOnly must be a boolean.");
  });

  it("rejects an invalid ignored value", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get("/customer-interactions")
      .query({
        ignored: "maybe",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "ignored must be a boolean.");
  });

  it("returns not found when listing with an unknown event booking id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get("/customer-interactions")
      .query({
        eventBookingId: crypto.randomUUID(),
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("rejects unauthenticated get by id and list requests", async () => {
    const unauthenticatedGetResponse = await api.get(
      `/customer-interactions/${crypto.randomUUID()}`,
    );
    assert.equal(unauthenticatedGetResponse.status, 401);

    const unauthenticatedListResponse = await api.get("/customer-interactions");
    assert.equal(unauthenticatedListResponse.status, 401);
  });

  it("creates a customer interaction without event bookings", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildCustomerInteractionPayload());

    assert.equal(response.status, 201);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.PHONE_IN,
    );
    assert.equal(
      response.body.customerInteraction.occurredAt,
      "2026-04-19T11:15:00.000Z",
    );
    assert.equal(response.body.customerInteraction.ignoredOn, null);
    assert.equal(response.body.customerInteraction.voiceNoteId, null);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, []);

    const storedCustomerInteraction = await prisma.customerInteraction.findUnique({
      where: {
        id: response.body.customerInteraction.id,
      },
      select: {
        eventBookings: {
          select: {
            id: true,
          },
          orderBy: {
            id: "asc",
          },
        },
      },
    });

    assert.ok(storedCustomerInteraction);
    assert.deepEqual(storedCustomerInteraction.eventBookings, []);
  });

  it("creates an outgoing phone customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_OUT,
        }),
      );

    assert.equal(response.status, 201);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.PHONE_OUT,
    );
  });

  it("creates a walk-in customer interaction with a voice note", async () => {
    const accessToken = await registerAndAuthenticate();
    const voiceNotePayload = buildVoiceNotePayload();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: voiceNotePayload,
        }),
      );

    assert.equal(response.status, 201);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.WALK_IN,
    );
    assert.ok(typeof response.body.customerInteraction.voiceNoteId === "string");
    assert.equal(response.body.customerInteraction.voiceNoteGcsPath, voiceNotePayload.gcsPath);

    const storedVoiceNote = await prisma.voiceNote.findUnique({
      where: {
        id: response.body.customerInteraction.voiceNoteId,
      },
      select: {
        id: true,
        customerInteractionId: true,
        file: {
          select: {
            gcsPath: true,
            extension: true,
            originalName: true,
          },
        },
      },
    });

    assert.deepEqual(storedVoiceNote, {
      id: response.body.customerInteraction.voiceNoteId,
      customerInteractionId: response.body.customerInteraction.id,
      file: {
        gcsPath: voiceNotePayload.gcsPath,
        extension: voiceNotePayload.extension,
        originalName: voiceNotePayload.originalName,
      },
    });
  });

  it("creates a customer interaction with a valid event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(await createEventBookingReferences());

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          eventBookingIds: [eventBooking.id],
        }),
      );

    assert.equal(response.status, 201);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.WALK_IN,
    );
    assert.equal(response.body.customerInteraction.ignoredOn, null);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
  });

  it("creates a customer interaction with no event bookings when eventBookingIds is omitted", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildCustomerInteractionPayload());

    assert.equal(response.status, 201);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, []);
  });

  it("deduplicates event booking ids on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          eventBookingIds: [eventBooking.id, eventBooking.id, `  ${eventBooking.id}  `],
        }),
      );

    assert.equal(response.status, 201);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
  });

  it("rejects create requests that include clearVoiceNote", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
        }),
        clearVoiceNote: true,
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "clearVoiceNote is only allowed when updating a customer interaction.",
    );
  });

  it("rejects an invalid interaction type", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: "ONLINE",
        }),
      );

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "interactionType must be one of WALK_IN, PHONE_IN, PHONE_OUT, MISSED_CALL.",
    );
  });

  it("rejects control characters in the text of a voice note", async () => {
    const accessToken = await registerAndAuthenticate();
    const voiceNote = { gcsPath: "walk-ins/note.m4a", extension: "m4a", originalName: "note.m4a" };

    for (const field of ["gcsPath", "extension", "originalName"]) {
      const response = await api
        .post("/customer-interactions")
        .set("Authorization", `Bearer ${accessToken}`)
        .send(
          buildCustomerInteractionPayload({
            interactionType: "WALK_IN",
            voiceNote: { ...voiceNote, [field]: "a\0b" },
          }),
        );

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: `voiceNote.${field} must not contain control characters.` });
    }
  });

  it("rejects an invalid occurredAt", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          occurredAt: "not-a-datetime",
        }),
      );

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "occurredAt must be a valid ISO-8601 datetime string.",
    );
  });

  it("returns not found when creating with an unknown event booking id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          eventBookingIds: [crypto.randomUUID()],
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("returns 409 when creating a walk-in voice note with a duplicate gcsPath", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingFile = await createFileRecord();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: buildVoiceNotePayload({
            gcsPath: existingFile.gcsPath,
          }),
        }),
      );

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "A file with that gcsPath already exists.");
  });

  it("rejects a non-array eventBookingIds value", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload(),
        eventBookingIds: "not-an-array",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds must be an array.");
  });

  it("requires authentication for create, update, and delete", async () => {
    const unauthenticatedCreate = await api
      .post("/customer-interactions")
      .send(buildCustomerInteractionPayload());
    assert.equal(unauthenticatedCreate.status, 401);

    const unauthenticatedUpdate = await api
      .put(`/customer-interactions/${crypto.randomUUID()}`)
      .send(buildCustomerInteractionPayload());
    assert.equal(unauthenticatedUpdate.status, 401);

    const unauthenticatedDelete = await api.delete(
      `/customer-interactions/${crypto.randomUUID()}`,
    );
    assert.equal(unauthenticatedDelete.status, 401);
  });

  it("requires authentication for the ignore route", async () => {
    const response = await api
      .patch(`/customer-interactions/${crypto.randomUUID()}/ignore`)
      .send(buildIgnoreCustomerInteractionPayload(true));

    assert.equal(response.status, 401);
  });

  it("updates a customer interaction and links an event booking", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.PHONE_IN,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
      },
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_OUT,
          occurredAt: "2026-04-21T09:00:00.000Z",
          eventBookingIds: [eventBooking.id],
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.PHONE_OUT,
    );
    assert.equal(
      response.body.customerInteraction.occurredAt,
      "2026-04-21T09:00:00.000Z",
    );
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
    assert.equal(response.body.customerInteraction.ignoredOn, null);
  });

  it("clears event booking ids on update when an empty array is provided", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.WALK_IN,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
        eventBookings: {
          connect: [{ id: eventBooking.id }],
        },
      },
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          occurredAt: "2026-04-20T08:45:00.000Z",
          eventBookingIds: [],
        }),
      );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, []);
    assert.equal(response.body.customerInteraction.ignoredOn, null);
  });

  it("keeps the event booking links on update when eventBookingIds is left out", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
    const call = await createCustomerInteractionRecord({ eventBookingIds: [eventBooking.id] });

    const response = await api
      .put(`/customer-interactions/${call.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildCustomerInteractionPayload({ interactionType: CustomerInteractionType.PHONE_OUT }));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.interactionType, CustomerInteractionType.PHONE_OUT);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
  });

  describe("updating only some fields", () => {
    const update = (accessToken: string, id: string, body: object) =>
      api
        .put(`/customer-interactions/${id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(body)
        .then((response) => response);
    const read = async (id: string) => {
      const { interactionType, occurredAt, voiceNote, eventBookings } = await prisma.customerInteraction.findUniqueOrThrow({
        where: { id },
        include: { voiceNote: true, eventBookings: { select: { id: true } } },
      });

      return {
        interactionType,
        occurredAt: occurredAt.toISOString(),
        hasVoiceNote: voiceNote !== null,
        eventBookingIds: eventBookings.map((eventBooking) => eventBooking.id),
      };
    };
    const tenOClock = "2026-04-19T10:00:00.000Z";
    const threeOClock = "2026-04-19T15:00:00.000Z";

    it("keeps the type, the time and the events that are left out", async () => {
      const accessToken = await registerAndAuthenticate();
      const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
      const { id } = await createCustomerInteractionRecord({ occurredAt: tenOClock, eventBookingIds: [eventBooking.id] });
      let expected: object = await read(id);

      for (const changes of [
        {},
        { interactionType: "PHONE_OUT" },
        { occurredAt: threeOClock },
        { eventBookingIds: [] },
      ]) {
        const response = await update(accessToken, id, changes);
        expected = { ...expected, ...changes };

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(await read(id), expected);
      }
    });

    it("refuses null for the type and the time", async () => {
      const accessToken = await registerAndAuthenticate();
      const { id } = await createCustomerInteractionRecord({ occurredAt: tenOClock });
      const before = await read(id);

      for (const [changes, error] of [
        [
          { interactionType: null, occurredAt: threeOClock },
          "interactionType must be one of WALK_IN, PHONE_IN, PHONE_OUT, MISSED_CALL.",
        ],
        [{ interactionType: "PHONE_OUT", occurredAt: null }, "occurredAt must be a string."],
      ] as const) {
        const response = await update(accessToken, id, changes);

        assert.deepEqual([response.status, response.body], [400, { error }]);
        assert.deepEqual(await read(id), before);
      }
    });

    it("applies the rule for voice notes to the type that stays", async () => {
      const accessToken = await registerAndAuthenticate();
      const walkIn = await createCustomerInteractionRecord({ interactionType: "WALK_IN", voiceNote: {} });
      const phoneIn = await createCustomerInteractionRecord({ interactionType: "PHONE_IN", voiceNote: {} });

      assert.equal((await update(accessToken, walkIn.id, { occurredAt: threeOClock })).status, 200);
      assert.deepEqual(await read(walkIn.id), {
        interactionType: "WALK_IN",
        occurredAt: threeOClock,
        hasVoiceNote: true,
        eventBookingIds: [],
      });

      assert.equal((await update(accessToken, phoneIn.id, { occurredAt: threeOClock })).status, 400);
      assert.equal((await update(accessToken, phoneIn.id, { clearVoiceNote: true })).status, 200);
      assert.equal((await read(phoneIn.id)).hasVoiceNote, false);
    });

    it("refuses an event for a missed call that stays one", async () => {
      const accessToken = await registerAndAuthenticate();
      const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
      const { id } = await createCustomerInteractionRecord({ interactionType: "MISSED_CALL" });

      const response = await update(accessToken, id, { eventBookingIds: [eventBooking.id] });

      assert.deepEqual(
        [response.status, response.body],
        [409, { error: "A missed call can't be tagged.", code: "CALL_MISSED" }],
      );
    });

    it("keeps both changes when two people change different fields at the same time", async () => {
      const accessToken = await registerAndAuthenticate();
      const { id } = await createCustomerInteractionRecord({ occurredAt: tenOClock });
      const pending: Array<ReturnType<typeof update>> = [];

      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "CustomerInteraction" WHERE "id" = ${id} FOR UPDATE`;

        for (const changes of [{ occurredAt: threeOClock }, { interactionType: "PHONE_OUT" }]) {
          pending.push(update(accessToken, id, changes));
          await waitForBlockedStatement('SELECT "id" FROM "CustomerInteraction"', pending.length);
        }
      });

      assert.deepEqual((await Promise.all(pending)).map(({ status }) => status), [200, 200]);
      assert.deepEqual(await read(id), {
        interactionType: "PHONE_OUT",
        occurredAt: threeOClock,
        hasVoiceNote: false,
        eventBookingIds: [],
      });
    });
  });

  it("adds a voice note on update when none exists", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const voiceNotePayload = buildVoiceNotePayload();

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: voiceNotePayload,
        }),
      );

    assert.equal(response.status, 200);
    assert.ok(typeof response.body.customerInteraction.voiceNoteId === "string");
    assert.equal(response.body.customerInteraction.voiceNoteGcsPath, voiceNotePayload.gcsPath);

    const storedVoiceNote = await prisma.voiceNote.findUnique({
      where: {
        id: response.body.customerInteraction.voiceNoteId,
      },
      select: {
        customerInteractionId: true,
        file: {
          select: {
            gcsPath: true,
            extension: true,
            originalName: true,
          },
        },
      },
    });

    assert.deepEqual(storedVoiceNote, {
      customerInteractionId: existingCustomerInteraction.id,
      file: {
        gcsPath: voiceNotePayload.gcsPath,
        extension: voiceNotePayload.extension,
        originalName: voiceNotePayload.originalName,
      },
    });
  });

  it("updates an existing voice note in place", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote, file } = await createVoiceNoteRecord(existingCustomerInteraction.id, {
      gcsPath: `voice-notes/${crypto.randomUUID()}-old.m4a`,
      originalName: "old-note.m4a",
    });
    const updatedVoiceNotePayload = buildVoiceNotePayload({
      gcsPath: `voice-notes/${crypto.randomUUID()}-new.m4a`,
      originalName: "new-note.m4a",
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: updatedVoiceNotePayload,
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);
    assert.equal(
      response.body.customerInteraction.voiceNoteGcsPath,
      updatedVoiceNotePayload.gcsPath,
    );

    const storedVoiceNote = await prisma.voiceNote.findUnique({
      where: {
        id: voiceNote.id,
      },
      select: {
        id: true,
        fileId: true,
        file: {
          select: {
            gcsPath: true,
            extension: true,
            originalName: true,
          },
        },
      },
    });

    assert.deepEqual(storedVoiceNote, {
      id: voiceNote.id,
      fileId: file.id,
      file: {
        gcsPath: updatedVoiceNotePayload.gcsPath,
        extension: updatedVoiceNotePayload.extension,
        originalName: updatedVoiceNotePayload.originalName,
      },
    });
  });

  it("preserves an existing voice note when voiceNote is omitted on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote } = await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          occurredAt: "2026-04-21T09:00:00.000Z",
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);
  });

  it("preserves an existing voice note when voiceNote is null on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote } = await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: null,
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);
  });

  it("clears an existing voice note when clearVoiceNote is true", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote, file } = await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: null,
        }),
        clearVoiceNote: true,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, null);
    assert.equal(response.body.customerInteraction.voiceNoteGcsPath, null);

    const [storedVoiceNote, storedFile] = await Promise.all([
      prisma.voiceNote.findUnique({
        where: {
          id: voiceNote.id,
        },
      }),
      prisma.file.findUnique({
        where: {
          id: file.id,
        },
      }),
    ]);

    assert.equal(storedVoiceNote, null);
    assert.equal(storedFile, null);
  });

  it("allows changing away from walk in when clearVoiceNote is true", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote } = await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_IN,
          voiceNote: null,
        }),
        clearVoiceNote: true,
      });

    assert.equal(response.status, 200);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.PHONE_IN,
    );
    assert.equal(response.body.customerInteraction.voiceNoteId, null);

    const storedVoiceNote = await prisma.voiceNote.findUnique({
      where: {
        id: voiceNote.id,
      },
    });

    assert.equal(storedVoiceNote, null);
  });

  it("rejects changing away from walk in when a voice note exists unless clearVoiceNote is true", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_IN,
        }),
      );

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "clearVoiceNote must be true when changing a walk-in with a voice note away from WALK_IN.",
    );
  });

  it("rejects update requests that combine clearVoiceNote with a voiceNote payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: buildVoiceNotePayload(),
        }),
        clearVoiceNote: true,
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "clearVoiceNote cannot be true when voiceNote is provided.",
    );
  });

  it("replaces event bookings with one booking", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload([eventBooking.id]));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.id, existingCustomerInteraction.id);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
    assert.equal(response.body.customerInteraction.ignoredOn, null);
  });

  it("removes all event booking links when replacing with an empty array", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      eventBookingIds: [eventBooking.id],
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload([]));

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, []);

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: eventBooking.id,
      },
      select: {
        id: true,
      },
    });

    assert.deepEqual(storedEventBooking, { id: eventBooking.id });
  });

  it("deduplicates event booking ids, and accepts the current one again", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(await createEventBookingReferences());
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    for (const eventBookingIds of [[eventBooking.id, eventBooking.id], [eventBooking.id]]) {
      const response = await api
        .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildReplaceEventBookingsPayload(eventBookingIds));

      assert.equal(response.status, 200);
      assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
    }
  });

  describe("untagging a call from one event booking", () => {
    // A call from before, with a recording, that is tagged to two events. Only for use in withOldLinks.
    const createTaggedCall = async () => {
      const references = await createEventBookingReferences();
      const eventBooking = await createEventBookingRecord(references);
      const otherEventBooking = await createEventBookingRecord(references);
      const call = await createCustomerInteractionRecord({
        eventBookingIds: [eventBooking.id, otherEventBooking.id],
      });
      const recording = await createFileRecord({ gcsPath: "call-recordings/untag.mp3", extension: "mp3" });
      await prisma.callRecord.create({
        data: {
          id: crypto.randomUUID(),
          callerNumber: "9000000001",
          receiverNumber: "9111111111",
          occurredAt: call.occurredAt,
          customerInteractionId: call.id,
          fileId: recording.id,
        },
      });

      return { accessToken: await registerAndAuthenticate(), call, eventBooking, otherEventBooking };
    };

    const untag = (accessToken: string, callId: string, eventBookingId: string) =>
      api
        .delete(`/customer-interactions/${callId}/event-bookings/${eventBookingId}`)
        .set("Authorization", `Bearer ${accessToken}`);

    const readCall = async (accessToken: string, id: string) => {
      const response = await api.get(`/customer-interactions/${id}`).set("Authorization", `Bearer ${accessToken}`);
      const { updatedAt, ...call } = response.body.customerInteraction;

      return call;
    };

    it("removes that link only, and keeps the call, its recording and its other event", () =>
      withOldLinks(async () => {
        const { accessToken, call, eventBooking, otherEventBooking } = await createTaggedCall();
        const before = await readCall(accessToken, call.id);

        const response = await untag(accessToken, call.id, eventBooking.id);

        assert.equal(response.status, 204);
        assert.deepEqual(await readCall(accessToken, call.id), { ...before, eventBookingIds: [otherEventBooking.id] });
        assert.equal(before.gcsPath, "call-recordings/untag.mp3");
      }));

    it("answers the same when the link is already gone", () =>
      withOldLinks(async () => {
        const { accessToken, call, eventBooking, otherEventBooking } = await createTaggedCall();

        for (const eventBookingId of [eventBooking.id, eventBooking.id, crypto.randomUUID()]) {
          assert.equal((await untag(accessToken, call.id, eventBookingId)).status, 204);
        }

        assert.deepEqual((await readCall(accessToken, call.id)).eventBookingIds, [otherEventBooking.id]);
      }));

    it("lists a call without any event as untagged again, and lets it be tagged again", () =>
      withOldLinks(async () => {
        const { accessToken, call, eventBooking, otherEventBooking } = await createTaggedCall();
        const listUntagged = async () => {
          const response = await api
            .get("/customer-interactions")
            .query({ unlinkedOnly: "true", ignored: "false" })
            .set("Authorization", `Bearer ${accessToken}`);

          return response.body.customerInteractions.map(({ id }: { id: string }) => id);
        };

        await untag(accessToken, call.id, eventBooking.id);
        assert.deepEqual(await listUntagged(), []);

        await untag(accessToken, call.id, otherEventBooking.id);
        assert.deepEqual(await listUntagged(), [call.id]);

        const response = await api
          .patch(`/customer-interactions/${call.id}/event-bookings`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(buildReplaceEventBookingsPayload([eventBooking.id]));

        assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
        assert.deepEqual(await listUntagged(), []);
      }));

    it("doesn't refuse the changes of an event page that was loaded before", () =>
      withOldLinks(async () => {
        const { accessToken, call, eventBooking } = await createTaggedCall();

        await untag(accessToken, call.id, eventBooking.id);

        const response = await api
          .patch(`/event-bookings/${eventBooking.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({ baseUpdatedAt: eventBooking.updatedAt, details: { customerName: "Ananya Rao" } });

        assert.equal(response.status, 200, response.text);
      }));

    it("returns not found for an unknown customer interaction", () =>
      withOldLinks(async () => {
        const { accessToken, eventBooking } = await createTaggedCall();
        const response = await untag(accessToken, crypto.randomUUID(), eventBooking.id);

        assert.equal(response.status, 404);
        assert.equal(response.body.error, "Customer interaction not found.");
      }));
  });

  it("sets an IST ignored-on timestamp when ignoring a customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const previousIgnoredOn = new Date("2026-04-19T12:00:00.000Z");
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      ignoredOn: previousIgnoredOn,
    });
    const minimumIgnoredOn = Date.now() + 5.5 * 60 * 60 * 1_000;

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload(true));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.id, existingCustomerInteraction.id);
    assert.match(
      response.body.customerInteraction.ignoredOn,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+05:30$/,
    );
    assert.equal(response.body.customerInteraction.ignored, undefined);

    const storedCustomerInteraction = (await prisma.customerInteraction.findUnique({
      where: {
        id: existingCustomerInteraction.id,
      },
      select: {
        ignoredOn: true,
      },
    }))!;

    assert.ok(storedCustomerInteraction?.ignoredOn !== null);
    assert.ok(storedCustomerInteraction.ignoredOn.getTime() >= minimumIgnoredOn);
    assert.notEqual(storedCustomerInteraction.ignoredOn.getTime(), previousIgnoredOn.getTime());
    assert.equal(
      `${storedCustomerInteraction.ignoredOn.toISOString().slice(0, -1)}+05:30`,
      response.body.customerInteraction.ignoredOn,
    );
  });

  it("clears ignoredOn when unignoring a customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      ignoredOn: new Date("2026-04-19T12:00:00.000Z"),
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload(false));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.ignoredOn, null);

    const storedCustomerInteraction = await prisma.customerInteraction.findUnique({
      where: {
        id: existingCustomerInteraction.id,
      },
      select: {
        ignoredOn: true,
      },
    });

    assert.deepEqual(storedCustomerInteraction, { ignoredOn: null });
  });

  it("keeps the voice note path in the answers to ignoring and replacing event bookings", async () => {
    const accessToken = await registerAndAuthenticate();
    const gcsPath = `walk-ins/${crypto.randomUUID()}/${crypto.randomUUID()}.m4a`;
    const walkIn = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      voiceNote: { gcsPath },
    });

    const ignoreResponse = await api
      .patch(`/customer-interactions/${walkIn.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload());
    const eventBookingsResponse = await api
      .patch(`/customer-interactions/${walkIn.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload());

    assert.equal(ignoreResponse.status, 200);
    assert.equal(ignoreResponse.body.customerInteraction.voiceNoteGcsPath, gcsPath);
    assert.equal(eventBookingsResponse.status, 200);
    assert.equal(eventBookingsResponse.body.customerInteraction.voiceNoteGcsPath, gcsPath);
  });

  it("returns not found when ignoring an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .patch(`/customer-interactions/${crypto.randomUUID()}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload(true));

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });

  it("returns not found when replacing event bookings for an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);

    const response = await api
      .patch(`/customer-interactions/${crypto.randomUUID()}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload([eventBooking.id]));

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });

  it("rejects ignore requests without an ignored boolean", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({});

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "ignored must be a boolean.");
  });

  it("rejects ignore requests with a non-boolean ignored value", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload("true"));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "ignored must be a boolean.");
  });

  it("rejects replacement requests without eventBookingIds", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({});

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds must be an array.");
  });

  it("rejects replacement requests with a non-array eventBookingIds value", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload("not-an-array"));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds must be an array.");
  });

  it("rejects replacement requests with invalid event booking ids", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload([null]));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds[0] must be a string.");
  });

  it("returns not found when updating an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .put(`/customer-interactions/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildCustomerInteractionPayload());

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });

  it("returns not found when updating with an unknown event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.PHONE_IN,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
      },
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          eventBookingIds: [crypto.randomUUID()],
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("does not replace links when an event booking id is unknown", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      eventBookingIds: [eventBooking.id],
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildReplaceEventBookingsPayload([crypto.randomUUID()]));

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");

    const storedCustomerInteraction = await prisma.customerInteraction.findUniqueOrThrow({
      where: {
        id: existingCustomerInteraction.id,
      },
      select: {
        eventBookings: {
          select: {
            id: true,
          },
        },
      },
    });

    assert.deepEqual(storedCustomerInteraction.eventBookings, [{ id: eventBooking.id }]);
  });

  it("requires authentication when replacing event bookings", async () => {
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .send(buildReplaceEventBookingsPayload([]));

    assert.equal(response.status, 401);
  });

  it("deletes a customer interaction by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.MISSED_CALL,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
      },
    });

    const response = await api
      .delete(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const storedCustomerInteraction = await prisma.customerInteraction.findUnique({
      where: {
        id: existingCustomerInteraction.id,
      },
    });

    assert.equal(storedCustomerInteraction, null);
  });

  it("deletes a customer interaction and cleans up its voice note and file", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote, file } = await createVoiceNoteRecord(existingCustomerInteraction.id);

    const response = await api
      .delete(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const [storedCustomerInteraction, storedVoiceNote, storedFile] = await Promise.all([
      prisma.customerInteraction.findUnique({
        where: {
          id: existingCustomerInteraction.id,
        },
      }),
      prisma.voiceNote.findUnique({
        where: {
          id: voiceNote.id,
        },
      }),
      prisma.file.findUnique({
        where: {
          id: file.id,
        },
      }),
    ]);

    assert.equal(storedCustomerInteraction, null);
    assert.equal(storedVoiceNote, null);
    assert.equal(storedFile, null);
  });

  it("preserves a voice note file on delete when a call record still references it", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote, file } = await createVoiceNoteRecord(existingCustomerInteraction.id);
    await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        callerNumber: "9876543210",
        receiverNumber: "9123456780",
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
        fileId: file.id,
      },
    });

    const response = await api
      .delete(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const [storedVoiceNote, storedFile] = await Promise.all([
      prisma.voiceNote.findUnique({
        where: {
          id: voiceNote.id,
        },
      }),
      prisma.file.findUnique({
        where: {
          id: file.id,
        },
      }),
    ]);

    assert.equal(storedVoiceNote, null);
    assert.notEqual(storedFile, null);
  });

  describe("deleting an interaction that something belongs to", () => {
    const followupMessage = "An interaction with a follow-up can't be deleted.";
    const remove = (accessToken: string, id: string) =>
      api
        .delete(`/customer-interactions/${id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .then((response) => response);
    const followupOf = (customerInteractionId: string) => ({
      type: "BOOKING" as const,
      dueDate: new Date("2026-04-20"),
      customerInteractionId,
    });

    it("keeps one with a follow-up, and its voice note", async () => {
      const accessToken = await registerAndAuthenticate();
      const { id } = await createCustomerInteractionRecord({ interactionType: "WALK_IN", voiceNote: {} });
      await prisma.followup.create({ data: followupOf(id) });

      const response = await remove(accessToken, id);

      assert.deepEqual([response.status, response.body], [409, { error: followupMessage }]);
      assert.equal(await prisma.customerInteraction.count(), 1);
      assert.equal(await prisma.voiceNote.count(), 1);
    });

    it("keeps one with a call record", async () => {
      const accessToken = await registerAndAuthenticate();
      const { id } = await createCustomerInteractionRecord();
      await prisma.callRecord.create({
        data: {
          id: crypto.randomUUID(),
          callerNumber: "9876543210",
          receiverNumber: "9123456780",
          occurredAt: new Date("2026-04-19T11:15:00.000Z"),
          customerInteractionId: id,
        },
      });

      const response = await remove(accessToken, id);

      assert.deepEqual(
        [response.status, response.body],
        [409, { error: "An interaction with a call record can't be deleted." }],
      );
      assert.equal(await prisma.callRecord.count({ where: { customerInteractionId: id } }), 1);
    });

    it("waits for a follow-up that is still being saved", async () => {
      const accessToken = await registerAndAuthenticate();
      const { id } = await createCustomerInteractionRecord();
      let pending: ReturnType<typeof remove> | undefined;

      await prisma.$transaction(async (tx) => {
        await tx.followup.create({ data: followupOf(id) });
        pending = remove(accessToken, id);
        await waitForBlockedStatement('SELECT "id" FROM "CustomerInteraction"');
      });

      const response = await pending!;
      assert.deepEqual([response.status, response.body], [409, { error: followupMessage }]);
    });
  });

  it("returns not found when deleting an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .delete(`/customer-interactions/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });
});
