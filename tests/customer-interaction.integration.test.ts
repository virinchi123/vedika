import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import {
  CustomerInteractionType,
  EventBookingMode,
} from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
} from "./integration-test-utils.js";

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
  expectedEventBookingIds: string[];
  expectedUpdatedAt: string;
  expectedRecordingFileId: string | null;
  expectedRecordingGcsPath: string | null;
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
  expectedEventBookingIds: string[] = [],
  expectedUpdatedAt = "2026-04-19T11:15:00.000Z",
) => ({
  ignored,
  expectedEventBookingIds,
  expectedUpdatedAt,
});

const buildAssociateEventBookingsPayload = (
  eventBookingIds: string[] | unknown = [],
  expectedEventBookingIds: string[] | unknown = [],
  expectedUpdatedAt = "2026-04-19T11:15:00.000Z",
) => ({
  eventBookingIds,
  expectedEventBookingIds,
  expectedUpdatedAt,
});

const buildCustomerInteractionPayload = (
  overrides: CustomerInteractionPayloadOverrides = {},
) => {
  const payload = {
    interactionType: CustomerInteractionType.PHONE_IN,
    occurredAt: "2026-04-19T11:15:00.000Z",
    eventBookingIds: undefined,
    expectedEventBookingIds: [],
    expectedUpdatedAt: "2026-04-19T11:15:00.000Z",
    ...overrides,
  };
  if (overrides.voiceNote !== undefined && overrides.voiceNote !== null) {
    return {
      ...payload,
      expectedRecordingFileId: overrides.expectedRecordingFileId ?? null,
      expectedRecordingGcsPath: overrides.expectedRecordingGcsPath ?? null,
    };
  }
  return payload;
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

const createCustomerInteractionRecord = async ({
  interactionType = CustomerInteractionType.PHONE_IN,
  occurredAt = "2026-04-19T11:15:00.000Z",
  createdAt = "2026-04-19T11:15:00.000Z",
  ignored = false,
  eventBookingIds = [],
  voiceNote,
}: Partial<{
  interactionType: CustomerInteractionType;
  occurredAt: string;
  createdAt: string;
  ignored: boolean;
  eventBookingIds: string[];
  voiceNote: Partial<{
    gcsPath: string;
    extension: string;
    originalName: string | null;
  }>;
}> = {}) => {
  const customerInteraction = await prisma.customerInteraction.create({
    data: {
      interactionType,
      occurredAt: new Date(occurredAt),
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      ignored,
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
  it("includes linked call-record ids in interaction responses", async () => {
    const accessToken = await registerAndAuthenticate();
    const interaction = await createCustomerInteractionRecord();
    const callRecord = await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        occurredAt: new Date(),
        callerNumber: "9876543210",
        receiverNumber: "9123456780",
        customerInteractionId: interaction.id,
      },
    });

    const response = await api
      .get(`/customer-interactions/${interaction.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.callRecordIds, [callRecord.id]);
  });

  it("gets a customer interaction by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const firstEventBooking = await createEventBookingRecord(firstReferences);
    const secondEventBooking = await createEventBookingRecord(secondReferences);
    const customerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      occurredAt: "2026-04-22T08:00:00.000Z",
      eventBookingIds: [secondEventBooking.id, firstEventBooking.id],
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
    assert.equal(response.body.customerInteraction.ignored, false);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      firstEventBooking.id,
      secondEventBooking.id,
    ].sort());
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
    assert.equal(response.body.customerInteractions[0].ignored, false);
    assert.equal(response.body.customerInteractions[0].voiceNoteId, null);
    assert.deepEqual(response.body.customerInteractions[0].eventBookingIds, []);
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

  it("lists customer interactions filtered by event booking id", async () => {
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
  });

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
      ignored: false,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
      ignored: true,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
      ignored: true,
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
          ignored: boolean;
        }) => ({
          interactionType: customerInteraction.interactionType,
          ignored: customerInteraction.ignored,
        }),
      ),
      [
        {
          interactionType: CustomerInteractionType.MISSED_CALL,
          ignored: true,
        },
        {
          interactionType: CustomerInteractionType.PHONE_IN,
          ignored: true,
        },
      ],
    );
  });

  it("lists customer interactions filtered by ignored=false", async () => {
    const accessToken = await registerAndAuthenticate();
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      createdAt: "2026-04-10T10:00:00.000Z",
      ignored: true,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      createdAt: "2026-04-11T10:00:00.000Z",
      ignored: false,
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      createdAt: "2026-04-12T10:00:00.000Z",
      ignored: false,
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
          ignored: boolean;
        }) => ({
          interactionType: customerInteraction.interactionType,
          ignored: customerInteraction.ignored,
        }),
      ),
      [
        {
          interactionType: CustomerInteractionType.MISSED_CALL,
          ignored: false,
        },
        {
          interactionType: CustomerInteractionType.PHONE_IN,
          ignored: false,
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

  it("filters phone interactions by occurred-at bounds across cursor pages and includes linked booking summaries", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const linkedBooking = await createEventBookingRecord(references);
    const inclusiveStart = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      occurredAt: "2026-03-08T05:00:00.000Z",
      createdAt: "2026-07-19T10:00:00.000Z",
      ignored: true,
      eventBookingIds: [linkedBooking.id],
    });
    const backfilled = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_OUT,
      occurredAt: "2026-03-08T12:00:00.000Z",
      createdAt: "2026-07-20T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
      occurredAt: "2026-03-08T13:00:00.000Z",
      createdAt: "2026-07-21T10:00:00.000Z",
    });
    await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.MISSED_CALL,
      occurredAt: "2026-03-09T04:00:00.000Z",
      createdAt: "2026-07-22T10:00:00.000Z",
    });

    const query = {
      limit: "1",
      occurredAtFrom: "2026-03-08T05:00:00.000Z",
      occurredAtBefore: "2026-03-09T04:00:00.000Z",
      phoneOnly: "true",
    };
    const first = await api
      .get("/customer-interactions")
      .query(query)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(first.status, 200);
    assert.deepEqual(
      first.body.customerInteractions.map((row: { id: string }) => row.id),
      [backfilled.id],
    );
    assert.equal(first.body.pageInfo.hasNextPage, true);

    const second = await api
      .get("/customer-interactions")
      .query({ ...query, cursor: first.body.pageInfo.nextCursor })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(second.status, 200);
    assert.deepEqual(
      second.body.customerInteractions.map((row: { id: string }) => row.id),
      [inclusiveStart.id],
    );
    assert.equal(second.body.pageInfo.hasNextPage, false);
    assert.equal(second.body.customerInteractions[0].ignored, true);
    assert.deepEqual(second.body.customerInteractions[0].linkedEventBookings, [
      {
        id: linkedBooking.id,
        customerName: linkedBooking.customerName,
        bookingStart: linkedBooking.bookingStart.toISOString(),
      },
    ]);
  });

  it("matches recordingGcsPath exactly and case-sensitively", async () => {
    const accessToken = await registerAndAuthenticate();
    const exactPath = `call-recordings/incoming/${crypto.randomUUID()}/Call.M4A`;
    const interaction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
      voiceNote: { gcsPath: exactPath, extension: "m4a", originalName: "Call.M4A" },
    });

    const exact = await api
      .get("/customer-interactions")
      .query({ recordingGcsPath: exactPath, phoneOnly: "true" })
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(exact.status, 200);
    assert.deepEqual(exact.body.customerInteractions.map((row: { id: string }) => row.id), [
      interaction.id,
    ]);

    const wrongCase = await api
      .get("/customer-interactions")
      .query({ recordingGcsPath: exactPath.toLowerCase(), phoneOnly: "true" })
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(wrongCase.status, 200);
    assert.deepEqual(wrongCase.body.customerInteractions, []);
  });

  it("rejects invalid or reversed occurred-at filters and invalid phoneOnly", async () => {
    const accessToken = await registerAndAuthenticate();
    const cases = [
      { occurredAtFrom: "not-an-instant" },
      { occurredAtBefore: "2026-03-08" },
      { occurredAtFrom: "2026-02-31T00:00:00.000Z" },
      { occurredAtBefore: "2026-03-08T00:00:00+14:30" },
      {
        occurredAtFrom: "2026-03-09T00:00:00.000Z",
        occurredAtBefore: "2026-03-08T00:00:00.000Z",
      },
      {
        occurredAtFrom: "2026-03-08T00:00:00.000Z",
        occurredAtBefore: "2026-03-08T00:00:00.000Z",
      },
      { phoneOnly: "yes" },
      { recordingGcsPath: "" },
    ];

    for (const query of cases) {
      const response = await api
        .get("/customer-interactions")
        .query(query)
        .set("Authorization", `Bearer ${accessToken}`);
      assert.equal(response.status, 400, JSON.stringify(query));
    }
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
    assert.equal(response.body.customerInteraction.ignored, false);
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

  it("creates a customer interaction with valid event booking ids", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const firstEventBooking = await createEventBookingRecord(firstReferences);
    const secondEventBooking = await createEventBookingRecord(secondReferences);

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          eventBookingIds: [secondEventBooking.id, firstEventBooking.id],
        }),
      );

    assert.equal(response.status, 201);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.WALK_IN,
    );
    assert.equal(response.body.customerInteraction.ignored, false);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      firstEventBooking.id,
      secondEventBooking.id,
    ].sort());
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

  it("creates a phone interaction with a voice note and recording identity", async () => {
    const accessToken = await registerAndAuthenticate();
    const voiceNote = buildVoiceNotePayload();

    const response = await api
      .post("/customer-interactions")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_IN,
          voiceNote,
        }),
      );

    assert.equal(response.status, 201);
    assert.ok(response.body.customerInteraction.voiceNoteId);
    assert.ok(response.body.customerInteraction.recordingFileId);
    assert.equal(response.body.customerInteraction.recordingGcsPath, voiceNote.gcsPath);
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

  it("updates a customer interaction and changes the event booking links", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const originalEventBooking = await createEventBookingRecord(firstReferences);
    const replacementEventBooking = await createEventBookingRecord(secondReferences);
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.PHONE_IN,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
        updatedAt: new Date("2026-04-19T11:15:00.000Z"),
        eventBookings: {
          connect: [{ id: originalEventBooking.id }],
        },
      },
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.MISSED_CALL,
          occurredAt: "2026-04-21T09:00:00.000Z",
          eventBookingIds: [replacementEventBooking.id],
          expectedEventBookingIds: [originalEventBooking.id],
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(
      response.body.customerInteraction.interactionType,
      CustomerInteractionType.MISSED_CALL,
    );
    assert.equal(
      response.body.customerInteraction.occurredAt,
      "2026-04-21T09:00:00.000Z",
    );
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      replacementEventBooking.id,
    ]);
    assert.equal(response.body.customerInteraction.ignored, false);
  });

  it("reports a booking deleted during full interaction-link replacement", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const interaction = await createCustomerInteractionRecord();
    const responses: Array<Promise<{ status: number; body: { error?: string } }>> = [];

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "EventBooking" WHERE "id" = ${eventBooking.id} FOR UPDATE
      `;
      responses.push(
        api.put(`/customer-interactions/${interaction.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(buildCustomerInteractionPayload({ eventBookingIds: [eventBooking.id] }))
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.eventBooking.delete({ where: { id: eventBooking.id } });
    });

    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 404);
    assert.equal(response!.body.error, "Event booking not found.");
    assert.notEqual(
      await prisma.customerInteraction.findUnique({ where: { id: interaction.id } }),
      null,
    );
  });

  it("clears event booking ids on update when an empty array is provided", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await prisma.customerInteraction.create({
      data: {
        interactionType: CustomerInteractionType.WALK_IN,
        occurredAt: new Date("2026-04-19T11:15:00.000Z"),
        updatedAt: new Date("2026-04-19T11:15:00.000Z"),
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
          expectedEventBookingIds: [eventBooking.id],
        }),
      );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, []);
    assert.equal(response.body.customerInteraction.ignored, false);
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
          expectedRecordingFileId: file.id,
          expectedRecordingGcsPath: file.gcsPath,
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, voiceNote.id);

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

  it("allows only one concurrent recording replacement from the same observed identity", async () => {
    const firstAccessToken = await registerAndAuthenticate();
    const secondAccessToken = await registerAndAuthenticate({
      emailAddress: `manager-${crypto.randomUUID()}@example.com`,
      password: "password123",
      deviceName: "Manager Pixel",
    });
    const interaction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { file } = await createVoiceNoteRecord(interaction.id);
    const replacements = [buildVoiceNotePayload(), buildVoiceNotePayload()];

    const responses = await Promise.all(
      [firstAccessToken, secondAccessToken].map((accessToken, index) =>
        api
          .put(`/customer-interactions/${interaction.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(
            buildCustomerInteractionPayload({
              interactionType: CustomerInteractionType.WALK_IN,
              voiceNote: replacements[index]!,
              expectedRecordingFileId: file.id,
              expectedRecordingGcsPath: file.gcsPath,
            }),
          ),
      ),
    );

    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    assert.equal(
      responses.find(response => response.status === 409)?.body.error,
      "Customer interaction changed. Reload and retry.",
    );
    const winner = responses.find(response => response.status === 200)!;
    const authoritativeFile = await prisma.file.findUniqueOrThrow({
      where: { id: file.id },
      select: { gcsPath: true },
    });
    assert.equal(
      authoritativeFile.gcsPath,
      winner.body.customerInteraction.recordingGcsPath,
    );
  });

  it("allows only one concurrent first voice note from an observed empty recording", async () => {
    const firstAccessToken = await registerAndAuthenticate();
    const secondAccessToken = await registerAndAuthenticate({
      emailAddress: `manager-${crypto.randomUUID()}@example.com`,
      password: "password123",
      deviceName: "Manager Pixel",
    });
    const interaction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const additions = [buildVoiceNotePayload(), buildVoiceNotePayload()];

    const responses = await Promise.all(
      [firstAccessToken, secondAccessToken].map((accessToken, index) =>
        api
          .put(`/customer-interactions/${interaction.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(
            buildCustomerInteractionPayload({
              interactionType: CustomerInteractionType.WALK_IN,
              voiceNote: additions[index]!,
              expectedRecordingFileId: null,
              expectedRecordingGcsPath: null,
            }),
          ),
      ),
    );

    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    assert.equal(
      await prisma.voiceNote.count({ where: { customerInteractionId: interaction.id } }),
      1,
    );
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
        expectedRecordingFileId: file.id,
        expectedRecordingGcsPath: file.gcsPath,
        clearVoiceNote: true,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, null);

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

    const deleteFileResponse = await api
      .delete(`/files/${file.id}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleteFileResponse.status, 204);
    assert.equal(await prisma.file.findUnique({ where: { id: file.id } }), null);
  });

  it("rejects clearing a voice note when the observed recording file is stale", async () => {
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
          interactionType: CustomerInteractionType.PHONE_IN,
          voiceNote: null,
        }),
        expectedRecordingFileId: crypto.randomUUID(),
        expectedRecordingGcsPath: file.gcsPath,
        clearVoiceNote: true,
      });

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Customer interaction recording changed. Reload and retry.",
    );
    assert.notEqual(await prisma.voiceNote.findUnique({ where: { id: voiceNote.id } }), null);
    assert.notEqual(await prisma.file.findUnique({ where: { id: file.id } }), null);
  });

  it("does not deadlock when clearing a voice note while a call record links its interaction and file", async () => {
    const accessToken = await registerAndAuthenticate();
    const interaction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
    });
    const { file } = await createVoiceNoteRecord(interaction.id);
    const callRecord = await prisma.callRecord.create({
      data: {
        id: crypto.randomUUID(),
        occurredAt: new Date(),
        callerNumber: "9876543210",
        receiverNumber: "9123456780",
        fileId: file.id,
      },
    });

    const [clearResponse, tagResponse] = await Promise.all([
      api
        .put(`/customer-interactions/${interaction.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          ...buildCustomerInteractionPayload({
            interactionType: CustomerInteractionType.PHONE_IN,
            voiceNote: null,
          }),
          expectedRecordingFileId: file.id,
          expectedRecordingGcsPath: file.gcsPath,
          clearVoiceNote: true,
        }),
      api
        .patch(`/call-records/${callRecord.id}/customer-interaction`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          customerInteractionId: interaction.id,
          expectedCustomerInteractionId: null,
        }),
    ]);

    assert.equal(clearResponse.status, 200);
    assert.equal(tagResponse.status, 200);
    assert.equal(await prisma.voiceNote.count({ where: { customerInteractionId: interaction.id } }), 0);
    assert.ok(await prisma.file.findUnique({ where: { id: file.id } }));
    assert.equal(tagResponse.body.callRecord.customerInteractionId, interaction.id);
  });

  it("preserves the voice-note file when a payment proof still references it", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.WALK_IN,
    });
    const { voiceNote, file } = await createVoiceNoteRecord(existingCustomerInteraction.id);
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const provider = await prisma.serviceProvider.create({
      data: {
        name: `Service Provider ${crypto.randomUUID()}`,
        email: `${crypto.randomUUID()}@example.com`,
        commissionRate: 13,
      },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: eventBooking.id,
      },
    });
    await prisma.file.update({
      where: { id: file.id },
      data: { eventBookingId: eventBooking.id },
    });
    const payment = await prisma.payment.create({
      data: {
        mode: "CASH",
        purpose: "LEGACY_UNCLASSIFIED",
        amount: new Prisma.Decimal("100.00"),
        date: new Date("2026-04-20T00:00:00.000Z"),
        serviceId: service.id,
        paymentProofFileId: file.id,
      },
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.WALK_IN,
          voiceNote: null,
        }),
        expectedRecordingFileId: file.id,
        expectedRecordingGcsPath: file.gcsPath,
        clearVoiceNote: true,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.voiceNoteId, null);
    assert.equal(await prisma.voiceNote.findUnique({ where: { id: voiceNote.id } }), null);
    assert.ok(await prisma.file.findUnique({ where: { id: file.id } }));
    assert.equal(
      (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).paymentProofFileId,
      file.id,
    );
    const deleteFileResponse = await api
      .delete(`/files/${file.id}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleteFileResponse.status, 409);
    assert.equal(
      deleteFileResponse.body.error,
      "Cannot delete a file while it is used by a voice note, call record, payment proof, or service invoice.",
    );
    assert.notEqual(await prisma.file.findUnique({ where: { id: file.id } }), null);
  });

  it("allows changing away from walk in when clearVoiceNote is true", async () => {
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
          interactionType: CustomerInteractionType.PHONE_IN,
          voiceNote: null,
        }),
        expectedRecordingFileId: file.id,
        expectedRecordingGcsPath: file.gcsPath,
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

  it("updates a phone interaction with a voice note", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      interactionType: CustomerInteractionType.PHONE_IN,
    });

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          interactionType: CustomerInteractionType.PHONE_IN,
          voiceNote: buildVoiceNotePayload(),
        }),
      );

    assert.equal(response.status, 200);
    assert.ok(response.body.customerInteraction.voiceNoteId);
  });

  it("preserves a voice note when changing away from walk in", async () => {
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

    assert.equal(response.status, 200);
    assert.ok(response.body.customerInteraction.voiceNoteId);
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

  it("associates one event booking with a customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload([eventBooking.id]));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.id, existingCustomerInteraction.id);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [eventBooking.id]);
    assert.equal(response.body.customerInteraction.ignored, false);
  });

  for (const method of ["patch", "put"] as const) {
    it(`rejects ${method === "patch" ? "additive" : "exact"} linking while an interaction is ignored`, async () => {
      const accessToken = await registerAndAuthenticate();
      const eventBooking = await createEventBookingRecord(
        await createEventBookingReferences(),
      );
      const interaction = await createCustomerInteractionRecord({ ignored: true });

      const response = await api[method](
        `/customer-interactions/${interaction.id}/event-bookings`,
      )
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          eventBookingIds: [eventBooking.id],
          expectedEventBookingIds: [],
          expectedUpdatedAt: interaction.updatedAt.toISOString(),
        });

      assert.equal(response.status, 409);
      assert.equal(
        response.body.error,
        "Cannot link an ignored customer interaction. Undo ignore and retry.",
      );
      const stored = await prisma.customerInteraction.findUniqueOrThrow({
        where: { id: interaction.id },
        select: { ignored: true, eventBookings: { select: { id: true } } },
      });
      assert.equal(stored.ignored, true);
      assert.deepEqual(stored.eventBookings, []);
    });
  }

  it("rejects full interaction updates that link an ignored interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(
      await createEventBookingReferences(),
    );
    const interaction = await createCustomerInteractionRecord({ ignored: true });

    const response = await api
      .put(`/customer-interactions/${interaction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildCustomerInteractionPayload({
        eventBookingIds: [eventBooking.id],
        expectedUpdatedAt: interaction.updatedAt.toISOString(),
      }));

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot link an ignored customer interaction. Undo ignore and retry.",
    );
  });

  for (const method of ["patch", "put"] as const) {
    it(`reports a booking deleted during ${method === "put" ? "exact" : "additive"} link mutation`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createEventBookingReferences();
      const eventBooking = await createEventBookingRecord(references);
      const interaction = await createCustomerInteractionRecord();
      const responses: Array<Promise<{ status: number; body: { error?: string } }>> = [];

      await prisma.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid()::int AS "pid"
        `;
        assert.notEqual(pid, undefined);
        await tx.$queryRaw`
          SELECT "id" FROM "EventBooking" WHERE "id" = ${eventBooking.id} FOR UPDATE
        `;
        responses.push(
          api[method](`/customer-interactions/${interaction.id}/event-bookings`)
            .set("Authorization", `Bearer ${accessToken}`)
            .send({
              eventBookingIds: [eventBooking.id],
              expectedEventBookingIds: [],
              expectedUpdatedAt: interaction.updatedAt.toISOString(),
            })
            .then((response) => response),
        );
        await waitForBlockedByBackendPid(pid!);
        await tx.eventBooking.delete({ where: { id: eventBooking.id } });
      });

      const response = await responses[0];
      assert.notEqual(response, undefined);
      assert.equal(response!.status, 404);
      assert.equal(response!.body.error, "Event booking not found.");
      assert.notEqual(
        await prisma.customerInteraction.findUnique({ where: { id: interaction.id } }),
        null,
      );
    });
  }

  it("replaces event tags without deleting the interaction recording", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const first = await createEventBookingRecord(firstReferences);
    const second = await createEventBookingRecord(secondReferences);
    const interaction = await createCustomerInteractionRecord({
      eventBookingIds: [first.id], voiceNote: buildVoiceNotePayload(),
    });
    const before = await prisma.voiceNote.findUniqueOrThrow({ where: { customerInteractionId: interaction.id } });
    const response = await api.put(`/customer-interactions/${interaction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`).send({
        eventBookingIds: [second.id],
        expectedEventBookingIds: [first.id],
        expectedUpdatedAt: interaction.updatedAt.toISOString(),
      });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [second.id]);
    assert.equal(response.body.customerInteraction.recordingFileId, before.fileId);
    const untag = await api.put(`/customer-interactions/${interaction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`).send({
        eventBookingIds: [],
        expectedEventBookingIds: [second.id],
        expectedUpdatedAt: response.body.customerInteraction.updatedAt,
      });
    assert.equal(untag.status, 200);
    assert.deepEqual(untag.body.customerInteraction.eventBookingIds, []);
    assert.equal(untag.body.customerInteraction.recordingFileId, before.fileId);
  });

  it("rejects stale linking after the observed recording is replaced", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord(
      await createEventBookingReferences(),
    );
    const interaction = await createCustomerInteractionRecord({
      voiceNote: buildVoiceNotePayload({
        gcsPath: `call-recordings/incoming/${crypto.randomUUID()}-old.m4a`,
      }),
    });
    const originalFile = await prisma.file.findFirstOrThrow({
      where: { voiceNotes: { some: { customerInteractionId: interaction.id } } },
    });
    const replacement = buildVoiceNotePayload({
      gcsPath: `call-recordings/incoming/${crypto.randomUUID()}-replacement.m4a`,
      originalName: "replacement.m4a",
    });

    const replaceResponse = await api
      .put(`/customer-interactions/${interaction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildCustomerInteractionPayload({
          expectedUpdatedAt: interaction.updatedAt.toISOString(),
          voiceNote: replacement,
          expectedRecordingFileId: originalFile.id,
          expectedRecordingGcsPath: originalFile.gcsPath,
        }),
      );
    assert.equal(replaceResponse.status, 200);

    const staleLinkResponse = await api
      .put(`/customer-interactions/${interaction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        eventBookingIds: [eventBooking.id],
        expectedEventBookingIds: [],
        expectedUpdatedAt: interaction.updatedAt.toISOString(),
      });

    assert.equal(staleLinkResponse.status, 409);
    assert.equal(
      staleLinkResponse.body.error,
      "Customer interaction changed. Reload and retry.",
    );
    const stored = await prisma.customerInteraction.findUniqueOrThrow({
      where: { id: interaction.id },
      select: {
        eventBookings: { select: { id: true } },
        voiceNote: { select: { file: { select: { gcsPath: true } } } },
      },
    });
    assert.deepEqual(stored.eventBookings, []);
    assert.equal(stored.voiceNote?.file.gcsPath, replacement.gcsPath);
  });

  it("allows only one concurrent exact-link mutation from the same observed link set", async () => {
    const firstAccessToken = await registerAndAuthenticate();
    const secondAccessToken = await registerAndAuthenticate({
      emailAddress: `manager-${crypto.randomUUID()}@example.com`,
      password: "password123",
      deviceName: "Manager Pixel",
    });
    const first = await createEventBookingRecord(await createEventBookingReferences());
    const second = await createEventBookingRecord(await createEventBookingReferences());
    const interaction = await createCustomerInteractionRecord();

    const responses = await Promise.all([
      api
        .put(`/customer-interactions/${interaction.id}/event-bookings`)
        .set("Authorization", `Bearer ${firstAccessToken}`)
        .send({
          eventBookingIds: [first.id],
          expectedEventBookingIds: [],
          expectedUpdatedAt: interaction.updatedAt.toISOString(),
        }),
      api
        .put(`/customer-interactions/${interaction.id}/event-bookings`)
        .set("Authorization", `Bearer ${secondAccessToken}`)
        .send({
          eventBookingIds: [second.id],
          expectedEventBookingIds: [],
          expectedUpdatedAt: interaction.updatedAt.toISOString(),
        }),
    ]);

    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    const conflict = responses.find(response => response.status === 409);
    assert.equal(
      conflict?.body.error,
      "Customer interaction event-booking links changed. Reload and retry.",
    );
    const winner = responses.find(response => response.status === 200);
    const authoritative = await prisma.customerInteraction.findUniqueOrThrow({
      where: { id: interaction.id },
      select: { eventBookings: { select: { id: true } } },
    });
    assert.deepEqual(
      authoritative.eventBookings.map(eventBooking => eventBooking.id).sort(),
      [...winner!.body.customerInteraction.eventBookingIds].sort(),
    );
  });

  it("rejects a stale full interaction update without changing fields or links", async () => {
    const accessToken = await registerAndAuthenticate();
    const linked = await createEventBookingRecord(await createEventBookingReferences());
    const interaction = await createCustomerInteractionRecord({
      eventBookingIds: [linked.id],
    });

    const response = await api
      .put(`/customer-interactions/${interaction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildCustomerInteractionPayload({ eventBookingIds: [] }),
        expectedEventBookingIds: [],
      });

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Customer interaction event-booking links changed. Reload and retry.",
    );
    const authoritative = await prisma.customerInteraction.findUniqueOrThrow({
      where: { id: interaction.id },
      select: { interactionType: true, eventBookings: { select: { id: true } } },
    });
    assert.equal(authoritative.interactionType, interaction.interactionType);
    assert.deepEqual(authoritative.eventBookings.map(eventBooking => eventBooking.id), [linked.id]);
  });

  it("associates multiple event bookings with a customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const firstEventBooking = await createEventBookingRecord(firstReferences);
    const secondEventBooking = await createEventBookingRecord(secondReferences);
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload([secondEventBooking.id, firstEventBooking.id]));

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      firstEventBooking.id,
      secondEventBooking.id,
    ].sort());
  });

  it("preserves existing event booking links when associating more", async () => {
    const accessToken = await registerAndAuthenticate();
    const originalReferences = await createEventBookingReferences();
    const additionalReferences = await createEventBookingReferences();
    const originalEventBooking = await createEventBookingRecord(originalReferences);
    const additionalEventBooking = await createEventBookingRecord(additionalReferences);
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      eventBookingIds: [originalEventBooking.id],
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildAssociateEventBookingsPayload(
          [additionalEventBooking.id],
          [originalEventBooking.id],
        ),
      );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      additionalEventBooking.id,
      originalEventBooking.id,
    ].sort());
  });

  it("deduplicates event booking ids when associating bookings", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const firstEventBooking = await createEventBookingRecord(firstReferences);
    const secondEventBooking = await createEventBookingRecord(secondReferences);
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildAssociateEventBookingsPayload([
          firstEventBooking.id,
          firstEventBooking.id,
          secondEventBooking.id,
        ]),
      );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      firstEventBooking.id,
      secondEventBooking.id,
    ].sort());
  });

  it("is idempotent when associating already linked event bookings", async () => {
    const accessToken = await registerAndAuthenticate();
    const firstReferences = await createEventBookingReferences();
    const secondReferences = await createEventBookingReferences();
    const firstEventBooking = await createEventBookingRecord(firstReferences);
    const secondEventBooking = await createEventBookingRecord(secondReferences);
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      eventBookingIds: [firstEventBooking.id],
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildAssociateEventBookingsPayload(
          [firstEventBooking.id, secondEventBooking.id],
          [firstEventBooking.id],
        ),
      );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.customerInteraction.eventBookingIds, [
      firstEventBooking.id,
      secondEventBooking.id,
    ].sort());
  });

  it("updates a customer interaction ignored state to true", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload(true));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.id, existingCustomerInteraction.id);
    assert.equal(response.body.customerInteraction.ignored, true);

    const storedCustomerInteraction = await prisma.customerInteraction.findUnique({
      where: {
        id: existingCustomerInteraction.id,
      },
      select: {
        ignored: true,
      },
    });

    assert.deepEqual(storedCustomerInteraction, { ignored: true });
  });

  it("updates a customer interaction ignored state back to false", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      ignored: true,
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildIgnoreCustomerInteractionPayload(false));

    assert.equal(response.status, 200);
    assert.equal(response.body.customerInteraction.ignored, false);

    const storedCustomerInteraction = await prisma.customerInteraction.findUnique({
      where: {
        id: existingCustomerInteraction.id,
      },
      select: {
        ignored: true,
      },
    });

    assert.deepEqual(storedCustomerInteraction, { ignored: false });
  });

  it("refuses to ignore an interaction once it is linked to an event booking", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);
    const existingCustomerInteraction = await createCustomerInteractionRecord({
      eventBookingIds: [eventBooking.id],
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildIgnoreCustomerInteractionPayload(
          true,
          [eventBooking.id],
          existingCustomerInteraction.updatedAt.toISOString(),
        ),
      );

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot ignore a customer interaction linked to an event booking.",
    );
    const stored = await prisma.customerInteraction.findUniqueOrThrow({
      where: { id: existingCustomerInteraction.id },
    });
    assert.equal(stored.ignored, false);
  });

  it("rejects a stale ignore mutation without changing the interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();
    await prisma.customerInteraction.update({
      where: { id: existingCustomerInteraction.id },
      data: { occurredAt: new Date("2026-04-20T12:00:00.000Z") },
    });

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildIgnoreCustomerInteractionPayload(
          true,
          [],
          existingCustomerInteraction.updatedAt.toISOString(),
        ),
      );

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "Customer interaction changed. Reload and retry.");
    const stored = await prisma.customerInteraction.findUniqueOrThrow({
      where: { id: existingCustomerInteraction.id },
    });
    assert.equal(stored.ignored, false);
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

  it("returns not found when associating event bookings for an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createEventBookingReferences();
    const eventBooking = await createEventBookingRecord(references);

    const response = await api
      .patch(`/customer-interactions/${crypto.randomUUID()}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload([eventBooking.id]));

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

  it("rejects association requests without eventBookingIds", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({});

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds must be an array.");
  });

  it("rejects association requests without expectedEventBookingIds", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ eventBookingIds: [] });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedEventBookingIds must be an array.");
  });

  it("requires expectedUpdatedAt on link and ignore mutations", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const linkResponse = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ eventBookingIds: [], expectedEventBookingIds: [] });
    const ignoreResponse = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/ignore`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ ignored: true, expectedEventBookingIds: [] });

    assert.equal(linkResponse.status, 400);
    assert.equal(
      linkResponse.body.error,
      "expectedUpdatedAt must be a valid ISO-8601 datetime string.",
    );
    assert.equal(ignoreResponse.status, 400);
    assert.equal(
      ignoreResponse.body.error,
      "expectedUpdatedAt must be a valid ISO-8601 datetime string.",
    );
  });

  it("rejects full interaction updates without expectedEventBookingIds", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        interactionType: CustomerInteractionType.PHONE_IN,
        occurredAt: "2026-04-19T11:15:00.000Z",
        eventBookingIds: [],
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedEventBookingIds must be an array.");
  });

  it("requires expectedUpdatedAt on full interaction updates", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .put(`/customer-interactions/${existingCustomerInteraction.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        interactionType: CustomerInteractionType.PHONE_IN,
        occurredAt: "2026-04-19T11:15:00.000Z",
        eventBookingIds: [],
        expectedEventBookingIds: [],
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "expectedUpdatedAt must be a valid ISO-8601 datetime string.",
    );
  });

  it("rejects association requests with a non-array eventBookingIds value", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload("not-an-array"));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds must be an array.");
  });

  it("rejects association requests with invalid event booking ids", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload([null]));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingIds[0] is required.");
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

  it("returns not found when associating an unknown event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildAssociateEventBookingsPayload([crypto.randomUUID()]));

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("requires authentication when associating event bookings", async () => {
    const existingCustomerInteraction = await createCustomerInteractionRecord();

    const response = await api
      .patch(`/customer-interactions/${existingCustomerInteraction.id}/event-bookings`)
      .send(buildAssociateEventBookingsPayload([]));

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
        occurredAt: new Date(),
        callerNumber: "9876543210",
        receiverNumber: "9123456780",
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

  it("returns not found when deleting an unknown customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .delete(`/customer-interactions/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });
});
