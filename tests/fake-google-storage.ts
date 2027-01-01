import type { KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { CRC32C, Storage } from "@google-cloud/storage";

export type FakeStorageObject = {
  body: Buffer;
  contentType?: string;
  cacheControl?: string;
  metadata: Record<string, string>;
  generation: string;
  metageneration: string;
  timeCreated: string;
};

type NewFakeStorageObject = Partial<Omit<FakeStorageObject, "body">> & { body?: Buffer | string };

export type FakeGoogleStorage = {
  url: string;
  /** Requests to the storage API, for an upload without the content. Requests to signed links aren't recorded. */
  apiRequests: { method: string; url: URL; body: string }[];
  addObject(bucket: string, name: string, object?: NewFakeStorageObject): FakeStorageObject;
  getObject(bucket: string, name: string): FakeStorageObject | undefined;
  /** With a method, the next request with that method. */
  failNextApiRequest(statusCode: number, method?: string): void;
  /** Reads nothing of the next upload to the storage API until `release` is called. `started` ends when it arrives. */
  holdNextUpload(): { started: Promise<void>; release: () => void };
  /** Closes the connection of the next upload to the storage API without reading it or answering. */
  closeNextUpload(): void;
  /** Forgets all files and recorded requests. */
  reset(): void;
  close(): Promise<void>;
};

class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

const pageSize = 1_000;

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
};

/** The two parts of an upload in one request: the description of the file as JSON, then its content. */
const readUploadParts = (request: IncomingMessage, body: Buffer): { description: string; content: Buffer } => {
  const boundary = /^multipart\/related; boundary=(.+)$/.exec(request.headers["content-type"] ?? "")?.[1];
  const separator = `\r\n--${boundary}`;
  const blankLine = "\r\n\r\n";
  const descriptionStart = body.indexOf(blankLine) + blankLine.length;
  const descriptionEnd = body.indexOf(separator, descriptionStart);
  const contentStart = body.indexOf(blankLine, descriptionEnd) + blankLine.length;
  const contentEnd = body.lastIndexOf(`${separator}--`);

  if (contentEnd < contentStart) {
    throw new RequestError(400, "The upload isn't complete.");
  }

  return {
    description: body.subarray(descriptionStart, descriptionEnd).toString(),
    content: body.subarray(contentStart, contentEnd),
  };
};

const getChecksum = (body: Buffer): string => {
  const checksum = new CRC32C();
  checksum.update(body);
  return checksum.toString();
};

const sendJson = (response: ServerResponse, statusCode: number, value: unknown): void => {
  response.writeHead(statusCode, { "content-type": "application/json" }).end(JSON.stringify(value));
};

const serializeObject = (bucket: string, name: string, { body, metadata, ...object }: FakeStorageObject) => ({
  kind: "storage#object",
  bucket,
  name,
  size: String(body.length),
  ...object,
  ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
});

// Checks which headers a signature covers and when it ends, but not the signature itself: the server doesn't know the key.
const checkSignature = (request: IncomingMessage, url: URL): void => {
  const signedHeaders = url.searchParams.get("X-Goog-SignedHeaders")?.split(";") ?? [];
  const signedAt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(url.searchParams.get("X-Goog-Date") ?? "");

  if (!url.searchParams.get("X-Goog-Signature") || !signedHeaders.includes("host") || signedAt === null) {
    throw new RequestError(403, "The link isn't signed.");
  }

  const [, year, month, day, hour, minute, second] = signedAt;
  const signedTime = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);

  if (Date.now() >= signedTime + Number(url.searchParams.get("X-Goog-Expires")) * 1_000) {
    throw new RequestError(400, "The link has expired.");
  }

  const missingHeader = signedHeaders.find((name) => request.headers[name] === undefined);

  if (missingHeader !== undefined) {
    throw new RequestError(403, `The signed header ${missingHeader} is missing.`);
  }

  const unsignedHeader = Object.keys(request.headers).find(
    (name) => name.startsWith("x-goog-") && !signedHeaders.includes(name),
  );

  if (unsignedHeader !== undefined) {
    throw new RequestError(403, `The header ${unsignedHeader} isn't signed.`);
  }
};

const parseRange = (range: string | undefined, size: number): { start: number; end: number } | null => {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(range ?? "") ?? [];

  if (!first && !last) {
    return null;
  }

  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;

  if (start > end) {
    throw new RequestError(416, "The range is outside the file.");
  }

  return { start, end };
};

const sendObject = (request: IncomingMessage, response: ServerResponse, object: FakeStorageObject): void => {
  const { body, contentType, cacheControl, metadata } = object;
  const range = parseRange(request.headers.range, body.length);
  const content = range === null ? body : body.subarray(range.start, range.end + 1);

  response
    .writeHead(range === null ? 200 : 206, {
      "accept-ranges": "bytes",
      "content-length": content.length,
      "content-type": contentType ?? "application/octet-stream",
      ...(cacheControl === undefined ? {} : { "cache-control": cacheControl }),
      ...(range === null ? {} : { "content-range": `bytes ${range.start}-${range.end}/${body.length}` }),
      ...Object.fromEntries(Object.entries(metadata).map(([name, value]) => [`x-goog-meta-${name}`, value])),
    })
    .end(content);
};

/** Signs with the given key, because without one the library asks Google to sign. */
export const connectToFakeGoogleStorage = (google: FakeGoogleStorage, privateKey: KeyObject): Storage =>
  new Storage({
    apiEndpoint: google.url,
    projectId: "test",
    credentials: {
      client_email: "test@example.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    },
    retryOptions: { autoRetry: false },
  });

/**
 * A small stand-in for Google Cloud Storage, for the tests and for work on this computer. It keeps its files in memory.
 * Port 0 picks a free port.
 */
export const startFakeGoogleStorage = async (port: number): Promise<FakeGoogleStorage> => {
  const buckets = new Map<string, Map<string, FakeStorageObject>>();
  const apiRequests: FakeGoogleStorage["apiRequests"] = [];
  let nextFailure: { statusCode: number; method?: string } | null = null;
  let nextHold: { start: () => void; released: Promise<void> } | null = null;
  let closesNextUpload = false;
  let lastGeneration = Date.now() * 1_000;

  const getObject = (bucket: string, name: string) => buckets.get(bucket)?.get(name);

  const requireObject = (bucket: string, name: string): FakeStorageObject => {
    const object = getObject(bucket, name);

    if (object === undefined) {
      throw new RequestError(404, "No such object.");
    }

    return object;
  };

  const addObject: FakeGoogleStorage["addObject"] = (bucket, name, { body = "", metadata, ...object } = {}) => {
    lastGeneration += 1;
    const added: FakeStorageObject = {
      metadata: { ...metadata },
      generation: String(lastGeneration),
      metageneration: "1",
      timeCreated: new Date().toISOString(),
      ...object,
      body: Buffer.from(body),
    };
    buckets.set(bucket, (buckets.get(bucket) ?? new Map<string, FakeStorageObject>()).set(name, added));
    return added;
  };

  const listObjects = (bucket: string, url: URL) => {
    const prefix = url.searchParams.get("prefix") ?? "";
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const found = [...(buckets.get(bucket) ?? [])]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([first], [second]) => (first < second ? -1 : 1));
    const end = start + pageSize;

    return {
      kind: "storage#objects",
      items: found.slice(start, end).map(([name, object]) => serializeObject(bucket, name, object)),
      ...(end < found.length ? { nextPageToken: String(end) } : {}),
    };
  };

  const assertUnchanged = ({ generation, metageneration }: FakeStorageObject, url: URL): void => {
    const expectedGeneration = url.searchParams.get("ifGenerationMatch") ?? generation;
    const expectedMetageneration = url.searchParams.get("ifMetagenerationMatch") ?? metageneration;

    if (expectedGeneration !== generation || expectedMetageneration !== metageneration) {
      throw new RequestError(412, "The object was changed.");
    }
  };

  const updateObject = (object: FakeStorageObject, url: URL, body: string): void => {
    const { metadata = {} } = JSON.parse(body) as { metadata?: Record<string, string | null> };

    for (const [name, value] of Object.entries(metadata)) {
      if (value === null) {
        delete object.metadata[name];
      } else {
        object.metadata[name] = value;
      }
    }

    object.metageneration = String(Number(object.metageneration) + 1);
  };

  const recordApiRequest = (method: string, url: URL, body: string): void => {
    apiRequests.push({ method, url, body });

    if (nextFailure !== null && (nextFailure.method ?? method) === method) {
      const { statusCode } = nextFailure;
      nextFailure = null;
      throw new RequestError(statusCode, "The request was refused.");
    }
  };

  const handleApiUpload = async (request: IncomingMessage, response: ServerResponse, url: URL, bucket: string) => {
    const hold = nextHold;
    nextHold = null;
    hold?.start();
    await hold?.released;

    if (closesNextUpload) {
      closesNextUpload = false;
      return request.destroy();
    }

    const { description, content } = readUploadParts(request, await readBody(request));
    recordApiRequest(request.method ?? "", url, description);

    const name = url.searchParams.get("name");
    const generation = url.searchParams.get("ifGenerationMatch");

    if (request.method !== "POST" || url.searchParams.get("uploadType") !== "multipart" || !name) {
      throw new RequestError(400, "Only uploads in one request are supported.");
    }

    if (generation !== null && generation !== (getObject(bucket, name)?.generation ?? "0")) {
      throw new RequestError(412, "The object was changed.");
    }

    const { contentType, cacheControl, metadata } = JSON.parse(description) as NewFakeStorageObject;
    const object = addObject(bucket, name, { body: content, contentType, cacheControl, metadata });

    // The library deletes the file again when the checksum isn't that of what it sent.
    return sendJson(response, 200, { ...serializeObject(bucket, name, object), crc32c: getChecksum(object.body) });
  };

  const handleApiRequest = async (request: IncomingMessage, response: ServerResponse, url: URL, path: string) => {
    const method = request.method ?? "";
    const body = (await readBody(request)).toString();
    recordApiRequest(method, url, body);

    const [bucket = "", , name] = path.split("/").map(decodeURIComponent);

    if (name === undefined && method === "GET") {
      return sendJson(response, 200, listObjects(bucket, url));
    }

    const object = requireObject(bucket, name ?? "");

    assertUnchanged(object, url);

    if (method === "DELETE") {
      buckets.get(bucket)?.delete(name ?? "");
      return response.writeHead(204).end();
    }

    if (method === "PATCH") {
      updateObject(object, url, body);
    } else if (method !== "GET") {
      throw new RequestError(405, "The method isn't supported.");
    }

    return sendJson(response, 200, serializeObject(bucket, name ?? "", object));
  };

  const saveUpload = async (request: IncomingMessage, bucket: string, name: string): Promise<void> => {
    const body = await readBody(request);
    const { headers } = request;
    const [smallest, largest] = String(headers["x-goog-content-length-range"] ?? "").split(",").map(Number);
    const stored = getObject(bucket, name);
    const generation = headers["x-goog-if-generation-match"];
    const metageneration = headers["x-goog-if-metageneration-match"];

    if (largest !== undefined && (body.length < smallest! || body.length > largest)) {
      throw new RequestError(400, "The file doesn't have the signed size.");
    }

    if (
      (generation !== undefined && generation !== (stored?.generation ?? "0")) ||
      (metageneration !== undefined && metageneration !== stored?.metageneration)
    ) {
      throw new RequestError(412, "The object was changed.");
    }

    const metadataPrefix = "x-goog-meta-";
    addObject(bucket, name, {
      body,
      contentType: headers["content-type"],
      cacheControl: headers["cache-control"],
      metadata: Object.fromEntries(
        Object.entries(headers)
          .filter(([header]) => header.startsWith(metadataPrefix))
          .map(([header, value]) => [header.slice(metadataPrefix.length), String(value)]),
      ),
    });
  };

  const handleSignedRequest = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    checkSignature(request, url);
    const [bucket = "", ...nameParts] = url.pathname.slice(1).split("/").map(decodeURIComponent);
    const name = nameParts.join("/");

    if (request.method === "PUT") {
      await saveUpload(request, bucket, name);
      return response.writeHead(200).end();
    }

    if (request.method !== "GET") {
      throw new RequestError(405, "The method isn't supported.");
    }

    return sendObject(request, response, requireObject(bucket, name));
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const uploadBucket = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)?.[1];

      if (uploadBucket !== undefined) {
        return await handleApiUpload(request, response, url, decodeURIComponent(uploadBucket));
      }

      const apiPath = /^(?:\/storage\/v1)?\/b\/(.+)$/.exec(url.pathname)?.[1];

      await (apiPath === undefined
        ? handleSignedRequest(request, response, url)
        : handleApiRequest(request, response, url, apiPath));
    } catch (error) {
      const statusCode = error instanceof RequestError ? error.statusCode : 500;
      const message = error instanceof Error ? error.message : "The request failed.";
      sendJson(response, statusCode, { error: { code: statusCode, message } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(port, "127.0.0.1", resolve);
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    apiRequests,
    addObject,
    getObject,
    failNextApiRequest: (statusCode, method) => {
      nextFailure = { statusCode, method };
    },
    holdNextUpload: () => {
      let start = () => {};
      let release = () => {};
      const started = new Promise<void>((resolve) => (start = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      nextHold = { start, released };
      return { started, release };
    },
    closeNextUpload: () => {
      closesNextUpload = true;
    },
    reset: () => {
      buckets.clear();
      apiRequests.length = 0;
      nextFailure = null;
      nextHold = null;
      closesNextUpload = false;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};
