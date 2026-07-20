import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GoogleCloudCallRecordStorage,
  type CallRecordingObject,
} from "../src/call-record/call-record-storage.js";

const collect = async (
  objects: AsyncIterable<CallRecordingObject>,
): Promise<CallRecordingObject[]> => {
  const collected: CallRecordingObject[] = [];

  for await (const object of objects) {
    collected.push(object);
  }

  return collected;
};

describe("GoogleCloudCallRecordStorage", () => {
  it("creates one bucket handle per gateway and reuses it across prefixes", async () => {
    let bucketCalls = 0;
    const requestedBucketNames: string[] = [];
    const requestedQueries: Array<{ prefix: string; pageToken?: string }> = [];

    const storageClient = {
      bucket(name: string) {
        bucketCalls += 1;
        requestedBucketNames.push(name);

        return {
          async getFiles({
            prefix,
            pageToken,
          }: {
            prefix?: string;
            pageToken?: string;
          }) {
            requestedQueries.push({
              prefix: prefix ?? "",
              ...(pageToken === undefined ? {} : { pageToken }),
            });

            if (prefix?.includes("incoming") && pageToken === undefined) {
              return [
                [
                  {
                    name: `${prefix}first.mp3`,
                    metadata: { timeCreated: "2026-07-20T10:00:00.000Z" },
                  },
                  {
                    name: `${prefix}invalid-date.mp3`,
                    metadata: { timeCreated: "not-a-date" },
                  },
                ],
                { pageToken: "incoming-page-2" },
              ];
            }

            if (pageToken === "incoming-page-2") {
              return [
                [
                  {
                    name: undefined,
                    metadata: {},
                  },
                ],
                {},
              ];
            }

            return [
              [
                {
                  name: `${prefix}recording.mp3`,
                  metadata: { timeCreated: "2026-07-20T10:00:00.000Z" },
                },
              ],
              {},
            ];
          },
        };
      },
    } as unknown as ConstructorParameters<typeof GoogleCloudCallRecordStorage>[0];

    const gateway = new GoogleCloudCallRecordStorage(storageClient);

    const incoming = await collect(gateway.listObjects("call-recordings/incoming/2026/07/20/"));
    const outgoing = await collect(gateway.listObjects("call-recordings/outgoing/2026/07/20/"));

    assert.equal(bucketCalls, 1);
    assert.deepEqual(requestedBucketNames, ["vedika-494214.firebasestorage.app"]);
    assert.deepEqual(requestedQueries, [
      { prefix: "call-recordings/incoming/2026/07/20/" },
      {
        prefix: "call-recordings/incoming/2026/07/20/",
        pageToken: "incoming-page-2",
      },
      { prefix: "call-recordings/outgoing/2026/07/20/" },
    ]);
    assert.equal(incoming[0]?.path, "call-recordings/incoming/2026/07/20/first.mp3");
    assert.equal(incoming[0]?.timeCreated?.toISOString(), "2026-07-20T10:00:00.000Z");
    assert.deepEqual(incoming.slice(1), [
      {
        path: "call-recordings/incoming/2026/07/20/invalid-date.mp3",
        timeCreated: null,
      },
      { path: null, timeCreated: null },
    ]);
    assert.equal(outgoing[0]?.path, "call-recordings/outgoing/2026/07/20/recording.mp3");
  });
});
