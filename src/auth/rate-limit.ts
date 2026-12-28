import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";

import type { RequestHandler } from "express";

import { HttpError } from "./http-error.js";

type RateLimitEntry = {
  count: number;
  expiresAt: number;
};

export type ResettableRateLimitMiddleware = RequestHandler & {
  reset: () => void;
};

const tooManyAttemptsMessage = "Too many authentication attempts. Please try again later.";

// One IPv6 caller usually controls a whole /64, so all of its addresses share a key.
const toAddressKey = (address: string): string => {
  const [addressWithoutZone = ""] = address.split("%");

  if (!isIPv6(addressWithoutZone)) {
    return address;
  }

  // URL writes every form of an IPv6 address the same way, in hexadecimal and with "::" for zeros.
  const { hostname } = new URL(`http://[${addressWithoutZone}]`);
  const [head = [], tail = []] = hostname
    .slice(1, -1)
    .split("::")
    .map((part) => part.split(":").filter(Boolean));
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];

  // ::ffff:a.b.c.d is an IPv4 address.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups
      .slice(6)
      .map((group) => Number.parseInt(group, 16))
      .flatMap((value) => [value >> 8, value & 0xff])
      .join(".");
  }

  return `${groups.slice(0, 4).join(":")}::/64`;
};

export const createRateLimitMiddleware = ({
  name,
  windowMs,
  maxRequests,
}: {
  name: string;
  windowMs: number;
  maxRequests: number;
}): ResettableRateLimitMiddleware => {
  const entries = new Map<string, RateLimitEntry>();

  const middleware: ResettableRateLimitMiddleware = (request, _response, next) => {
    const now = Date.now();

    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) {
        entries.delete(key);
      }
    }

    const key = `${name}:${toAddressKey(request.ip ?? request.socket.remoteAddress ?? "unknown")}`;
    const entry = entries.get(key);

    if (!entry || entry.expiresAt <= now) {
      entries.set(key, {
        count: 1,
        expiresAt: now + windowMs,
      });
      next();
      return;
    }

    if (entry.count >= maxRequests) {
      next(new HttpError(429, tooManyAttemptsMessage));
      return;
    }

    entry.count += 1;
    next();
  };

  middleware.reset = () => {
    entries.clear();
  };

  return middleware;
};

const loginFailureWindowMs = 15 * 60 * 1000;
const maxLoginFailures = 10;
const maxTrackedIdentifiers = 10_000;

// Oldest first, because an entry keeps its place while its count goes up.
const loginFailureEntries = new Map<string, RateLimitEntry>();

// Keeps every key short: an email address can be as long as the request body allows, and 10,000 of
// those would use up the server's memory.
const toEntryKey = (identifier: string): string => createHash("sha256").update(identifier).digest("base64url");

const dropExpiredLoginFailures = (now: number): void => {
  for (const [key, { expiresAt }] of loginFailureEntries) {
    if (expiresAt > now) {
      return;
    }

    loginFailureEntries.delete(key);
  }
};

// Counts failed sign-ins and password changes per normalised phone number or email address, whatever network they
// come from.
export const loginFailures = {
  assertAllowed(identifier: string): void {
    dropExpiredLoginFailures(Date.now());

    if ((loginFailureEntries.get(toEntryKey(identifier))?.count ?? 0) >= maxLoginFailures) {
      throw new HttpError(429, tooManyAttemptsMessage);
    }
  },

  recordFailure(identifier: string): void {
    const now = Date.now();
    dropExpiredLoginFailures(now);

    const key = toEntryKey(identifier);
    const entry = loginFailureEntries.get(key);

    if (entry) {
      entry.count += 1;
      return;
    }

    if (loginFailureEntries.size >= maxTrackedIdentifiers) {
      const [oldestKey] = loginFailureEntries.keys();
      loginFailureEntries.delete(oldestKey!);
    }

    loginFailureEntries.set(key, { count: 1, expiresAt: now + loginFailureWindowMs });
  },

  clear(identifier: string): void {
    loginFailureEntries.delete(toEntryKey(identifier));
  },

  reset(): void {
    loginFailureEntries.clear();
  },
};
