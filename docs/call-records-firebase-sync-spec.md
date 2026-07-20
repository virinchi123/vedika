# Firebase call-record synchronization — V1 implementation specification

## Purpose

Introduce a synchronous, authenticated backend import that discovers call-recording objects already uploaded to Firebase Storage and creates the corresponding database metadata.

The backend is a metadata importer only. It lists Cloud Storage objects and reads their object metadata; it **must never download, decode, transcode, or otherwise inspect audio bytes**.

The sync operation is intentionally limited to first-party call recording import and never infers
business associations. A separate post-sync claim operation may atomically create the pathless phone
interaction needed for explicit user tagging; it does not create event bookings, voice notes, or
customer associations.

## Scope and non-goals

### In scope

- A `POST /call-records/sync` endpoint.
- Scanning both incoming and outgoing Firebase Storage objects from a date through the current day.
- Validating an agreed object-path convention.
- Atomically creating a `File` and a `CallRecord` for each newly discovered object.
- Safe repeat and concurrent execution through deterministic primary keys and database constraints.
- Returning all persisted CallRecords in the requested occurrence range after the scan, including on idempotent retries.
- Read APIs that expose imported calls and their playback File metadata ordered by occurrence time.
- An idempotent post-sync operation that atomically creates or recovers the call's pathless phone interaction and permanently establishes recording ownership.

### Explicit non-goals

- Uploading files from a phone, Firebase authentication setup, or Storage Rules.
- Downloading or serving audio bytes from the backend.
- Reconciling objects deleted from Firebase after import; importing is append-only.
- Updating/replacing an uploaded object. The uploader promises that completed objects are immutable.
- Automatic association during sync, or automatic association with an `EventBooking` or customer. Sync never creates or changes those associations; the separate call-interaction claim endpoint only prepares the interaction used by an explicit tagging flow.
- Device/user scopes in storage paths. The initial setup has one uploader, and all devices would use the same global convention if more are introduced.
- An asynchronous job/status API. This is a synchronous V1; a job-based design may be added later.

## Storage contract

### Bucket and server access

The importer targets the hard-coded Firebase Storage bucket:

```text
vedika-494214.firebasestorage.app
```

Use the official `@google-cloud/storage` Node client with the backend runtime's Google service-account/workload identity. The runtime identity needs read/list access sufficient to list objects and obtain their metadata (at minimum, `storage.objects.list` and `storage.objects.get`) in this one bucket.

Construct one Storage client and bucket handle per gateway instance and reuse it for every date and
direction prefix. A maximum-range request scans hundreds of prefixes; creating a new authentication
client for each prefix would amplify credential discovery, token work, and connection resources.

Do not use the Firebase Web SDK configuration for backend authentication. It is a mobile-client configuration, not a server credential.

### Exact object path

Every importable object must use this exact relative path:

```text
call-recordings/{direction}/{YYYY}/{MM}/{DD}/{callId}__{caller10Digits}__{receiver10Digits}.{extension}
```

Examples:

```text
call-recordings/incoming/2026/07/20/a7d63079-a6c9-4a27-b6f3-29969eb4b53b__9876543210__9123456780.m4a
call-recordings/outgoing/2026/07/20/opaque_call_42__9876543210__9123456780.WAV
```

Rules:

- `{direction}` is exactly `incoming` or `outgoing`, in lower case. No other direction or folder alias is accepted.
- `{YYYY}/{MM}/{DD}` is the `Asia/Kolkata` calendar date of the object's Firebase/Cloud Storage `timeCreated` value. The uploader guarantees this invariant.
- `callId` is an opaque, non-empty identifier with no leading or trailing whitespace. Whitespace-only IDs, IDs with surrounding whitespace, and the URL dot segments `.` and `..` are rejected so every imported ID remains addressable through `/call-records/{id}`. It is **not** UUID-validated, even though the uploader is expected to emit UUID v4 values.
- Preserve the exact `callId`, including case. IDs which differ only by letter case are distinct.
- `callId` may not contain `/` or `__`; this keeps the filename grammar unambiguous.
- Caller and receiver segments must each be canonical Indian ten-digit phone numbers: exactly `[0-9]{10}`, with no country prefix, spaces, hyphens, or other punctuation.
- The supported extensions are `mp3`, `m4a`, `ogg`, and `wav`. Match the extension case-insensitively and store the normalized lower-case extension.
- The basename has no additional text before or after the three delimiter-separated fields. Objects in nested paths, with another prefix, or with another filename format are not importable.

The directory date is a scan-performance partition, not the source of truth for call time. Cloud Storage's server-issued `timeCreated` determines both eligibility and the imported occurrence time.

## Data model changes

### `CallRecord`

Change the model so imported calls have a caller-supplied primary key and an explicit occurrence timestamp:

- `id`: remains `String @id`, but remove its `@default(uuid())`. The importer supplies the opaque filename `callId` exactly as the ID. There is no separate `sourceCallId` column.
- Add `occurredAt DateTime` and index it for chronological listing.
- Keep `createdAt` and `updatedAt` as database audit timestamps. They represent import/row lifecycle time, not call occurrence time.
- Keep `fileId` as the imported File reference.
- Keep the existing optional `customerInteractionId` schema relation. Sync does not populate or change it; the returned value truthfully reflects any association made through the separate tagging endpoint.
- Restrict deletion of a referenced CustomerInteraction. Claim-created ownership cannot silently become unlinked through a foreign-key `SET NULL` action.

There are no existing CallRecord rows, so no legacy backfill is needed.

### `File`

For each imported object, create a normal `File` row:

- `gcsPath`: the complete Firebase object path exactly as listed.
- `originalName`: the object basename exactly as listed.
- `extension`: normalized lower-case file extension.
- `eventBookingId`: `null`.
- `createdAt` / `updatedAt`: normal database timestamps; do not backdate them to `timeCreated`.

`File.gcsPath` remains globally unique and provides a second identity guard alongside `CallRecord.id`.

### Migration requirements

Create a Prisma migration and regenerate the client. The migration changes `CallRecord.id` generation behavior and adds the non-null `occurredAt` column plus its index. Because no CallRecord data exists, the non-null column needs no historical data migration.

## API contract

### `POST /call-records/sync`

The endpoint uses the existing bearer-token authentication mechanism. No additional role model is introduced in V1.

Request body:

```json
{
  "fromDate": "2026-07-01"
}
```

`fromDate` requirements:

- Required strict `YYYY-MM-DD` calendar date, not a datetime.
- Interpreted in `Asia/Kolkata`.
- Inclusive at `00:00:00.000` in `Asia/Kolkata`.
- Must not be in the future in `Asia/Kolkata`.
- Must not be more than one calendar year before the current `Asia/Kolkata` date. Both limits are inclusive.
- Invalid shape, invalid calendar date, future dates, and too-old dates return `400`.
- The body contains exactly `fromDate`; unknown fields return `400`.

The endpoint returns `200` only after its synchronous scan finishes. Response body:

```json
{
  "scanned": 42,
  "created": 12,
  "alreadyImported": 28,
  "skipped": 2,
  "callRecords": [
    {
      "id": "opaque_call_42",
      "createdAt": "2026-07-20T10:05:00.000Z",
      "updatedAt": "2026-07-20T10:05:00.000Z",
      "occurredAt": "2026-07-20T10:00:00.000Z",
      "callerNumber": "9876543210",
      "receiverNumber": "9123456780",
      "fileId": "file-id",
      "customerInteractionId": null,
      "file": {
        "id": "file-id",
        "gcsPath": "call-recordings/outgoing/2026/07/20/opaque_call_42__9876543210__9123456780.WAV",
        "extension": "wav",
        "originalName": "opaque_call_42__9876543210__9123456780.WAV"
      }
    }
  ]
}
```

The counters describe the current Firebase scan. `callRecords` is deliberately broader: it contains
every persisted CallRecord whose `occurredAt` is greater than or equal to `fromDate` at Kolkata
midnight and less than tomorrow's Kolkata midnight, ordered by `occurredAt DESC, id DESC`. It is
queried from the database after scanning, not assembled from newly created objects. Consequently:

- a repeated request returns the same relevant records when `created` is zero and the objects count as `alreadyImported`;
- records already persisted in that occurrence range are included even if the current storage scan did not create them;
- records before `fromDate` are excluded;
- each record includes nullable `customerInteractionId` and nullable nested `file` metadata (`id`, `gcsPath`, `extension`, `originalName`);
- clients can infer direction from the exact `/incoming/` or `/outgoing/` segment in `file.gcsPath`.

Malformed-object and collision details remain log-only; the response does not expose skip reasons or
malformed object metadata.

Count invariant:

```text
scanned = created + alreadyImported + skipped
```

`scanned` counts only objects whose server-issued `timeCreated` is on or after the inclusive threshold. An object encountered while traversing a directory but older than the threshold is ignored and contributes to none of the counters.

### Existing CallRecord routes

Remove the manual creation route:

- Delete `POST /call-records`.
- Delete its payload parsing, service function, and tests.

Retain these read-only routes for imported data:

- `GET /call-records`
- `GET /call-records/{id}`

Include `occurredAt`, nullable `customerInteractionId`, and the same nested File metadata used by the
sync response. The CallRecord `id` returned by these routes is the queryable opaque source call ID.

List records newest-first by a stable composite ordering of `occurredAt DESC, id DESC` (or an equivalent documented deterministic ordering). Replace the current created-at-only cursor with a cursor containing both values, and index `occurredAt` accordingly. This prevents duplicates or omissions when multiple objects have the same `timeCreated`.

### `POST /call-records/{id}/customer-interaction`

This post-sync operation accepts a required nullable `expectedCustomerInteractionId`.

- When the call is unlinked and the expected value is null, create a pathless `CustomerInteraction`
  and associate it with the CallRecord in one transaction.
- Derive `PHONE_IN` or `PHONE_OUT` only from a complete canonical incoming/outgoing `file.gcsPath`,
  and copy `CallRecord.occurredAt` to the interaction. Never trust client-supplied direction or time.
- If the call is already associated, return that CallRecord and CustomerInteraction when the expected
  value is null (lost-response retry) or equals the current association.
- Reject a different non-null expected value with `409`.
- Reject an unlinked call with a missing or non-canonical recording path with `409` and create no row.
- The body contains exactly `expectedCustomerInteractionId`; client-supplied direction, occurrence time, interaction type, or other fields return `400`.
- Derive a deterministic UUID-format interaction ID from the immutable CallRecord ID when creating a claim.
- Once that deterministic claim owns the call, reject association PATCH attempts to clear or replace it and reject deletion of the referenced interaction. User-visible tag/retag/untag changes the interaction's event-booking links, not recording ownership.

The response contains both the shared CallRecord projection and the normal CustomerInteraction
projection. Association writers use the same per-call advisory lock. Existing interaction rows are
locked before the CallRecord to remain compatible with the restrictive deletion check. The canonical
CallRecord and CustomerInteraction response is selected inside the same transaction. Concurrent
claims therefore create exactly one interaction, a transaction failure cannot leave an orphan, and
a lost response cannot be followed by an ownership change that makes a retry create another row.

## Import algorithm

### Date traversal and Cloud Storage listing

1. Parse and validate `fromDate` in `Asia/Kolkata`.
2. Compute the inclusive threshold instant: `fromDate` at local midnight in `Asia/Kolkata`.
3. Enumerate each local calendar date from `fromDate` through the current `Asia/Kolkata` date, inclusive.
4. For each date, list both corresponding prefixes:

   ```text
   call-recordings/incoming/YYYY/MM/DD/
   call-recordings/outgoing/YYYY/MM/DD/
   ```

5. Use paginated Cloud Storage listing; never buffer an entire date range with `listAll`-style behavior. Process one object at a time and maintain counters only.
6. Obtain/use each object's server-issued `timeCreated`. Do not read the audio content.
7. If `timeCreated` is before the threshold, ignore the object without incrementing a counter.
8. Validate the full path and extract `callId`, canonical phone numbers, basename, and normalized extension.

The uploader's folder-date guarantee is necessary for daily scanning efficiency. The server still uses `timeCreated`, not path date, to determine whether an encountered object is eligible and when the call occurred.

### Classification before persistence

For each time-eligible object:

1. **Malformed/unsupported object** — invalid path, delimiter grammar, non-canonical numbers, unsupported extension, missing required metadata, or another object-specific validation failure:
   - Log the full object path and reason.
   - Increment `skipped`.
   - Continue.

2. **Existing CallRecord ID**:
   - If it references a File whose `gcsPath` exactly matches the object path, increment `alreadyImported`.
   - If it refers to another path, this is a source-ID collision. Log it, increment `skipped`, and do not mutate either record.

3. **Existing File path with no matching CallRecord**:
   - This is an unexpected collision from data created outside the importer. Log it, increment `skipped`, and do not create a CallRecord for that File.

4. **No conflict**:
   - Persist a new File and CallRecord in the same transaction.

### Atomic persistence

Each new object is imported in its own database transaction:

1. Create the File with the mapped metadata and a null `eventBookingId`.
2. Create the CallRecord with:
   - `id = callId` exactly;
   - parsed caller and receiver numbers;
   - `fileId = created File.id`;
   - `occurredAt = object.timeCreated`.
3. Commit.

No partial import is valid. If the transaction is interrupted or fails, it must leave neither the File nor the CallRecord. In particular, there is no repair workflow that creates a CallRecord for a File-only row.

### Concurrency and idempotency

Concurrent sync calls are supported. Primary-key uniqueness on `CallRecord.id` and uniqueness on `File.gcsPath` are the source of truth.

If a concurrent request wins between preflight classification and transaction commit, catch the expected uniqueness failure, re-read the relevant rows, and classify again:

- same CallRecord ID and same File path: `alreadyImported`;
- different path or File-only state: collision, log and `skipped`.

Do not use a global application lock. Re-running the same date range must be safe and should generally produce `alreadyImported` counts for previously imported objects.

## Failure handling and logging

### Per-object failures

Validation failures and the two documented collision states are isolated to that object, logged, counted as `skipped`, and do not stop the scan.

Logs intentionally include full Firebase paths, including phone numbers, for V1 diagnostics. This is an explicit product decision; avoid accidental logging of credentials, authorization headers, or audio content.

### System failures

The following are not skip conditions:

- Bucket-listing failure.
- Object-metadata retrieval failure caused by provider/network/authentication/authorization issues.
- An unexpected database error other than the expected idempotency unique-constraint race.

Stop the scan and return an error. Use `502` or `503` for Firebase/Cloud Storage provider failures as appropriate, and `500` for unexpected persistence failures. Rows committed for earlier objects remain committed; a retry is safe because imports are idempotent.

## Implementation structure

Suggested modules:

- `src/call-record/call-record-storage.ts`: narrow storage gateway interface plus the `@google-cloud/storage` production implementation. Own the hard-coded bucket and paginated prefix listing.
- `src/call-record/call-record-sync.ts`: date/direction traversal, object parsing, classification, transactional import, counters, range-result query, and error mapping.
- `src/call-record/call-record.response.ts`: shared CallRecord projection plus the normal CustomerInteraction projection used by the atomic claim response.
- `src/call-record/call-record.service.ts`: retain read/tag operations, implement the atomic idempotent interaction claim, remove manual CallRecord create, and delegate sync to the sync module.
- `src/call-record/call-record.validation.ts`: remove CallRecord create validation; add strict sync and claim request validation.
- `src/call-record/call-record.router.ts`: remove `POST /`; add `POST /sync` and `POST /{id}/customer-interaction`; keep the two GET routes and association PATCH.
- `prisma/schema.prisma` and a generated migration: CallRecord changes described above.
- `docs/api-reference.md` and `docs/openapi.yaml`: remove the manual create contract and document the sync/read contracts.

Keep the storage gateway injectable. Automated tests must use a fake gateway and never access the real Firebase bucket or require real Google credentials.

## Test plan

### Schema and read API

- Migration applies to an empty database.
- Direct manual `POST /call-records` no longer exists.
- CallRecord `id` accepts the opaque imported call ID.
- Read endpoints include `occurredAt`.
- Sync and read endpoints include nullable `customerInteractionId` plus nullable nested File metadata.
- Listing filters by phone number as it does today and orders/cursors deterministically by `occurredAt` and `id`.

### Request validation

- Missing, malformed, impossible, future, and over-one-year `fromDate` values return `400`.
- Date boundary behavior is tested with `Asia/Kolkata`, including midnight and year transitions.
- Authentication is required.

### Storage traversal

- Incoming and outgoing prefixes are generated for every inclusive date in the range.
- Paginated results from multiple pages/days are all processed.
- Objects before the threshold encountered in a traversed prefix are excluded from all counters.
- The production gateway is exercised only with an injected fake Storage client; automated tests never contact the real bucket or require Google credentials.

### Object parsing

- Valid examples for each allowed extension, including upper-case suffix normalization.
- Invalid direction (anything other than exact `incoming` or `outgoing`), prefix, path depth, date directory shape, missing fields, delimiter violations, slash/`__` in `callId`, blank/surrounding-whitespace/URL-dot-segment `callId`, unsupported extension, and non-canonical phone numbers are skipped and logged.
- Opaque non-UUID call IDs and case-distinct IDs are accepted as agreed.

### Persistence, retries, and errors

- A new object creates exactly one File and one CallRecord in one transaction; File has null `eventBookingId` and CallRecord uses `timeCreated` for `occurredAt`.
- Repeating the sync reports `alreadyImported` without extra rows.
- Repeating the same range returns the same relevant `callRecords` even when every valid object is `alreadyImported`.
- `callRecords` includes all persisted rows in the requested occurrence range, excludes rows before it, and is ordered `occurredAt DESC, id DESC`.
- Simulated concurrent unique conflicts are reclassified correctly.
- Same ID/different path and File-only/path collision are logged and skipped without mutation.
- A failure between File and CallRecord creation rolls back both rows.
- Object-level failures do not stop later valid imports.
- Storage provider failures abort with `502`/`503` after preserving prior commits.
- Unexpected database failures abort with `500`.
- Counts obey `scanned = created + alreadyImported + skipped`; only valid persisted CallRecord details are returned, never malformed-object metadata or skip reasons.
- Initial, repeated, and concurrent call-interaction claims return one interaction and create no orphan.
- Claim ownership survives attempted untag, retag, and interaction deletion; a later retry returns the same interaction.
- Claim direction and occurrence time come from the persisted call; stale non-null expectations return `409`.
- Missing or invalid recording paths return `409` without creating an interaction.
- Sync, claim, and association bodies reject fields outside their documented exact-key sets.

## Acceptance criteria

The feature is complete when a bearer-authenticated client can synchronously request an allowed date
range, the backend lists both relevant incoming and outgoing Firebase prefixes without reading audio
bytes, and every valid unimported object results in exactly one File plus one CallRecord with
deterministic, repeat-safe identity and timestamp semantics. The response must return all persisted
CallRecords in that occurrence range with playback/direction File metadata, including on a fully
idempotent retry. Invalid or conflicting objects are observable through logs and aggregate counts
without blocking valid imports; provider/system errors are explicit and safely retryable.
The post-sync claim is complete when initial, concurrent, and lost-response retries all resolve to
one pathless phone interaction, while stale expectations or invalid recording paths create no row.
