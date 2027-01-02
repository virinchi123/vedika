import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { api, registerAndAuthenticate, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

// Every list with a cursor: its path, the cursor's date and id fields, and what else it needs.
const lists: Array<[path: string, dateField: string, idField: string, otherFields?: object, query?: object]> = [
  ["/users", "createdAt", "id"],
  ["/service-categories", "createdAt", "id"],
  ["/event-statuses", "createdAt", "id"],
  ["/service-providers", "createdAt", "id"],
  ["/event-bookings", "createdAt", "id"],
  ["/event-bookings/booked-services", "bookingStart", "id"],
  ["/payments", "createdAt", "id"],
  ["/followups", "createdAt", "id"],
  ["/call-records", "occurredAt", "id"],
  ["/customer-interactions", "occurredAt", "id"],
  [
    "/calendar-events",
    "date",
    "objectId",
    { type: "followup" },
    { fromDate: "2026-04-01", toDate: "2026-04-30" },
  ],
];

const validDate = "2026-04-20T10:00:00.000Z";

describe("list cursors", () => {
  for (const [path, dateField, idField, otherFields = {}, query = {}] of lists) {
    it(`are checked before ${path} uses them`, async () => {
      const accessToken = await registerAndAuthenticate();
      const list = (cursor: unknown) =>
        api
          .get(path)
          .query({ ...query, cursor: Buffer.from(JSON.stringify(cursor)).toString("base64url") })
          .set("Authorization", `Bearer ${accessToken}`);
      const buildCursor = (date: string, id: string) => ({ ...otherFields, [dateField]: date, [idField]: id });

      assert.equal((await list(buildCursor(validDate, "some-id"))).status, 200);

      for (const cursor of [
        null,
        buildCursor("never", "some-id"),
        buildCursor("0000-01-01T00:00:00.000Z", "some-id"),
        buildCursor(validDate, "some\0id"),
      ]) {
        const response = await list(cursor);

        assert.equal(response.status, 400, JSON.stringify(cursor));
        assert.deepEqual(response.body, { error: "cursor must be a valid cursor." });
      }
    });
  }

  for (const [path, dateField] of lists.filter(([path]) => path !== "/calendar-events")) {
    it(`need an id for ${path}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const error = dateField === "createdAt" ? "cursor.id is required." : "cursor must be a valid cursor.";

      for (const id of [undefined, " "]) {
        const response = await api
          .get(path)
          .query({ cursor: Buffer.from(JSON.stringify({ [dateField]: validDate, id })).toString("base64url") })
          .set("Authorization", `Bearer ${accessToken}`);

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, { error });
      }
    });
  }
});

// The app reads these from the first item to the last.
const wholeLists = ["/event-bookings", "/followups"];

describe("list limits", () => {
  // The tests of booked-services count its events, because that list doesn't give its limit.
  for (const [path, , , , query = {}] of lists.filter(([path]) => path !== "/event-bookings/booked-services")) {
    const maxLimit = wholeLists.includes(path) ? 500 : 100;

    it(`are 20 by default and at most ${maxLimit} for ${path}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const getLimit = async (limit?: number) => {
        const response = await api
          .get(path)
          .query({ ...query, limit })
          .set("Authorization", `Bearer ${accessToken}`);

        assert.equal(response.status, 200, response.text);

        return response.body.pageInfo.limit;
      };

      assert.equal(await getLimit(), 20);
      assert.equal(await getLimit(maxLimit), maxLimit);
      assert.equal(await getLimit(maxLimit + 1), maxLimit);
    });
  }
});
