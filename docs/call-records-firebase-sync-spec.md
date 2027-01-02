# Firebase call-record synchronization — V1 implementation specification

## Purpose

Introduce a synchronous, authenticated backend import that discovers call-recording objects already uploaded to Firebase Storage and creates the corresponding database metadata.

The importer works with metadata only. It lists Cloud Storage objects and reads their object metadata; it **must never download, decode, transcode, or otherwise inspect audio bytes**. Copying recordings from Plivo into the storage is a part of its own, described in [recording-fetch.md](./recording-fetch.md). It hands each stored file to this importer.

This specification is intentionally limited to first-party call recording import. It creates one linked `PHONE_IN` or `PHONE_OUT` customer interaction for each newly imported recording, based on its folder, but does not infer event bookings, voice notes, or any other customer association.

## Scope and non-goals

### In scope

- A `POST /call-records/sync` endpoint.
- Scanning Firebase Storage objects from a date through the current day.
- Validating an agreed object-path convention.
- Atomically creating a `File`, a direction-matched `PHONE_IN` or `PHONE_OUT` `CustomerInteraction`, and a linked `CallRecord` for each newly discovered object.
- Safe repeat and concurrent execution through deterministic primary keys and database constraints.
- Read-only CallRecord APIs that expose imported calls ordered by their occurrence time.

### Explicit non-goals

- Uploading files from a phone, Firebase authentication setup, or Storage Rules.
- Downloading or serving audio bytes in the importer.
- Reconciling objects deleted from Firebase after import; importing is append-only.
- Updating/replacing an uploaded object. The uploader promises that completed objects are immutable.
- Automatic association of calls with an `EventBooking` or a customer. Those links will be made manually in a future feature.
- Device/user scopes in storage paths. The initial setup has one uploader, and all devices would use the same global convention if more are introduced.
- An asynchronous job/status API. This is a synchronous V1; a job-based design may be added later.

## Storage contract

### Bucket and server access

The importer targets the Firebase Storage bucket that `FILE_BUCKET_NAME` names. In production the setting is optional, and the default is:

```text
vedika-494214.firebasestorage.app
```

Outside production there is no default, except a made-up name in tests.

Use the official `@google-cloud/storage` Node client with the backend runtime's Google service-account/workload identity. The runtime identity needs read/list access sufficient to list objects and obtain their metadata (at minimum, `storage.objects.list` and `storage.objects.get`) in this one bucket.

Do not use the Firebase Web SDK configuration for backend authentication. It is a mobile-client configuration, not a server credential.

### Exact object path

Every importable object must use this exact relative path:

```text
call-recordings/{incoming|outgoing}/{YYYY}/{MM}/{DD}/{callId}__{caller10Digits}__{receiver10Digits}.{extension}
```

Examples:

```text
call-recordings/incoming/2026/07/20/a7d63079-a6c9-4a27-b6f3-29969eb4b53b__9876543210__9123456780.m4a
call-recordings/outgoing/2026/07/20/opaque_call_42__9876543210__9123456780.WAV
```

Rules:

- `{YYYY}/{MM}/{DD}` is the `Asia/Kolkata` calendar date of the call: see "Time of the call". The uploader guarantees this invariant.
- `{incoming|outgoing}` determines whether the imported interaction is `PHONE_IN` or `PHONE_OUT`.
- `callId` is an opaque, non-empty identifier. It is **not** UUID-validated, even though the uploader is expected to emit UUID v4 values.
- Preserve the exact `callId`, including case. IDs which differ only by letter case are distinct.
- `callId` may not contain `/` or `__`; this keeps the filename grammar unambiguous.
- Caller and receiver segments must each be canonical Indian ten-digit phone numbers: exactly `[0-9]{10}`, with no country prefix, spaces, hyphens, or other punctuation.
- The supported extensions are `mp3`, `m4a`, `ogg`, and `wav`. Match the extension case-insensitively and store the normalized lower-case extension.
- The basename has no additional text before or after the three delimiter-separated fields. Objects in nested paths, with another prefix, or with another filename format are not importable.

### Time of the call

A recording can reach the storage hours after the call. The uploader then writes the start of the call on the object as the custom metadata label `recordedAt`: an ISO 8601 time with a time zone, such as `2026-12-29T18:20:00.000Z`.

- With the label, the call happened at that time.
- Without it, the call happened at Cloud Storage's server-issued `timeCreated`.
- An object whose label can't be read as such a time is skipped with the reason `invalid_recorded_at`. It is never dated by `timeCreated` instead.

This time determines both eligibility and the imported occurrence time. The directory date is a scan-performance partition, not the source of truth for call time: an object in the folder of another day is skipped with the reason `date_mismatch`. The storage event and `/sync` follow the same rules.

### Length of the recording

The uploader can write the length on the object as the custom metadata label `durationMs`: whole milliseconds above zero, such as `75250`. Without the label, or with one that can't be read, the call is imported with `durationMs` null. The length is never a reason to skip a recording.

## Data model changes

### `CallRecord`

Change the model so imported calls have a caller-supplied primary key and an explicit occurrence timestamp:

- `id`: remains `String @id`, but remove its `@default(uuid())`. The importer supplies the opaque filename `callId` exactly as the ID. There is no separate `sourceCallId` column.
- Add `occurredAt DateTime` and index it for chronological listing.
- `durationMs`: the length of the recording in milliseconds, or null when it isn't known.
- Keep `createdAt` and `updatedAt` as database audit timestamps. They represent import/row lifecycle time, not call occurrence time.
- Keep `fileId` as the imported File reference.
- Require `customerInteractionId` to be unique, forming a one-to-one optional relation with `CustomerInteraction`.
- For every newly imported record, create a distinct linked `PHONE_IN` or `PHONE_OUT` interaction, determined by the recording folder, with `occurredAt` equal to the time of the call, `ignored: false`, and no event-booking links.

There are no existing CallRecord rows, so no legacy backfill is needed.

### `File`

For each imported object, create a normal `File` row:

- `gcsPath`: the complete Firebase object path exactly as listed.
- `originalName`: the object basename exactly as listed.
- `extension`: normalized lower-case file extension.
- `eventBookingId`: `null`.
- `createdAt` / `updatedAt`: normal database timestamps; do not backdate them to the time of the call.

`File.gcsPath` remains globally unique and provides a second identity guard alongside `CallRecord.id`.

### Migration requirements

Create a Prisma migration and regenerate the client. The migration changes `CallRecord.id` generation behavior, adds the non-null `occurredAt` column plus its index, and makes `customerInteractionId` unique. Existing data must not contain duplicate non-null `customerInteractionId` values.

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

The endpoint returns `200` only after its synchronous scan finishes. Response body:

```json
{
  "scanned": 42,
  "created": 12,
  "alreadyImported": 28,
  "skipped": 2
}
```

The response deliberately includes counts only. It must not include object paths, phone numbers, skip reasons, or a list of created records. Per-object details are available in server logs. A per-object persistence failure rolls back that object's transaction, is logged, and counts as `skipped`; the scan continues with later objects.

Count invariant:

```text
scanned = created + alreadyImported + skipped
```

`scanned` counts only objects whose time of the call is on or after the inclusive threshold, and objects without a readable time. An object encountered while traversing a directory but older than the threshold is ignored and contributes to none of the counters.

### Existing CallRecord routes

Remove the manual creation route:

- Delete `POST /call-records`.
- Delete its payload parsing, service function, and tests.

Retain these read-only routes for imported data:

- `GET /call-records`
- `GET /call-records/{id}`

Include `occurredAt` in their responses. The CallRecord `id` returned by these routes is the queryable opaque source call ID.

List records newest-first by a stable composite ordering of `occurredAt DESC, id DESC` (or an equivalent documented deterministic ordering). Replace the current created-at-only cursor with a cursor containing both values, and index `occurredAt` accordingly. This prevents duplicates or omissions when multiple calls have the same time.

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
6. Obtain/use each object's `recordedAt` and `durationMs` labels and server-issued `timeCreated`. Do not read the audio content.
7. If the time of the call is before the threshold, ignore the object without incrementing a counter.
8. Validate the full path and extract `callId`, canonical phone numbers, basename, and normalized extension.

The uploader's folder-date guarantee is necessary for daily scanning efficiency. The server still uses the time of the call, not path date, to determine whether an encountered object is eligible and when the call occurred.

### Classification before persistence

For each time-eligible object:

1. **Malformed/unsupported object** — invalid path, delimiter grammar, non-canonical numbers, unsupported extension, missing required metadata, an unreadable `recordedAt` label, or another object-specific validation failure:
   - Log the hashed object ID and the reason.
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
   - `occurredAt = the time of the call`.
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

Logs hold the hashed object ID and a reason code, never the object's path or a phone number. They must not hold credentials, authorization headers, or audio content either.

### System failures

The following are not skip conditions:

- Bucket-listing failure.
- Object-metadata retrieval failure caused by provider/network/authentication/authorization issues.
- An unexpected database error other than the expected idempotency unique-constraint race.

Stop the scan and return an error. Use `502` or `503` for Firebase/Cloud Storage provider failures as appropriate, and `500` for unexpected persistence failures. Rows committed for earlier objects remain committed; a retry is safe because imports are idempotent.

## Implementation structure

Suggested modules:

- `src/call-record/call-record-storage.ts`: narrow storage gateway interface plus the `@google-cloud/storage` production implementation. Own the paginated prefix listing. The bucket name comes from `src/config/storage.ts`.
- `src/call-record/call-recording-path.ts`: reads a call from the path and the times of its recording.
- `src/call-record/call-record-import.ts`: classification and transactional import of one recording.
- `src/call-record/call-record-sync.ts`: date traversal, counters, and error mapping.
- `src/call-record/call-record.service.ts`: retain read operations; remove manual create; delegate sync to the sync module.
- `src/call-record/call-record.validation.ts`: remove create validation; add strict sync request validation.
- `src/call-record/call-record.router.ts`: remove `POST /`; add `POST /sync`; keep the two GET routes.
- `prisma/schema.prisma` and a generated migration: CallRecord changes described above.
- `docs/api-reference.md` and `docs/openapi.yaml`: remove the manual create contract and document the sync/read contracts.

Keep the storage gateway injectable. Automated tests must use a fake gateway or a local storage server and never access the real Firebase bucket or require real Google credentials.

## Test plan

### Schema and read API

- Migration applies to an empty database.
- Direct manual `POST /call-records` no longer exists.
- CallRecord `id` accepts the opaque imported call ID.
- Read endpoints include `occurredAt`.
- Listing filters by phone number as it does today and orders/cursors deterministically by `occurredAt` and `id`.

### Request validation

- Missing, malformed, impossible, future, and over-one-year `fromDate` values return `400`.
- Date boundary behavior is tested with `Asia/Kolkata`, including midnight and year transitions.
- Authentication is required.

### Storage traversal

- Prefixes are generated for every inclusive date in the range.
- Paginated results from multiple pages/days are all processed.
- Objects before the threshold, by the time of the call, encountered in a traversed prefix are excluded from all counters.
- Automated tests use the production gateway only with the local storage server of `tests/fake-google-storage.ts`.

### Object parsing

- Valid examples for each allowed extension, including upper-case suffix normalization.
- Invalid prefix, path depth, date directory shape, missing fields, delimiter violations, slash/`__` in `callId`, unsupported extension, and non-canonical phone numbers are skipped and logged.
- Opaque non-UUID call IDs and case-distinct IDs are accepted as agreed.

### Persistence, retries, and errors

- A new object creates exactly one File and one CallRecord in one transaction; File has null `eventBookingId` and CallRecord uses the `recordedAt` label for `occurredAt`, or `timeCreated` without one.
- An unreadable `recordedAt` label, and a folder of another day than the call, are skipped and logged, through the storage event and through `/sync`.
- A usable `durationMs` label becomes the length of the call. A missing or unreadable one leaves it null and skips nothing.
- Repeating the sync reports `alreadyImported` without extra rows.
- Simulated concurrent unique conflicts are reclassified correctly.
- Same ID/different path and File-only/path collision are logged and skipped without mutation.
- A failure between File and CallRecord creation rolls back both rows.
- Object-level failures do not stop later valid imports.
- Storage provider failures abort with `502`/`503` after preserving prior commits.
- Unexpected database failures abort with `500`.
- Counts obey `scanned = created + alreadyImported + skipped`, and no per-object details appear in the response.

## Acceptance criteria

The feature is complete when a bearer-authenticated client can synchronously request an allowed date range, the backend lists only the relevant Firebase prefixes without reading audio bytes, and every valid unimported object results in exactly one File plus one CallRecord with deterministic, repeat-safe identity and timestamp semantics. Invalid or conflicting objects are observable through logs and aggregate counts without blocking valid imports; provider/system errors are explicit and safely retryable.
