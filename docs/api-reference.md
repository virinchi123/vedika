# Vedika API Reference

Vedika exposes `59` JSON endpoints: `1` health check, `5` auth routes, and `53` protected business routes.

## Shared Conventions

- Base URL: the app defaults to `http://localhost:3000`, but the port is configurable.
- Content type: request and response bodies are JSON unless an endpoint returns `204 No Content`.
- Error envelope:

```json
{
  "error": "Human-readable message"
}
```

- Protected endpoints require `Authorization: Bearer <accessToken>`.
- `POST /event-bookings` and `POST /payments` accept an optional `Idempotency-Key` header for durable, retry-safe creation.
- `POST /services/{id}/financial-batches` requires an `Idempotency-Key` header and applies the entire financial edit atomically.
- Missing or malformed bearer tokens return `401` with `Invalid or missing access token.`.
- Expired or invalid bearer tokens return `401` with `Invalid or expired access token.`.
- List endpoints sort by `createdAt` descending, then `id` descending.
- Cursor pagination:
  - Query params: `limit?: integer`, `cursor?: string`
  - Default `limit`: `20`
  - Max `limit`: `100`
  - `cursor` is opaque and should be treated as an unreadable string
- Date and time formats:
  - Datetimes use ISO-8601 UTC strings such as `2026-04-20T10:00:00.000Z`
  - Device-local calendar ranges should be converted to explicit half-open `fromInstant` / `beforeInstant` ISO bounds
  - Legacy `fromDate` and `toDate` filters use inclusive UTC `YYYY-MM-DD` days
  - `defaultStartTime` responses use `HH:mm:ss`
  - `defaultStartTime` updates accept `HH:mm` or `HH:mm:ss`
- Resource `PUT` endpoints are full replacements unless the endpoint explicitly documents additive,
  exact-link-replacement, or transactional bulk behavior.
- Blank optional strings are usually normalized to `null`.
- Values stored in `Decimal(10,2)` money columns cannot exceed `99999999.99`. Payment amounts must
  also be greater than zero; editable service terms may be zero or null.
- Omitted relationship arrays behave as empty arrays for:
  - `serviceProviderIds` on event-booking create
  - `eventBookingIds` on customer-interaction create and update
- `PUT /event-bookings/{id}` requires `serviceProviderIds`. Values are additive by default. Set
  `replaceServiceProviders: true` for exact replacement; only then does `[]` clear all providers.
- Full `PUT` updates for event statuses, event types, service providers, event bookings, customer interactions, and payments require the resource's
  observed `expectedUpdatedAt`. Customer-interaction link and ignore mutations require both the
  observed link set and `expectedUpdatedAt`; stale mutations return `409`.

## Shared Shapes

### User

```json
{
  "id": "uuid",
  "emailAddress": "person@example.com",
  "phoneNumber": null,
  "createdAt": "2026-04-12T10:00:00.000Z",
  "updatedAt": "2026-04-12T10:00:00.000Z"
}
```

### PageInfo

```json
{
  "limit": 20,
  "hasNextPage": false,
  "nextCursor": null
}
```

## Enums

- `EventBookingMode`: `PHONE_IN`, `PHONE_OUT`, `WALK_IN`
- `CustomerInteractionType`: `WALK_IN`, `PHONE_IN`, `PHONE_OUT`, `MISSED_CALL`
- `FollowupType`: `BOOKING`, `SERVICE`
- `PaymentMode`: `CASH`, `BANK_TRANSFER`, `UPI`
- `PaymentPurpose`: `CUSTOMER_RECEIPT`, `COMMISSION_PAYOUT`, `LEGACY_UNCLASSIFIED` (read-only migration state)
- `CalendarEventType`: `event_booking`, `followup`

## Health

### GET /health

Returns a simple liveness payload with the current server timestamp.

- Auth: none
- Request: no path params, query params, or body
- Success `200`:

```json
{
  "status": "ok",
  "timestamp": "2026-04-12T10:00:00.000Z"
}
```

- Common errors: none expected during normal operation

## Auth

### POST /auth/register

Creates a new user account and immediately opens an authenticated session only when public
registration is enabled in a non-production environment. It is disabled by default in development,
enabled by default only for tests, and permanently disabled in production even if
`ALLOW_PUBLIC_REGISTRATION=true`. Production accounts are provisioned administratively.

- Auth: none
- Request body:

```json
{
  "emailAddress": "person@example.com",
  "password": "password123",
  "deviceName": "Pixel 9"
}
```

- Success `201`:

```json
{
  "accessToken": "jwt",
  "accessTokenExpiresAtMs": 1776593700000,
  "refreshToken": "opaque-refresh-token",
  "refreshTokenExpiresAtMs": 1779184800000,
  "sessionGeneration": 0,
  "user": {
    "id": "uuid",
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid email, password, or string field types
  - `403` public registration is disabled
  - `409` duplicate email address
  - `429` too many authentication attempts

### POST /auth/login

Authenticates an existing user and creates a new session. The response shape matches registration.

- Auth: none
- Request body:

```json
{
  "emailAddress": "person@example.com",
  "password": "password123",
  "deviceName": "iPhone 16"
}
```

- Success `200`:

```json
{
  "accessToken": "jwt",
  "accessTokenExpiresAtMs": 1776593700000,
  "refreshToken": "opaque-refresh-token",
  "refreshTokenExpiresAtMs": 1779184800000,
  "sessionGeneration": 0,
  "user": {
    "id": "uuid",
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid email, password, or string field types
  - `401` invalid email or password
  - `429` too many authentication attempts

### POST /auth/refresh

Rotates a refresh token in place and returns a new access token plus a new refresh token for the
same session. The client must persist a stable request id together with the token, generation, and
optional device name before sending. If a successful response is lost, replaying that exact request
within five minutes returns the same next refresh token, expiry, and generation (the access token may
be freshly signed). Recovery is limited to the immediately previous generation; a different request
id, generation, or device name is rejected, and the next successful rotation evicts the older replay.

- Auth: none
- Request body:

```json
{
  "refreshToken": "opaque-refresh-token",
  "refreshRequestId": "refresh-018fd950-5e8a-7f1c-b4aa-3c71b9f61d17",
  "sessionGeneration": 0,
  "deviceName": "Updated Device"
}
```

- Success `200`:

```json
{
  "accessToken": "jwt",
  "accessTokenExpiresAtMs": 1776594600000,
  "refreshToken": "new-opaque-refresh-token",
  "refreshTokenExpiresAtMs": 1779185700000,
  "sessionGeneration": 1,
  "user": {
    "id": "uuid",
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` missing or invalid refresh token, request id, or session-generation type
  - `401` invalid refresh token or a retry identity/generation/payload outside the bounded replay
  - `429` too many authentication attempts

### POST /auth/logout

Revokes the session identified by the supplied refresh token. During the five-minute recovery
window, the immediately previous token also identifies and revokes the rotated session. This route
is idempotent and returns `204` even if the token does not match an active session.

- Auth: none
- Request body:

```json
{
  "refreshToken": "opaque-refresh-token"
}
```

- Success `204`: no response body
- Common errors:
  - `400` missing or invalid `refreshToken` type

### GET /auth/me

Returns the currently authenticated user derived from the bearer token. The response never exposes `sessionId`.

- Auth: bearer access token required
- Request: no query params or body
- Success `200`:

```json
{
  "user": {
    "id": "uuid",
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `401` missing, malformed, expired, or invalid bearer token

## Event Statuses

### GET /event-statuses

Lists event statuses using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "eventStatuses": [
    {
      "id": "uuid",
      "name": "Pending",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token

### POST /event-statuses

Creates an event status.

- Auth: bearer access token required
- Request body (exactly this field; unknown fields return `400`):

```json
{
  "name": "Completed"
}
```

- Success `201`:

```json
{
  "eventStatus": {
    "id": "uuid",
    "name": "Completed",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `name`
  - `401` missing or invalid bearer token
  - `409` duplicate `name`

### PUT /event-statuses/{id}

Replaces an event status record using its observed version. Both fields are required.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Completed",
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "eventStatus": {
    "id": "uuid",
    "name": "Completed",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `name` or `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` event status not found
  - `409` duplicate `name` or stale `expectedUpdatedAt`

### DELETE /event-statuses/{id}

Deletes an event status by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` event status not found
  - `409` event status is still referenced by one or more event bookings

## Event Types

### GET /event-types

Lists event types using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "eventTypes": [
    {
      "id": "uuid",
      "name": "Conference",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token

### POST /event-types

Creates an event type. The server also creates a default booking configuration for the new event type, but the response only returns the event type.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Conference"
}
```

- Success `201`:

```json
{
  "eventType": {
    "id": "uuid",
    "name": "Conference",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `name`
  - `401` missing or invalid bearer token
  - `409` duplicate `name`

### PUT /event-types/{id}

Replaces an event type record using its observed version. Both fields are required.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Workshop",
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "eventType": {
    "id": "uuid",
    "name": "Workshop",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `name` or `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` event type not found
  - `409` duplicate `name` or stale `expectedUpdatedAt`

### DELETE /event-types/{id}

Deletes an event type by id. Its associated default booking configuration is also removed through the data model.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` event type not found
  - `409` event type is still referenced by one or more event bookings

## Service Providers

### GET /service-providers

Lists service providers using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "serviceProviders": [
    {
      "id": "uuid",
      "name": "Acme Services",
      "phoneNumber": "+91 98765 43210",
      "email": "contact@acme.com",
      "commissionRate": 22.5,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token

### POST /service-providers

Creates a service provider. Email addresses are normalized to lowercase, blank optional strings become `null`, and `commissionRate` accepts any numeric percentage from `0` to `100` inclusive.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Acme Services",
  "phoneNumber": "+91 98765 43210",
  "email": "contact@acme.com",
  "commissionRate": 12.5
}
```

- Success `201`:

```json
{
  "serviceProvider": {
    "id": "uuid",
    "name": "Acme Services",
    "phoneNumber": "+91 98765 43210",
    "email": "contact@acme.com",
    "commissionRate": 12.5,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid `name`, `phoneNumber`, `email`, or `commissionRate`
  - `401` missing or invalid bearer token
  - `409` duplicate `name` or `email`

### PUT /service-providers/{id}

Replaces a service provider record using its observed version. The write serializes with bulk commission-rate edits. `name`, `commissionRate`, and `expectedUpdatedAt` are required; blank optional strings become `null`.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Updated Services",
  "phoneNumber": null,
  "email": "new@example.com",
  "commissionRate": 17.5,
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "serviceProvider": {
    "id": "uuid",
    "name": "Updated Services",
    "phoneNumber": null,
    "email": "new@example.com",
    "commissionRate": 17.5,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `name`, invalid optional fields, invalid/missing `commissionRate`, or invalid/missing `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` service provider not found
  - `409` duplicate `name` or `email`, or stale `expectedUpdatedAt`

### PUT /service-providers/commission-rates

Updates multiple commission rates in one database transaction. Every item must include the
provider version observed when the settings screen loaded. The server locks the requested rows,
checks every `expectedUpdatedAt`, and changes none of them if any snapshot is stale. Successful
writes return provider records with versions newer than their preceding versions.

- Auth: bearer access token required
- Request body:

```json
{
  "rates": [
    {
      "serviceProviderId": "uuid-1",
      "commissionRate": 12.5,
      "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
    },
    {
      "serviceProviderId": "uuid-2",
      "commissionRate": 18.25,
      "expectedUpdatedAt": "2026-04-12T10:01:00.000Z"
    }
  ]
}
```

- Success `200`: `{ "serviceProviders": [] }` (updated provider records, including their new
  `updatedAt` values, are returned in request order)
- Common errors:
  - `400` empty/duplicate items, a missing/invalid `expectedUpdatedAt`, or a rate outside `0` to `100`
  - `401` missing or invalid bearer token
  - `404` one or more service providers not found; no rates are changed
  - `409` one or more `expectedUpdatedAt` values are stale; no rates are changed

### DELETE /service-providers/{id}

Deletes a service provider by id. The request is rejected if any `Service` or `Followup` rows still
reference the provider.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` service provider not found
  - `409` `Cannot delete service provider while services or followups reference it.`

## Files

### GET /files

Lists active registered files with cursor pagination. Retired cleanup tombstones are excluded;
`eventBookingId` optionally restricts the result to one booking.

- Auth: bearer access token required
- Query params: `limit?: integer`, `cursor?: string`, `eventBookingId?: string`
- Success `200`: `{ "files": [], "pageInfo": { "limit": 20, "hasNextPage": false, "nextCursor": null } }`
- Common errors:
  - `400` invalid pagination or booking filter
  - `401` missing or invalid bearer token

### POST /files

Creates a file directly linked to an event booking. This is the only file-create flow that requires `eventBookingId`. Existing file usage in call records, payments, and voice notes is unchanged.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "files/booking-notes.pdf",
  "extension": "pdf",
  "originalName": "booking-notes.pdf",
  "eventBookingId": "uuid"
}
```

- Success `201`:

```json
{
  "file": {
    "id": "uuid",
    "gcsPath": "files/booking-notes.pdf",
    "extension": "pdf",
    "originalName": "booking-notes.pdf",
    "eventBookingId": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid or missing `gcsPath`, `extension`, or `eventBookingId`
  - `401` missing or invalid bearer token
  - `404` referenced event booking not found
  - `409` duplicate `gcsPath`

### DELETE /files/{id}

Deletes an unreferenced active file. Files used by a payment proof, voice note, call record, or
service invoice cannot be deleted. Durable invoice-cleanup tombstones also cannot be deleted.

- Auth: bearer access token required
- Path params: `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` file not found
  - `409` file is still referenced

### GET /file-retirements

Lists the durable object-cleanup outbox created when a service invoice is replaced or removed.
The default `PENDING` view lets a cleanup worker recover work after a lost invoice response. The
`File` tombstone and unique `gcsPath` remain permanently, including after completion, so an old
object path can never be reused for unrelated content.

- Auth: bearer access token required
- Query params: `limit?: integer`, `cursor?: string`, `status?: PENDING | COMPLETED | ALL`
- Success `200`: `{ "fileRetirements": [], "pageInfo": { ... } }`
- Common errors:
  - `400` invalid pagination, cursor, or status
  - `401` missing or invalid bearer token

### POST /file-retirements/{id}/complete

After successfully deleting the retired object from storage, idempotently marks its durable cleanup
record complete. Repeating the request returns the already-completed record and does not remove the
tombstone.

- Auth: bearer access token required
- Path params: `id: string`
- Success `200`: `{ "fileRetirement": { ... } }`
- Common errors:
  - `401` missing or invalid bearer token
  - `404` file retirement not found

## Call Records

### GET /call-records

Lists imported call records using stable `occurredAt DESC, id DESC` cursor pagination. If
`phoneNumber` is supplied, the API normalizes it to a canonical Indian 10-digit form and returns
records whose `callerNumber` or `receiverNumber` matches. Use `customerInteractionId` to fetch calls
tagged to one interaction or `unlinkedOnly=true` to fetch only untagged calls; these two filters
cannot be combined.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `phoneNumber?: string`
  - `customerInteractionId?: string`
  - `unlinkedOnly?: boolean`
- Success `200`:

```json
{
  "callRecords": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "occurredAt": "2026-04-12T10:00:00.000Z",
      "callerNumber": "9876543210",
      "receiverNumber": "9123456780",
      "fileId": "uuid",
      "customerInteractionId": "uuid",
      "file": {
        "id": "uuid",
        "gcsPath": "call-recordings/incoming/2026/04/12/call-id__9876543210__9123456780.m4a",
        "extension": "m4a",
        "originalName": "call-id__9876543210__9123456780.m4a"
      }
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `phoneNumber`, or `unlinkedOnly`, or mutually exclusive link filters
  - `401` missing or invalid bearer token

### GET /call-records/{id}

Returns a call record by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "callRecord": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "occurredAt": "2026-04-12T10:00:00.000Z",
    "callerNumber": "9876543210",
    "receiverNumber": "9123456780",
    "fileId": "uuid",
    "customerInteractionId": "uuid",
    "file": {
      "id": "uuid",
      "gcsPath": "call-recordings/incoming/2026/04/12/call-id__9876543210__9123456780.m4a",
      "extension": "m4a",
      "originalName": "call-id__9876543210__9123456780.m4a"
    }
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `404` call record not found

### POST /call-records/sync

Synchronously imports Firebase call-recording metadata from the configured bucket. For every
`Asia/Kolkata` calendar date from `fromDate` through today, the backend lists both
`call-recordings/incoming/YYYY/MM/DD/` and `call-recordings/outgoing/YYYY/MM/DD/`. It reads object
metadata only and never downloads audio. `fromDate` is inclusive at midnight in `Asia/Kolkata`,
cannot be in the future, and cannot be more than one calendar year ago.

Alongside the scan counters, `callRecords` contains every persisted call whose `occurredAt` falls
within the requested Kolkata calendar range, ordered by `occurredAt DESC, id DESC`. This is a
database result, not only the rows created by the current scan, so a repeated sync returns the same
relevant records when every storage object is already imported. Each call includes the nested File
metadata needed for playback. The client can infer call direction from the exact `/incoming/` or
`/outgoing/` segment in `file.gcsPath`. Per-object failures are logged and represented only by the
aggregate `skipped` count.

The source `callId` is opaque but must be non-empty, must not contain `__`, must not have
leading or trailing whitespace, and must not be the URL dot segments `.` or `..`. Invalid IDs are
skipped so every imported CallRecord remains addressable through the ID-based API routes.

- Auth: bearer access token required
- Request body:

```json
{
  "fromDate": "2026-07-01"
}
```

- Success `200`:

```json
{
  "scanned": 42,
  "created": 12,
  "alreadyImported": 28,
  "skipped": 2,
  "callRecords": [
    {
      "id": "opaque-call-id",
      "createdAt": "2026-07-20T10:05:00.000Z",
      "updatedAt": "2026-07-20T10:05:00.000Z",
      "occurredAt": "2026-07-20T10:00:00.000Z",
      "callerNumber": "9876543210",
      "receiverNumber": "9123456780",
      "fileId": "uuid",
      "customerInteractionId": null,
      "file": {
        "id": "uuid",
        "gcsPath": "call-recordings/outgoing/2026/07/20/opaque-call-id__9876543210__9123456780.m4a",
        "extension": "m4a",
        "originalName": "opaque-call-id__9876543210__9123456780.m4a"
      }
    }
  ]
}
```

`scanned = created + alreadyImported + skipped`. `callRecords` is independent of those counters and
can contain records not encountered by the current scan, provided their occurrence time is in range.

- Common errors:
  - `400` invalid, future, or over-one-year-old `fromDate`, or an unsupported request field
  - `401` missing or invalid bearer token
  - `502` Firebase Storage listing or metadata failure
- `500` unexpected persistence failure

### POST /call-records/{id}/customer-interaction

Idempotently obtains the pathless phone interaction used to tag one fetched call. If the call is
unlinked, the backend creates the `CustomerInteraction` and associates the `CallRecord` in the same
database transaction. It derives `PHONE_IN` or `PHONE_OUT` from the exact canonical
`file.gcsPath` and copies `CallRecord.occurredAt`; the client does not supply either value.

If the call is already associated, `expectedCustomerInteractionId: null` is treated as recovery from
a possibly lost successful response and returns the current interaction. Supplying the current
non-null association also returns it. A different non-null expected id returns `409`. This makes a
retry safe without creating an undiscoverable duplicate interaction.

For a newly claimed call, the backend derives a stable interaction ID from the immutable CallRecord
ID. That call-to-interaction ownership link is permanent: it cannot be reassigned or cleared through
the association PATCH, and the interaction cannot be deleted while the call references it. User-visible
tag, retag, and untag operations change the interaction's event-booking links instead. This distinction
makes a retry with `expectedCustomerInteractionId: null` durable even after a first response is lost.

- Auth: bearer access token required
- Path params: `id: string`
- Request body (exactly this field; unknown fields return `400`):

```json
{
  "expectedCustomerInteractionId": null
}
```

- Success `200`:

```json
{
  "callRecord": {
    "id": "opaque-call-id",
    "createdAt": "2026-07-20T10:05:00.000Z",
    "updatedAt": "2026-07-20T10:06:00.000Z",
    "occurredAt": "2026-07-20T10:00:00.000Z",
    "callerNumber": "9876543210",
    "receiverNumber": "9123456780",
    "fileId": "uuid",
    "customerInteractionId": "interaction-uuid",
    "file": {
      "id": "uuid",
      "gcsPath": "call-recordings/incoming/2026/07/20/opaque-call-id__9876543210__9123456780.m4a",
      "extension": "m4a",
      "originalName": "opaque-call-id__9876543210__9123456780.m4a"
    }
  },
  "customerInteraction": {
    "id": "interaction-uuid",
    "createdAt": "2026-07-20T10:06:00.000Z",
    "updatedAt": "2026-07-20T10:06:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-07-20T10:00:00.000Z",
    "ignored": false,
    "eventBookingIds": [],
    "linkedEventBookings": [],
    "callRecordIds": ["opaque-call-id"],
    "voiceNoteId": null,
    "recordingFileId": null,
    "recordingGcsPath": null,
    "recordingExtension": null,
    "recordingOriginalName": null
  }
}
```

- Common errors:
  - `400` `expectedCustomerInteractionId` is omitted or invalid, or the body contains an unsupported field
  - `401` missing or invalid bearer token
  - `404` call record not found
  - `409` stale non-null expected association, or a missing/non-canonical recording path

### PATCH /call-records/{id}/customer-interaction

Associates, re-associates, or clears a fetched call record that has not been permanently claimed.
Both nullable ids are required: the target
`customerInteractionId` and the `expectedCustomerInteractionId` observed when the call was fetched.
The compare-and-set precondition prevents two users from silently overwriting each other's tag.
This route remains available for legacy/manual call associations. If the current association was
created by the atomic claim endpoint, the call owns that interaction permanently and changing the
association returns `409`; change its event-booking links to perform the user-visible tag/retag/untag.

- Auth: bearer access token required
- Path params: `id: string`
- Request body (exactly these two fields; unknown fields return `400`):

```json
{
  "customerInteractionId": "uuid",
  "expectedCustomerInteractionId": null
}
```

Send `customerInteractionId: null` to untag a call.

- Success `200`: the updated `callRecord` envelope
- Common errors:
  - `400` either required nullable association field is omitted or invalid, or the body contains an unsupported field
  - `401` missing or invalid bearer token
  - `404` call record or target customer interaction not found
  - `409` the call's current association differs from `expectedCustomerInteractionId`, or a claim-owned association is being changed

## Calendar Events

### GET /calendar-events

Lists merged calendar events for a bounded half-open instant range.

- Auth: bearer access token required
- Query params:
  - `fromInstant: ISO-8601 datetime` inclusive, required with `beforeInstant`
  - `beforeInstant: ISO-8601 datetime` exclusive, required with `fromInstant`
  - Legacy alternative: paired inclusive UTC `fromDate` / `toDate` values in `YYYY-MM-DD`
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "events": [
    {
      "date": "2026-04-11T09:30:00.000Z",
      "type": "event_booking",
      "objectId": "uuid"
    },
    {
      "date": "2026-04-12T10:00:00.000Z",
      "type": "followup",
      "objectId": "uuid"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` incomplete, mixed, invalid, empty, or reversed bounds
  - `401` missing or invalid bearer token

## Payments

### GET /payments

Lists payments using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `serviceId?: string`
  - `purpose?: CUSTOMER_RECEIPT | COMMISSION_PAYOUT | LEGACY_UNCLASSIFIED`
- Success `200`:

```json
{
  "payments": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "mode": "UPI",
      "purpose": "CUSTOMER_RECEIPT",
      "amount": "1200.00",
      "date": "2026-04-12",
      "serviceId": "uuid",
      "paymentProofFileId": "uuid",
      "paymentProofFile": {
        "id": "uuid",
        "gcsPath": "payment-proofs/receipt.png",
        "extension": "png",
        "originalName": "receipt.png"
      }
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

### POST /payments

Creates a payment linked to a service. `paymentProofFileId` is optional. `purpose` is required and
must be `CUSTOMER_RECEIPT` or `COMMISSION_PAYOUT`; the server never guesses which ledger a new
payment belongs to. A proof file, when supplied, must be linked to the same event booking as
the target Service.

For retry-safe creation, send a client-generated `Idempotency-Key` (1–255 characters; letters,
numbers, `.`, `_`, `:`, and `-`). The server stores the normalized payload hash and payment id in
the same transaction as the payment and Service-total adjustment. An identical retry returns the
same payment without changing the aggregate again. Reusing the key for a different payload is `409`.
The original response snapshot is immutable and retained after later payment edits or deletion, so
a delayed retry returns the prior result and never recreates a deleted payment.

- Auth: bearer access token required
- Optional header: `Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000`
- Request body:

```json
{
  "mode": "BANK_TRANSFER",
  "purpose": "CUSTOMER_RECEIPT",
  "amount": "1200.50",
  "date": "2026-04-12",
  "serviceId": "uuid",
  "paymentProofFileId": "uuid"
}
```

- Success `201`; response header `Idempotency-Replayed` is `true` only for a replay:

```json
{
  "payment": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "BANK_TRANSFER",
    "purpose": "CUSTOMER_RECEIPT",
    "amount": "1200.50",
    "date": "2026-04-12",
    "serviceId": "uuid",
    "paymentProofFileId": "uuid",
    "paymentProofFile": {
      "id": "uuid",
      "gcsPath": "payment-proofs/receipt.png",
      "extension": "png",
      "originalName": "receipt.png"
    }
  },
  "idempotencyReplay": false
}
```

- Common errors:
  - `400` missing purpose, invalid mode/date/payload, amount above `99999999.99`, or a resulting service ledger total above that maximum
  - `401` missing or invalid bearer token
  - `404` referenced service or file not found
  - `409` the idempotency key was previously used with a different normalized payload

### GET /payments/{id}

Returns a payment by id.

- Auth: bearer access token required
- Path params:
  - `id: string`

### PUT /payments/{id}

Replaces a payment using a full replacement payload. `purpose` and the payment version observed in
the last response (`expectedUpdatedAt`) are required.

Rows migrated from the old purpose-less schema are returned as `LEGACY_UNCLASSIFIED`, because the
old Android client stored both customer receipts and commission payouts in the same table and no
reliable automatic classifier exists. Existing Service aggregate values are not recalculated.
Classify such a row by PUT-ing the unchanged service and amount with the correct purpose; that
metadata-only reconciliation leaves both aggregates untouched. Amount/service changes and deletion
remain blocked with `409` until the row is classified.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "mode": "CASH",
  "purpose": "COMMISSION_PAYOUT",
  "amount": "950.25",
  "date": "2026-04-15",
  "serviceId": "uuid",
  "paymentProofFileId": null,
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Common errors:
  - `400` invalid mode/date/`expectedUpdatedAt`/payload, amount above `99999999.99`, or a resulting service ledger total above that maximum
  - `401` missing or invalid bearer token
  - `404` payment, service, or file not found
  - `409` stale `expectedUpdatedAt`, or an unclassified legacy row must first be classified without changing amount/service

### DELETE /payments/{id}

Deletes a classified payment and atomically subtracts its amount from the matching Service ledger
aggregate. Unclassified legacy rows must first be classified.

- Auth: bearer access token required
- Path params: `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` payment not found
  - `409` payment is still `LEGACY_UNCLASSIFIED`

## Services

### GET /services/{id}

Returns a service record by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "service": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "serviceProviderId": "uuid",
    "eventBookingId": "uuid",
    "contractedAmount": "12000.00",
    "customerPaidAmount": "11800.00",
    "grossCommission": "1200.00",
    "deduction": "50.00",
    "commissionPaidAmount": "1150.00",
    "invoiceFileId": "uuid",
    "invoiceFile": {
      "id": "uuid",
      "gcsPath": "invoices/service.pdf",
      "extension": "pdf",
      "originalName": "service.pdf",
      "eventBookingId": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `404` service not found

### PATCH /services/{id}

Updates one or more editable service-term fields. Only `contractedAmount`, `grossCommission`, and
`deduction` are accepted; omitted fields are left unchanged. `customerPaidAmount` and
`commissionPaidAmount` are ledger projections and can change only through payment mutations. Send
the service's observed `updatedAt` as `expectedUpdatedAt`; a concurrent change returns `409`.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z",
  "contractedAmount": "14000.00",
  "grossCommission": "1000.50"
}
```

- Success `200`:

```json
{
  "service": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "serviceProviderId": "uuid",
    "eventBookingId": "uuid",
    "contractedAmount": "14000.00",
    "customerPaidAmount": "11800.00",
    "grossCommission": "1000.50",
    "deduction": "50.00",
    "commissionPaidAmount": "1150.00",
    "invoiceFileId": null,
    "invoiceFile": null
  }
}
```

- Common errors:
  - `400` missing/invalid `expectedUpdatedAt`, invalid decimal strings, values above `99999999.99`, negative amounts, empty patch payloads, or extra fields
  - `401` missing or invalid bearer token
  - `404` service not found
  - `409` stale `expectedUpdatedAt`

### POST /services/{id}/financial-batches

Commits the whole service financial editor in one database transaction: editable service terms,
full replacements of existing payments, and new payments. The top-level `Idempotency-Key` is
required and makes a complete retry return the immutable original result without duplicating any
payment or ledger adjustment. Every existing payment update requires its observed
`expectedUpdatedAt`; every create requires its own stable nested `idempotencyKey`.

Commission payout creates require inline proof-file metadata. Commission payout updates require a
non-null existing `paymentProofFileId`. Both arrays are required (maximum 100 items each) and may be
empty, but the batch must contain at least one change.

- Auth: bearer access token required
- Path params: `id: string`
- Required header: `Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000`
- Request body:

```json
{
  "expectedServiceUpdatedAt": "2026-04-12T10:05:00.000Z",
  "serviceTerms": {
    "contractedAmount": "15000.00",
    "grossCommission": "1250.00",
    "deduction": "75.00"
  },
  "paymentUpdates": [
    {
      "paymentId": "uuid",
      "expectedUpdatedAt": "2026-04-12T10:00:00.000Z",
      "payment": {
        "mode": "CASH",
        "purpose": "CUSTOMER_RECEIPT",
        "amount": "125.00",
        "date": "2026-04-13",
        "paymentProofFileId": null
      }
    }
  ],
  "paymentCreates": [
    {
      "idempotencyKey": "payment-row-uuid",
      "payment": {
        "mode": "BANK_TRANSFER",
        "purpose": "COMMISSION_PAYOUT",
        "amount": "25.00",
        "date": "2026-04-14"
      },
      "paymentProof": {
        "gcsPath": "commission-proofs/payout.png",
        "extension": "png",
        "originalName": "payout.png"
      }
    }
  ]
}
```

- Success `200`; response header `Idempotency-Replayed` is `true` only for a replay:

```json
{
  "service": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:06:00.000Z",
    "serviceProviderId": "uuid",
    "eventBookingId": "uuid",
    "contractedAmount": "15000.00",
    "customerPaidAmount": "125.00",
    "grossCommission": "1250.00",
    "deduction": "75.00",
    "commissionPaidAmount": "25.00",
    "invoiceFileId": null
  },
  "updatedPayments": [
    {
      "id": "existing-payment-uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:06:00.000Z",
      "mode": "CASH",
      "purpose": "CUSTOMER_RECEIPT",
      "amount": "125.00",
      "date": "2026-04-13",
      "serviceId": "uuid",
      "paymentProofFileId": null,
      "paymentProofFile": null
    }
  ],
  "createdPayments": [
    {
      "id": "created-payment-uuid",
      "createdAt": "2026-04-12T10:06:00.000Z",
      "updatedAt": "2026-04-12T10:06:00.000Z",
      "mode": "BANK_TRANSFER",
      "purpose": "COMMISSION_PAYOUT",
      "amount": "25.00",
      "date": "2026-04-14",
      "serviceId": "uuid",
      "paymentProofFileId": "proof-file-uuid",
      "paymentProofFile": {
        "id": "proof-file-uuid",
        "gcsPath": "commission-proofs/payout.png",
        "extension": "png",
        "originalName": "payout.png"
      }
    }
  ],
  "idempotencyReplay": false
}
```

- Common errors:
  - `400` missing/invalid idempotency key, versions, arrays, payment data, required commission proof, or a payment/service amount above `99999999.99`
  - `401` missing or invalid bearer token
  - `404` service, payment, or proof file not found
  - `409` stale service/payment version, wrong-service payment, proof-booking mismatch, duplicate proof path, or idempotency conflict

### PUT /services/{id}/invoice

Creates, replaces, or removes the single invoice attached to a service. The client sends all three
observed preconditions: `expectedInvoiceFileId`, `expectedServiceUpdatedAt`, and
`expectedEventBookingUpdatedAt`. `invoiceFile: null` removes the invoice. Replacement and removal
convert the old unreferenced `File` into a durable cleanup tombstone and also return its metadata as
`retiredInvoiceFile`. Cleanup can therefore be recovered through `GET /file-retirements` even if
this response is lost, and the old path remains non-reusable. Retrying an operation whose exact
desired invoice metadata is already active returns `200` without creating another file.

- Auth: bearer access token required
- Path params: `id: string`
- Request body:

```json
{
  "expectedInvoiceFileId": null,
  "expectedServiceUpdatedAt": "2026-04-12T10:05:00.000Z",
  "expectedEventBookingUpdatedAt": "2026-04-12T09:55:00.000Z",
  "invoiceFile": {
    "gcsPath": "invoices/service.pdf",
    "extension": "pdf",
    "originalName": "service.pdf"
  }
}
```

- Success `200`: `{ "service": { ... }, "retiredInvoiceFile": null }`
- Common errors:
  - `400` missing or invalid nullable invoice id, versions, or file metadata
  - `401` missing or invalid bearer token
  - `404` service not found
  - `409` stale service/event/invoice precondition or duplicate `gcsPath`

## Default Booking Configurations

### GET /default-booking-configurations

Lists default booking configurations using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "defaultBookingConfigurations": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "eventTypeId": "uuid",
      "defaultStartTime": "08:00:00",
      "defaultDurationInMinutes": 240
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token

### PUT /default-booking-configurations/{id}

Replaces a default booking configuration. `defaultStartTime` must be sent as `HH:mm` or `HH:mm:ss` and is always returned as `HH:mm:ss`.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "eventTypeId": "uuid",
  "defaultStartTime": "09:30",
  "defaultDurationInMinutes": 150
}
```

- Success `200`:

```json
{
  "defaultBookingConfiguration": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "eventTypeId": "uuid",
    "defaultStartTime": "09:30:00",
    "defaultDurationInMinutes": 150
  }
}
```

- Common errors:
  - `400` invalid or missing `eventTypeId`, `defaultStartTime`, or `defaultDurationInMinutes`
  - `401` missing or invalid bearer token
  - `404` configuration not found or referenced event type not found
  - `409` another configuration already exists for the same event type

## Event Bookings

### GET /event-bookings

Lists event bookings using cursor pagination. Filters can be combined. Prefer explicit half-open ISO bounds: a booking overlaps when `bookingEnd > fromInstant` and `bookingStart < beforeInstant`. A supplied phone filter accepts common Indian local or country-code formatting and is normalized to the canonical 10-digit form before matching.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `name?: string` case-insensitive customer name substring
  - `phoneNumber?: string` normalized exact match against `phoneNumber1`, `phoneNumber2`, or `phoneNumber3`
  - `fromInstant?: ISO-8601 datetime` inclusive
  - `beforeInstant?: ISO-8601 datetime` exclusive
  - `fromDate?: YYYY-MM-DD` legacy inclusive UTC lower day
  - `toDate?: YYYY-MM-DD` legacy inclusive UTC upper day
- Success `200`:

```json
{
  "eventBookings": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "mode": "PHONE_IN",
      "eventStatusId": "uuid",
      "eventTypeId": "uuid",
      "bookingStart": "2026-04-20T10:00:00.000Z",
      "bookingEnd": "2026-04-20T12:00:00.000Z",
      "muhurat": "2026-04-20T09:30:00.000Z",
      "customerName": "Priya Sharma",
      "phoneNumber1": "9876543210",
      "phoneNumber2": null,
      "phoneNumber3": null,
      "referredBy": "Cousin"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `phoneNumber`, date/instant bounds, mixed bound forms, or reversed range
  - `401` missing or invalid bearer token

### GET /event-bookings/{id}

Returns one event booking by id, including linked `serviceProviderIds` and backing `services`.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "PHONE_IN",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": "2026-04-20T09:30:00.000Z",
    "customerName": "Priya Sharma",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": "Cousin",
    "serviceProviderIds": [
      "uuid"
    ],
    "services": [
      {
        "id": "uuid",
        "createdAt": "2026-04-12T10:00:00.000Z",
        "updatedAt": "2026-04-12T10:05:00.000Z",
        "serviceProviderId": "uuid",
        "contractedAmount": "12000.00",
        "customerPaidAmount": "11800.00",
        "grossCommission": "1200.00",
        "deduction": "50.00",
        "commissionPaidAmount": "1150.00",
        "invoiceFileId": "uuid",
        "invoiceFile": {
          "id": "uuid",
          "gcsPath": "invoices/service.pdf",
          "extension": "pdf",
          "originalName": "service.pdf",
          "eventBookingId": "uuid",
          "createdAt": "2026-04-12T10:00:00.000Z",
          "updatedAt": "2026-04-12T10:00:00.000Z"
        }
      }
    ]
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `404` event booking not found

### POST /event-bookings

Creates an event booking. `serviceProviderIds` can be supplied; each selected provider is linked to the booking and synced to a backing `Service` row. The response currently does not echo provider ids back. `phoneNumber1`, `phoneNumber2`, and `phoneNumber3` accept common Indian local or country-code formatting and are stored and returned as canonical 10-digit values. Blank optional phone fields become `null`.

For retry-safe creation, send a client-generated `Idempotency-Key`. The key must be 1-255 characters and may contain letters, numbers, `.`, `_`, `:`, and `-` (a UUID is recommended). The server persists the key, a SHA-256 hash of the normalized request, and an immutable creation-response snapshot in the same database transaction as creation. An identical retry returns that original response even after a server restart, booking update, or booking deletion. The same key with a materially different normalized payload returns `409`. Service-provider ids are treated as a set for this comparison, and blank optional strings are normalized to `null`. Omitting the header retains legacy non-idempotent behavior.

- Auth: bearer access token required
- Optional header: `Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000`
- Request body:

```json
{
  "mode": "PHONE_IN",
  "eventStatusId": "uuid",
  "eventTypeId": "uuid",
  "bookingStart": "2026-04-20T10:00:00.000Z",
  "bookingEnd": "2026-04-20T12:00:00.000Z",
  "muhurat": "2026-04-20T09:30:00.000Z",
  "customerName": "Priya Sharma",
  "phoneNumber1": "9876543210",
  "phoneNumber2": null,
  "phoneNumber3": null,
  "referredBy": "Cousin",
  "serviceProviderIds": [
    "uuid"
  ]
}
```

- Success `201`:
- Response header: `Idempotency-Replayed: false` for a new event, or `true` for a replay

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "PHONE_IN",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": "2026-04-20T09:30:00.000Z",
    "customerName": "Priya Sharma",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": "Cousin"
  },
  "idempotencyReplay": false
}
```

- Common errors:
  - `400` invalid enum values, phone numbers, datetime strings, or missing required fields
  - `401` missing or invalid bearer token
  - `404` referenced event status, event type, or service provider not found
  - `409` the idempotency key was already used with a different normalized payload

### PUT /event-bookings/{id}

Updates an event booking using the observed `expectedUpdatedAt`. Supplied phone fields accept common Indian local or country-code formatting and are stored and returned as canonical 10-digit values; blank optional phone fields become `null`. `serviceProviderIds` is required and additive by default, preserving
existing providers. Set `replaceServiceProviders: true` for exact replacement; only in that mode
does an empty array clear all providers. Exact replacement returns `409` instead of deleting a
service that has payments or non-zero financial data.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "mode": "WALK_IN",
  "eventStatusId": "uuid",
  "eventTypeId": "uuid",
  "bookingStart": "2026-04-20T10:00:00.000Z",
  "bookingEnd": "2026-04-20T12:00:00.000Z",
  "muhurat": null,
  "customerName": "Ananya Rao",
  "phoneNumber1": "9876543210",
  "phoneNumber2": null,
  "phoneNumber3": null,
  "referredBy": null,
  "serviceProviderIds": [
    "uuid"
  ],
  "replaceServiceProviders": true,
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "mode": "WALK_IN",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": null,
    "customerName": "Ananya Rao",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": null
  }
}
```

- Common errors:
  - `400` invalid enum values, phone numbers, datetime strings, missing required fields, missing `serviceProviderIds`, or missing `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` event booking not found, or referenced related records not found
  - `409` stale `expectedUpdatedAt`, or exact replacement would remove a service with payments, an invoice, or non-zero financial data

### PATCH /event-bookings/{id}/service-providers

Adds providers without resending or overwriting the rest of the event. This route never removes an
existing provider. It requires the booking's observed `expectedUpdatedAt`, deduplicates the supplied
ids, creates missing backing `Service` rows, and advances the booking version even though the update
is relation-only.

- Auth: bearer access token required
- Path params: `id: string`
- Request body:

```json
{
  "serviceProviderIdsToAdd": ["uuid"],
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`: detailed `eventBooking` envelope including `serviceProviderIds` and `services`
- Common errors:
  - `400` missing/empty/non-array provider ids or invalid `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` event booking or service provider not found
  - `409` stale `expectedUpdatedAt`

### DELETE /event-bookings/{id}

Deletes an event booking by id. Empty linked `Service` rows are deleted automatically. Deletion is
rejected while any service has payments, an invoice, or non-zero financial values.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` event booking not found
  - `409` service financial data/payments/invoices or followups still reference the event booking

## Customer Interactions

### GET /customer-interactions

Lists customer interactions using cursor pagination. Occurrence bounds use a half-open interval:
`occurredAtFrom` is inclusive and `occurredAtBefore` is exclusive. Recording paths use exact,
case-sensitive matching.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `eventBookingId?: string`
  - `ignored?: boolean`
  - `unlinkedOnly?: boolean`
  - `occurredAtFrom?: ISO-8601 datetime`
  - `occurredAtBefore?: ISO-8601 datetime`
  - `phoneOnly?: boolean` (`PHONE_IN`, `PHONE_OUT`, and `MISSED_CALL`; excludes `WALK_IN`)
  - `recordingGcsPath?: string` (exact and case-sensitive)
- Success `200`:

```json
{
  "customerInteractions": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "interactionType": "PHONE_IN",
      "occurredAt": "2026-04-19T11:15:00.000Z",
      "ignored": false,
      "voiceNoteId": null,
      "recordingFileId": null,
      "recordingGcsPath": null,
      "recordingExtension": null,
      "recordingOriginalName": null,
      "eventBookingIds": [
        "uuid"
      ],
      "linkedEventBookings": [
        {
          "id": "uuid",
          "customerName": "Priya Sharma",
          "bookingStart": "2026-04-20T10:00:00.000Z"
        }
      ],
      "callRecordIds": [
        "uuid"
      ]
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid pagination/boolean/datetime/path filters, reversed or empty occurred-at ranges,
    or invalid combination of `eventBookingId` with `unlinkedOnly`
  - `401` missing or invalid bearer token
  - `404` referenced `eventBookingId` not found

### GET /customer-interactions/{id}

Returns one customer interaction by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "interactionType": "MISSED_CALL",
    "occurredAt": "2026-04-22T08:00:00.000Z",
    "ignored": false,
    "voiceNoteId": "uuid",
    "recordingFileId": "uuid",
    "recordingGcsPath": "call-recordings/incoming/recording.m4a",
    "recordingExtension": "m4a",
    "recordingOriginalName": "recording.m4a",
    "eventBookingIds": [
      "uuid"
    ],
    "linkedEventBookings": [
      {
        "id": "uuid",
        "customerName": "Priya Sharma",
        "bookingStart": "2026-04-20T10:00:00.000Z"
      }
    ],
    "callRecordIds": [
      "uuid"
    ]
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `404` customer interaction not found

### POST /customer-interactions

Creates a customer interaction. Omitted `eventBookingIds` becomes an empty array, duplicate ids are deduplicated, and `voiceNote` is optional for every interaction type. A voice note creates the durable recording identity returned as `voiceNoteId`, `recordingFileId`, `recordingGcsPath`, `recordingExtension`, and `recordingOriginalName`.

- Auth: bearer access token required
- Request body:

```json
{
  "interactionType": "PHONE_IN",
  "occurredAt": "2026-04-19T11:15:00.000Z",
  "eventBookingIds": [
    "uuid"
  ]
}
```

- Success `201`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignored": false,
    "voiceNoteId": null,
    "recordingFileId": null,
    "recordingGcsPath": null,
    "recordingExtension": null,
    "recordingOriginalName": null,
    "eventBookingIds": [
      "uuid"
    ],
    "linkedEventBookings": [
      {
        "id": "uuid",
        "customerName": "Priya Sharma",
        "bookingStart": "2026-04-20T10:00:00.000Z"
      }
    ],
    "callRecordIds": []
  }
}
```

- Common errors:
  - `400` invalid `interactionType`, invalid `occurredAt`, invalid `voiceNote`, or non-array `eventBookingIds`
  - `401` missing or invalid bearer token
  - `404` referenced event booking not found

### PUT /customer-interactions/{id}

Replaces a customer interaction. This route replaces the full `eventBookingIds` set instead of appending to it. `voiceNote` is supported for every interaction type; omitting or sending `null` preserves the existing voice note, and `clearVoiceNote: true` detaches it while leaving its File registered for a guarded `DELETE /files/{id}`. Both `expectedEventBookingIds` and `expectedUpdatedAt` are required so a stale shared-user snapshot is rejected instead of overwritten. When changing or clearing a voice note, `expectedRecordingFileId` and `expectedRecordingGcsPath` are both required as a nullable recording-identity snapshot; a stale snapshot returns `409` without overwriting or removing the other user's recording. The response always includes the recording-identity fields and `callRecordIds`, using `null` or an empty array when none exist.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "interactionType": "MISSED_CALL",
  "occurredAt": "2026-04-21T09:00:00.000Z",
  "eventBookingIds": [
    "uuid"
  ],
  "expectedEventBookingIds": [
    "previous-uuid"
  ],
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "MISSED_CALL",
    "occurredAt": "2026-04-21T09:00:00.000Z",
    "ignored": false,
    "voiceNoteId": null,
    "recordingFileId": null,
    "recordingGcsPath": null,
    "recordingExtension": null,
    "recordingOriginalName": null,
    "eventBookingIds": [
      "uuid"
    ],
    "linkedEventBookings": [
      {
        "id": "uuid",
        "customerName": "Priya Sharma",
        "bookingStart": "2026-04-20T10:00:00.000Z"
      }
    ],
    "callRecordIds": []
  }
}
```

- Common errors:
  - `400` invalid `interactionType`, invalid `occurredAt`, invalid `voiceNote`, invalid `clearVoiceNote`, or non-array `eventBookingIds`
  - `401` missing or invalid bearer token
  - `404` customer interaction not found, or referenced event booking not found
  - `409` `expectedEventBookingIds` or `expectedUpdatedAt` no longer matches current state

### DELETE /customer-interactions/{id}

Deletes a customer interaction by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` customer interaction not found
  - `409` one or more followups or call records still reference the customer interaction

### PUT /customer-interactions/{id}/event-bookings

Replaces the complete set of event-booking links without changing the interaction recording,
timestamp, type, or ignored state. Send an empty array to untag the interaction. The complete
previous link set and interaction `expectedUpdatedAt` are required as optimistic-concurrency preconditions.
Ignored interactions cannot be linked; undo Ignore first.

- Auth: bearer access token required
- Path params: `id: string`
- Request body: `{ "eventBookingIds": ["uuid"], "expectedEventBookingIds": ["previous-uuid"], "expectedUpdatedAt": "2026-04-12T10:00:00.000Z" }`
- Success `200`: the updated `customerInteraction` envelope
- Common errors:
  - `400` missing/invalid `eventBookingIds`, `expectedEventBookingIds`, or `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` interaction or referenced event booking not found
  - `409` the current link set or interaction version differs from the expected snapshot, or the interaction is ignored

### PATCH /customer-interactions/{id}/event-bookings

Associates one or more event bookings with an existing interaction. Unlike `PUT`, this route appends links, preserves existing links, and deduplicates repeated ids. The complete previous link set and `expectedUpdatedAt` are required as optimistic-concurrency preconditions.
Ignored interactions cannot be linked; undo Ignore first.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "eventBookingIds": [
    "uuid"
  ],
  "expectedEventBookingIds": [
    "previous-uuid"
  ],
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignored": false,
    "voiceNoteId": null,
    "recordingFileId": null,
    "recordingGcsPath": null,
    "recordingExtension": null,
    "recordingOriginalName": null,
    "eventBookingIds": [
      "uuid"
    ],
    "linkedEventBookings": [
      {
        "id": "uuid",
        "customerName": "Priya Sharma",
        "bookingStart": "2026-04-20T10:00:00.000Z"
      }
    ],
    "callRecordIds": []
  }
}
```

- Common errors:
  - `400` missing/invalid `eventBookingIds`, `expectedEventBookingIds`, or `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` customer interaction not found, or referenced event booking not found
  - `409` the current link set or interaction version differs from the expected snapshot, or the interaction is ignored

### PATCH /customer-interactions/{id}/ignore

Toggles the ignored state on an unlinked customer interaction. The complete observed link set and
`expectedUpdatedAt` are required. Setting `ignored: true` is rejected if the interaction is linked
to an event, including when another user linked it after the fetch.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "ignored": true,
  "expectedEventBookingIds": [],
  "expectedUpdatedAt": "2026-04-12T10:00:00.000Z"
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignored": true,
    "voiceNoteId": null,
    "recordingFileId": null,
    "recordingGcsPath": null,
    "recordingExtension": null,
    "recordingOriginalName": null,
    "eventBookingIds": [],
    "linkedEventBookings": [],
    "callRecordIds": []
  }
}
```

- Common errors:
  - `400` missing/invalid `ignored`, `expectedEventBookingIds`, or `expectedUpdatedAt`
  - `401` missing or invalid bearer token
  - `404` customer interaction not found
  - `409` stale expected state, or the interaction is linked while `ignored: true` is requested

## Followups

### GET /followups

Lists followups using cursor pagination. Filters support exact-match values only.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `dueDate?: ISO-8601 datetime`
  - `type?: BOOKING | SERVICE`
  - `eventBookingId?: string`
  - `serviceProviderId?: string`
- Success `200`:

```json
{
  "followups": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "dueDate": "2026-04-24T10:00:00.000Z",
      "type": "BOOKING",
      "description": "Call customer with update",
      "eventBookingId": "uuid",
      "serviceProviderId": null,
      "customerInteractionId": null
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `dueDate`, or `type`
  - `401` missing or invalid bearer token

### GET /followups/{id}

Returns one followup by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "followup": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "dueDate": "2026-04-24T10:00:00.000Z",
    "type": "BOOKING",
    "description": "Call customer with update",
    "eventBookingId": "uuid",
    "serviceProviderId": null,
    "customerInteractionId": null
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `404` followup not found

### POST /followups

Creates a followup. `BOOKING` followups require `eventBookingId`; `SERVICE` followups require `serviceProviderId`. `customerInteractionId` is optional for both.

- Auth: bearer access token required
- Request body for `BOOKING`:

```json
{
  "dueDate": "2026-04-24T10:00:00.000Z",
  "type": "BOOKING",
  "description": "Call customer with update",
  "eventBookingId": "uuid",
  "customerInteractionId": "uuid"
}
```

- Request body for `SERVICE`:

```json
{
  "dueDate": "2026-04-24T10:00:00.000Z",
  "type": "SERVICE",
  "description": null,
  "serviceProviderId": "uuid",
  "customerInteractionId": null
}
```

- Success `201`:

```json
{
  "followup": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "dueDate": "2026-04-24T10:00:00.000Z",
    "type": "BOOKING",
    "description": "Call customer with update",
    "eventBookingId": "uuid",
    "serviceProviderId": null,
    "customerInteractionId": "uuid"
  }
}
```

- Common errors:
  - `400` invalid `dueDate`, invalid `type`, or invalid conditional field combinations
  - `401` missing or invalid bearer token
  - `404` referenced event booking, service provider, or customer interaction not found

### POST /followups/{id}/complete

Atomically applies an event status and completes (deletes) the followup. Booking followups require
the target status plus the booking version and status observed in the same snapshot. Service followups complete with no request body and reject booking fields.

- Auth: bearer access token required
- Path params: `id: string`
- Request body for `BOOKING`: `{ "eventStatusId": "uuid", "expectedEventBookingUpdatedAt": "2026-04-12T10:00:00.000Z", "expectedEventStatusId": "current-status-uuid" }`
- Request body for `SERVICE`: none
- Success `204`: no response body
- Common errors:
  - `400` a booking followup omits its target or booking snapshot, a service followup includes booking fields, or the body is invalid
  - `401` missing or invalid bearer token
  - `404` followup, booking, or event status not found
  - `409` the booking version or current status changed since it was observed

### DELETE /followups/{id}

Deletes a followup by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `401` missing or invalid bearer token
  - `404` followup not found
