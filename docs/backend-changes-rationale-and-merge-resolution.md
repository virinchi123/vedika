# Backend remediation: changes, rationale, and merge resolution

- **Repository:** `/Users/ivvineeth/Personal/React Native/vedika`
- **Implementation snapshot:** 2026-07-20
- **Pulled upstream revision:** `1d59377` (`Added call recording sync endpoint`)
- **Local work started from:** `14cb526` (`Removed runtime.ts and added deploy files`)

## 1. Purpose and scope

This document records the backend work completed during the full Android and backend audit. It explains:

- what changed;
- why each change was needed;
- the reasoning behind the implementation;
- the database migrations and API-contract changes;
- how the pull/autostash conflicts were resolved; and
- what was verified after the resolution.

The implementation snapshot contains the pulled Firebase call-record sync work and the local remediation work integrated on top of it. The sections below describe the resulting backend as one coherent contract, while the merge-resolution section distinguishes the upstream and local sides where that history matters.

### Product assumption used throughout

Vedika is operated by exactly two trusted users: one user labelled **super admin** and one labelled **manager**. These names are deployment labels, not backend authorization roles. Both authenticated users intentionally have the same visibility and can see and modify all records.

The fixes therefore do **not** introduce record ownership or role-based filtering. They focus on preventing public account creation, preserving the exact two-user account set, and making concurrent edits by the two operators safe and visible.

## 2. Executive summary

The audit found that the backend needed stronger guarantees around retry safety, concurrent edits, financial truth, storage cleanup, database targeting, deployment, and the newly pulled call-import workflow. The remediation follows five recurring principles:

1. **The database is the final authority.** API checks produce clear errors, while foreign keys, unique indexes, check constraints, and triggers protect the same invariants against races and older writers.
2. **Shared edits use observed state.** Mutations include `expectedUpdatedAt`, expected link sets, or expected recording/file identifiers. A stale request returns `409` instead of silently overwriting another user's work.
3. **Retryable writes are durable.** Booking creation, payment creation, financial batches, refresh rotation, call import, and selected desired-state operations can recover from duplicate requests or a lost response without duplicating business data.
4. **Destructive changes are explicit.** Provider replacement, voice-note removal, file retirement, payment classification, and credential rotation require an explicit intent or precondition. Omission never means deletion.
5. **Lock order is deterministic.** Transactions lock shared resources in a consistent hierarchy so concurrent actions complete safely without silent data loss or avoidable deadlocks.

The most important behavior changes are:

- production self-registration is permanently disabled and exactly two fixed users are provisioned or rotated through explicit one-shot commands;
- refresh-token rotation can replay an identical lost-response request for five minutes without storing plaintext tokens;
- booking updates, lookup updates, interaction edits, call tagging, payment replacement, service/provider edits, invoice changes, and booking-followup completion now detect stale observed state;
- payment rows are the financial ledger and service totals are protected projections;
- event and payment creation can be retried safely using immutable response snapshots;
- file deletion is reference-safe, and replaced invoices use a durable retirement outbox;
- call recordings are imported from Firebase metadata, then explicitly tagged to customer interactions with compare-and-set semantics;
- time ranges, Indian phone numbers, money bounds, user emails, and booking time order are normalized or enforced consistently; and
- Docker startup applies migrations before starting the API, while destructive test operations require explicit confirmation of the live test database and schema.

## 3. Authentication and the two-user operating model

### 3.1 Public registration policy

**What changed**

- Production self-registration is disabled unconditionally, even if `ALLOW_PUBLIC_REGISTRATION=true` is set accidentally.
- Development registration defaults to disabled and requires an explicit non-production opt-in.
- Tests default registration to enabled so isolated auth integration tests remain practical.
- `POST /auth/register` returns `403` when registration is disabled.
- The README, API reference, and OpenAPI contract explain that super admin and manager are labels and that both authenticated users have full record visibility.

**Why it changed**

An open registration route is unnecessary for an application with exactly two trusted operators. Leaving it controlled only by an environment variable would allow a deployment typo to create unauthorized accounts.

**Implementation thought**

The production denial is encoded in policy code instead of being a configurable default. This is deliberately fail-closed. The implementation does not invent RBAC because doing so would conflict with the requirement that both users see the same data.

**Main files**

- `src/auth/registration-policy.ts`
- `src/auth/auth.router.ts`
- `src/config/app.ts`
- `src/config/env.ts`
- `tests/registration-policy.test.ts`

### 3.2 Fixed-user provisioning

**What changed**

- Added `npm run provision:fixed-users`, a production-only, create-only command for the configured admin and manager.
- The command requires the exact confirmation phrase `provision-exactly-two-vedika-users`.
- Both emails must be distinct, valid, trimmed, and lowercase. Passwords are read only from environment variables and must pass password validation.
- Before writing, the command audits the database for normalized duplicates, noncanonical stored emails, and unexpected users.
- It creates only missing configured users. Re-running it leaves existing password hashes and sessions unchanged.
- An advisory transaction lock and `LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE` make the audit and creation atomic.
- Password hashes are prepared before the transaction lock is acquired, and logs contain only account labels and results.

**Why it changed**

Provisioning must establish the exact two-user invariant without silently adopting, deleting, or modifying unexpected accounts. It also must not rotate passwords whenever a container restarts.

**Implementation thought**

Provisioning and credential rotation are separate operations with different intent and blast radius. Create-only replay makes provisioning operationally safe. Locking coordinates concurrent or older provisioning commands, while doing expensive hashing before the lock minimizes the time other account administration is blocked.

**Main files**

- `src/auth/fixed-user-provisioning.ts`
- `src/scripts/provision-fixed-users.ts`
- `tests/fixed-user-provisioning.test.ts`
- `tests/fixed-user-provisioning.integration.test.ts`

### 3.3 Explicit credential rotation

**What changed**

- Added `npm run rotate:fixed-user-credential`, a production-only one-shot command targeting one configured user.
- Confirmation is bound to the normalized target email: `rotate-one-fixed-vedika-user:<email>:and-revoke-all-sessions`.
- Rotation refuses to run unless the database contains exactly the configured admin and manager.
- The password update, deletion of refresh-replay records, and revocation of every session for the selected user happen in one transaction.
- Login holds a `FOR SHARE` lock on the user row through password verification and session creation.
- The other fixed user's password and sessions are unaffected.

**Why it changed**

Changing a password without revoking existing sessions would leave the old credentials effectively usable. A login that verifies the old hash concurrently could also create a new session just after a naive revocation query.

**Implementation thought**

The user-row read lock lets normal logins proceed concurrently but serializes them against credential rotation. The target-bound confirmation makes an operator acknowledge exactly which account will be changed and that all of its sessions will be revoked.

**Main files**

- `src/auth/fixed-user-credential-rotation.ts`
- `src/scripts/rotate-fixed-user-credential.ts`
- `src/auth/auth.service.ts`
- `tests/fixed-user-credential-rotation.test.ts`
- `tests/fixed-user-credential-rotation.integration.test.ts`

### 3.4 Replay-safe refresh-token rotation

**What changed**

- Refresh requests now include `refreshRequestId` and `sessionGeneration`.
- Auth responses include the server-issued generation; a new session starts at generation `0`.
- `Session` stores `refreshGeneration`.
- `RefreshTokenReplay` stores hash-backed recovery metadata for only the immediately previous generation.
- The next opaque refresh token is deterministically derived with a domain-separated HMAC using the session, previous token, request ID, next generation, and optional device name.
- Rotation compares the old token hash and generation atomically. Only one distinct concurrent request advances a session.
- The same request can be replayed for five minutes and receives the same token, expiry, and generation after a lost response.
- A different request ID, generation, device name, an expired retry, or a retry older than one generation is rejected.
- Logout presented with the immediately previous token resolves through the replay record and revokes the current session.

**Why it changed**

One-time refresh rotation can strand a mobile client when the database commit succeeds but the `200` response is lost. Retrying the old token would normally look like theft or reuse.

**Implementation thought**

Deterministic derivation recovers the exact response without storing a plaintext refresh token. Exact request matching prevents a competing request from being mistaken for a retry. Retaining only one generation bounds both storage and replay exposure.

This is an intentional client contract change: Android must durably store the refresh token and generation, freeze one request ID and payload before sending, reuse them until the result is committed, and then atomically replace the token and generation.

**Main files**

- `src/auth/auth.router.ts`
- `src/auth/auth.service.ts`
- `src/auth/auth.validation.ts`
- `src/auth/tokens.ts`
- `prisma/schema.prisma`
- `tests/auth.integration.test.ts`
- `tests/auth.validation.test.ts`

### 3.5 Canonical user emails

**What changed**

- A migration audits for normalized duplicates and noncanonical stored email values before adding constraints.
- A functional unique index protects `lower(btrim("emailAddress"))`.
- A check constraint requires the stored value to already equal its trimmed lowercase form.
- Provisioning and rotation repeat the same audit before account administration.

**Why and implementation thought**

Application-only normalization cannot protect against old binaries, direct SQL, or administration scripts. The migration intentionally fails instead of guessing which case-variant account is legitimate.

## 4. Database, test, and deployment safety

### 4.1 PostgreSQL connection and schema hardening

**What changed**

- URL-level PostgreSQL `options` is removed from the runtime connection string.
- The runtime connection sets an explicitly quoted, trusted `search_path`.
- Prisma's adapter receives the configured schema namespace.
- Supported parameters such as `schema` and `sslmode` are preserved.

**Why it changed**

Connection-string `options` can override surrounding pool configuration and direct reads, writes, tests, or migrations to an unintended schema.

**Implementation thought**

The configured Prisma `schema` parameter is the single supported namespace input. Arbitrary URL-level PostgreSQL options are intentionally discarded and must be supplied through a trusted configuration channel.

**Main files**

- `src/config/postgres-connection.ts`
- `src/config/database.ts`
- `src/lib/prisma.ts`
- `tests/postgres-connection.test.ts`

### 4.2 Destructive test-database guard

**What changed**

Destructive migration or cleanup work now requires all of the following:

- `NODE_ENV=test`;
- a standalone `test` identifier segment in the configured database or schema; and
- an exact `TEST_DATABASE_DESTRUCTIVE_TARGET=<database>/<schema>` confirmation.

A live query verifies `current_database()` and `current_schema()` before migration or cleanup. The integration command explicitly runs Prisma generation, the safety preflight, migrations, and tests. Cleanup also knows about the new idempotency/replay tables, uses a foreign-key-safe deletion order, and opts into the classified-payment writer guard where required.

**Why it changed**

A substring check could accept unsafe names such as `latest` or `contest`, and a connection string can disagree with the database/schema actually selected by the server.

**Implementation thought**

Configuration validation and live-target verification are both required. The helper does not create databases or schemas; destructive intent remains an explicit operator action.

**Main files**

- `src/config/test-database-safety.ts`
- `scripts/assert-safe-test-database.ts`
- `tests/integration-test-utils.ts`
- `tests/database-safety.test.ts`
- `package.json`

### 4.3 Docker runtime and migrations

**What changed**

- The runtime image now contains Prisma migrations, `prisma.config.ts`, the source configuration modules loaded by the Prisma CLI, the registration-policy dependency, and `docker/entrypoint.sh`.
- The entrypoint runs `prisma migrate deploy` before `node dist/server.js`.
- `set -eu` stops startup when migration fails, and `exec` preserves correct process signals.
- Compiled fixed-user provisioning and rotation commands are included but are not run on startup.
- The local experimental `src/config/runtime.ts` is excluded from the Docker context.

**Why it changed**

The previous runtime image could start application code against an old schema and did not contain every source dependency needed by Prisma configuration.

**Implementation thought**

Schema deployment is automatic and fail-closed. Account administration remains explicit so a restart cannot unexpectedly change credentials or sessions. This makes the image slightly larger but makes the runtime migration path self-contained.

**Main files**

- `.dockerignore`
- `Dockerfile`
- `docker/entrypoint.sh`
- `tests/docker-runtime.test.ts`

## 5. Shared validation and concurrency conventions

### 5.1 Strict instants and time ranges

- `src/lib/iso-instant.ts` requires a real ISO-8601 instant with `Z` or an explicit offset.
- Date-only values, impossible dates, missing offsets, and invalid offset ranges are rejected instead of relying on JavaScript rollover behavior.
- Explicit list ranges use half-open boundaries: `from` is inclusive and `before` is exclusive.

This avoids device-timezone ambiguity and inclusive end-of-day/millisecond errors.

### 5.2 Indian phone normalization

- Booking writes and phone filters use the shared Indian-number normalizer.
- Recognized forms such as `+91`, `0091`, a leading zero, spaces, and punctuation become the same canonical 10-digit number.
- Input is accepted when the supported prefix/format cleanup produces exactly 10 digits; values that cannot normalize to 10 digits are rejected. This helper normalizes Indian-style prefixes and formatting but does not validate mobile-number allocation ranges.
- Historical data is changed only when it can be normalized safely; unrecognized values are preserved rather than guessed.

This makes event search and call matching stable across formatting variants.

### 5.3 Money bounds

- `src/lib/money.ts` centralizes the PostgreSQL `NUMERIC(10,2)` maximum of `99999999.99`.
- Service, payment, batch, and aggregate calculations reject negative or out-of-range values before the database would fail.

### 5.4 Optimistic concurrency

- The shared edit paths hardened in this remediation require observed versions such as `expectedUpdatedAt`, expected IDs, or expected link sets. This does not imply that every route or delete operation accepts a version precondition.
- Event-type, event-status, and service-provider compare-and-set implementations explicitly advance `updatedAt` beyond the observed version when needed. Other protected paths compare the exact observed timestamp or relationship state and use Prisma/database transaction behavior; they do not all implement a forced one-millisecond increment.
- A stale protected request returns `409` and requires the client to reload current state.

This is important even with only two users: both can edit the same record at nearly the same time.

### 5.5 Database-backed integrity

- Foreign-key-protected deletes are translated into domain-specific `409` responses.
- Sorted row locks and advisory locks give related workflows a consistent acquisition order.
- Checks, unique constraints, `RESTRICT` relationships, and triggers remain authoritative if validation is bypassed or an older instance is still running.

## 6. Calendar and event bookings

### 6.1 Calendar and booking ranges

**What changed**

- Calendar and booking lists accept `fromInstant` and `beforeInstant` with explicit offsets.
- Explicit ranges use overlap semantics: `bookingEnd > fromInstant` and `bookingStart < beforeInstant`.
- Legacy `fromDate`/`toDate` remains supported using complete UTC-day boundaries.
- Calendar's upper bound is now `< start-of-next-day`, not `<= end-of-day`.
- A booking must satisfy `bookingEnd > bookingStart` in both validation and PostgreSQL.

**Why and implementation thought**

Half-open ranges compose cleanly across pages and adjacent windows. They avoid timezone-dependent interpretation and do not lose rows with sub-millisecond precision. The database check protects time order against future writers that bypass the API.

### 6.2 Booking phone data

**What changed**

- All three booking phone fields are normalized on create and update.
- Phone filtering normalizes the query and compares all three fields exactly.
- Existing safely recognizable values are backfilled without changing `updatedAt`.

**Why and implementation thought**

Changing `updatedAt` during a data cleanup would create false concurrency conflicts. Preserving unrecognized legacy values avoids destructive assumptions.

### 6.3 Durable booking-creation idempotency

**What changed**

- `POST /event-bookings` accepts an optional `Idempotency-Key`.
- The request hash uses the normalized payload and sorted provider IDs.
- The first response is stored as an immutable snapshot.
- An identical retry returns that original snapshot with `Idempotency-Replayed: true`, even if the booking was later edited or deleted.
- Reusing a key for different normalized input returns a conflict.

**Why it changed**

Slow networks, double taps, and a lost HTTP response could create duplicate events.

**Implementation thought**

Reconstructing a replay from the current booking would be incorrect after later edits. Persisting the original result preserves the meaning of idempotency. The nullable booking reference survives deletion while the response snapshot remains available.

An earlier snapshot backfill could serialize PostgreSQL `timestamp without time zone` values with a misleading `Z` suffix when the migration session was not UTC. Rather than modifying an already-applied migration, a forward repair examines the database/session provenance, corrects snapshots only when the original offset can be established, preserves already-canonical snapshots, and fails visibly when a safe answer cannot be proven. This favors an explicit deployment stop over silently shifting event times.

### 6.4 Booking updates and provider relationships

**What changed**

- Booking updates require `expectedUpdatedAt`.
- Provider changes are additive by default.
- Exact replacement requires `replaceServiceProviders: true`.
- `PATCH /event-bookings/{id}/service-providers` explicitly attaches providers without removing existing ones.
- Provider removal is blocked if its service has payments, an invoice, or non-zero financial state.
- Booking deletion is blocked when service financial history exists.
- Detail responses now include complete service timestamps and invoice metadata.

**Why it changed**

A list posted from stale UI state must not silently remove another operator's provider. Deleting a provider-backed `Service` must not erase or orphan financial history.

**Implementation thought**

Additive behavior is the safe default; destructive replacement must be named explicitly. Row locks serialize provider-set changes against payment creation so the winner is deterministic: removal either sees and rejects the payment, or it completes first and the later payment fails safely at the reference boundary.

**Main files for section 6**

- `src/calendar-event/calendar-event.service.ts`
- `src/calendar-event/calendar-event.validation.ts`
- `src/event-booking/event-booking.router.ts`
- `src/event-booking/event-booking.service.ts`
- `src/event-booking/event-booking.validation.ts`
- `src/lib/iso-instant.ts`
- `src/lib/phone-number.ts`
- `tests/calendar-event.integration.test.ts`
- `tests/event-booking.integration.test.ts`
- `tests/event-booking-phone-migration.integration.test.ts`
- `tests/event-booking-snapshot-migration.integration.test.ts`

## 7. Event types, event statuses, and service providers

### 7.1 Event types and statuses

**What changed**

- `PUT /event-types/{id}` and `PUT /event-statuses/{id}` require `expectedUpdatedAt`.
- Only one mutation from an observed version succeeds; a stale attempt returns `409`.
- Deleting a type or status referenced by a booking produces a deliberate `409`.
- Duplicate-name, missing-record, and reference-conflict errors remain distinguishable.

**Why and implementation thought**

These are shared administrative values. Compare-and-set updates expose conflicting edits instead of accepting last-write-wins, and translated FK errors give the app an actionable response instead of a raw database failure.

### 7.2 Service-provider updates and bulk rates

**What changed**

- General provider updates require `expectedUpdatedAt`.
- Added atomic `PUT /service-providers/commission-rates`.
- A bulk request accepts 1-1000 unique providers, validates a 0-100 rate and observed version for each, and updates all or none.
- Rows are locked by sorted provider ID, while the response preserves request order.
- Provider deletion conflict handling includes both services and followups.

**Why and implementation thought**

The rate screen is one logical edit. Partial success would leave a mixed rate set. Sorted lock order prevents reverse-ordered concurrent batches from deadlocking, and per-provider versions keep the batch from overwriting newer individual edits.

**Main files**

- `src/event-type/event-type.service.ts`
- `src/event-type/event-type.validation.ts`
- `src/event-status/event-status.service.ts`
- `src/event-status/event-status.validation.ts`
- `src/service-provider/service-provider.router.ts`
- `src/service-provider/service-provider.service.ts`
- `src/service-provider/service-provider.validation.ts`
- `src/lib/crud-service.ts`

## 8. Customer interactions and voice notes

### 8.1 Interaction types, lists, and reverse links

**What changed**

- Added `PHONE_OUT` alongside `WALK_IN`, `PHONE_IN`, and `MISSED_CALL`.
- List filtering now supports `eventBookingId`, `ignored`, `unlinkedOnly`, half-open `occurredAtFrom`/`occurredAtBefore`, `phoneOnly`, and exact `recordingGcsPath`.
- `eventBookingId` and `unlinkedOnly` are mutually exclusive.
- Responses include booking summaries and sorted reverse-linked `callRecordIds`.
- The occurred-time index supports the new filters and stable retrieval.

**Why and implementation thought**

The Android workflow needs to distinguish inbound and outbound calls, find unprocessed interactions, locate an exact recording, and see both event and call associations without issuing ambiguous client-side joins.

### 8.2 Interaction edits, ignore state, and booking links

**What changed**

- Full updates require `expectedUpdatedAt` and `expectedEventBookingIds`.
- Additive `PATCH /customer-interactions/{id}/event-bookings` and replacement `PUT /customer-interactions/{id}/event-bookings` use the same observed link-set and version preconditions.
- `PATCH /customer-interactions/{id}/ignore` also requires the observed version and link set.
- An ignored interaction cannot be linked to bookings; it must be unignored first.

**Why and implementation thought**

The relationship set is shared state. Checking only the interaction row would still allow one user to overwrite links added by the other. Including the observed IDs makes the entire user-visible state part of the compare-and-set operation.

### 8.3 Voice-note preservation and cleanup

**What changed**

- Voice notes are valid for phone interactions, including outbound calls.
- Omitting `voiceNote` or sending it as `null` preserves the current recording.
- `clearVoiceNote: true` is the only destructive detach instruction.
- Recording replacement or removal requires both `expectedRecordingFileId` and `expectedRecordingGcsPath`.
- File cleanup locks the file and checks remaining voice-note, call-record, and payment-proof references before deletion.

**Why it changed**

An ordinary interaction edit must not erase a recording simply because the client did not re-send its metadata. Concurrent voice-note and call-tagging work also must not delete a file that another durable record still references.

**Implementation thought**

The API separates omission, preservation, replacement, and explicit clearing. Recording identity preconditions catch stale UI, and reference checks plus database constraints make cleanup safe under concurrency.

**Main files**

- `src/customer-interaction/customer-interaction.router.ts`
- `src/customer-interaction/customer-interaction.service.ts`
- `src/customer-interaction/customer-interaction.validation.ts`
- `tests/customer-interaction.integration.test.ts`

## 9. Call-record import, listing, and post-fetch tagging

This flow was the most important integration point after the pull. The final design deliberately separates **source import** from **business classification**:

1. Firebase metadata imports a call and its file reference without guessing a business association.
2. The first tag/ignore action atomically claims one permanent pathless phone interaction as the call's recording owner.
3. User-visible tag, retag, and untag actions use versioned event-booking links on that interaction; mutable legacy call associations still use compare-and-set protection.

### 9.1 Firebase metadata sync

**What changed**

- `POST /call-records/sync` accepts a strict `fromDate` in `YYYY-MM-DD` format.
- The date is interpreted in `Asia/Kolkata`, cannot be in the future, and cannot be more than one calendar year old.
- The sync scans both incoming and outgoing Firebase Storage metadata by day and page. It does not download recording bytes.
- The expected bucket is `vedika-494214.firebasestorage.app`.
- Added `@google-cloud/storage` as the narrow runtime dependency used to page through object metadata; the corresponding Yarn lockfile was updated.
- Expected object paths are `call-recordings/{incoming|outgoing}/YYYY/MM/DD/{callId}__{caller10Digits}__{receiver10Digits}.{extension}`; no other direction folder is accepted.
- Supported extensions are lowercase `mp3`, `m4a`, `ogg`, and `wav` after normalization.
- The opaque source `callId` becomes `CallRecord.id`.
- Source call IDs with leading/trailing whitespace, whitespace-only IDs, and URL dot segments (`.`/`..`) are rejected rather than persisting visually ambiguous or unaddressable identifiers.
- Firebase `timeCreated` becomes `occurredAt`, and the folder date must match it in `Asia/Kolkata`.
- Caller and receiver numbers must already be canonical 10-digit values in the source path before they are persisted.
- Each valid object creates its `File` and `CallRecord` in one transaction.
- Unique `CallRecord.id` and `File.gcsPath` constraints make retries safe and detect collisions.
- One Cloud Storage client and bucket handle are reused across every requested day/direction prefix, avoiding hundreds of repeated authentication-client constructions on a maximum-range request.
- Invalid or conflicting objects are logged and counted as skipped; provider failures return `502`.
- The response retains `scanned`, `created`, `alreadyImported`, and `skipped`, and also returns every persisted call in the requested Kolkata occurrence range ordered `occurredAt DESC, id DESC`.
- Returned calls include nullable `customerInteractionId` and nested File metadata (`id`, `gcsPath`, `extension`, `originalName`) so Android can play the recording and infer direction from the path.
- The range result is queried after the scan, so an idempotent retry still returns the same relevant calls even when every object is counted as `alreadyImported`.
- Manual `POST /call-records` creation is intentionally absent.

**Why it changed**

Call records should reflect source-owned recording metadata, not arbitrary client-created rows. A metadata-only scan minimizes transfer and avoids handling recording bytes in the API process.

**Implementation thought**

Each object has its own transaction so one malformed object does not roll back valid imports from the same scan. Unique constraints make the partial-progress model retry-safe. Querying the persisted range after the scan makes the response authoritative rather than dependent on what happened to be created during that request. The tradeoff is that a provider error can leave earlier objects imported; retrying is the intended recovery path.

No automatic interaction match is attempted. Phone numbers and timestamps can be ambiguous, so the user makes the final association explicitly.

### 9.2 Stable call listing and filters

**What changed**

- Call responses include `occurredAt`, nullable `customerInteractionId`, and the same nullable nested File projection used by sync.
- Lists use stable `occurredAt DESC, id DESC` cursor ordering.
- Filters support normalized `phoneNumber`, exact `customerInteractionId`, and `unlinkedOnly`.
- `customerInteractionId` and `unlinkedOnly` cannot be combined.

**Why and implementation thought**

Import order is not call order, so pagination must use the source occurrence time with ID as a deterministic tie-breaker. Link filters let Android present untagged calls and the calls attached to a selected interaction without filtering incomplete pages on-device.

### 9.3 Claim, tag, retag, and untag after fetch

**What changed**

- Added `POST /call-records/{id}/customer-interaction` as an atomic, idempotent interaction claim.
- For an unlinked call, the server creates a pathless `CustomerInteraction` and associates the
  `CallRecord` in the same transaction. It derives `PHONE_IN`/`PHONE_OUT` from the exact canonical
  recording path and copies the call's authoritative `occurredAt`.
- A retry with `expectedCustomerInteractionId: null` returns an existing association, covering a
  successful first response that was lost. A matching non-null expected id also returns the current
  association; a different non-null value returns `409`.
- The claim returns both the shared CallRecord response and the normal CustomerInteraction response.
- New claims use a deterministic UUID-format interaction ID derived from the immutable CallRecord ID.
- The claim-created call-to-interaction ownership link is permanent. Association PATCH attempts to
  clear or replace it return `409`, and the database prevents deletion of the referenced interaction.
  User-visible tag/retag/untag changes event-booking links on that interaction instead.
- Missing or non-canonical incoming/outgoing recording paths return `409` before an interaction is
  created.
- Retained `PATCH /call-records/{id}/customer-interaction` for mutable legacy/manual associations.
- Both `customerInteractionId` and `expectedCustomerInteractionId` are required and nullable.
- `null -> id` tags, `id -> another id` retags, and `id -> null` untags.
- A missing call or interaction returns `404`; a stale observed association returns `409`.

**Why it changed**

The earlier Android flow created a pathless interaction and associated the call in two requests. If
the create committed but its HTTP response was lost, the client did not know the new interaction ID
and could neither associate nor safely clean it up. A retry created another phantom interaction.
Moving that transition behind one backend transaction removes the failure gap.

After fetching recordings, both operators can also open the same unlinked call. A naive update would
let the second response silently overwrite the first user's tag.

**Implementation thought**

The claim and association transactions share a transaction-scoped advisory lock keyed by call ID.
The claim locks an existing interaction before the CallRecord, matching the deletion lock order. If
the call remains unlinked, it creates the interaction and updates the CallRecord before commit; any
failure rolls both changes back. Concurrent or lost-response retries return the one persisted
interaction instead of creating another. Both response projections are read before the claim
transaction commits, so concurrent association/deletion work cannot produce a mismatched success
envelope. Deterministic identity plus immutable ownership also closes the later
claim -> untag/retag/delete -> retry gap that a transaction alone cannot close.

The PATCH association transaction:

1. takes a transaction-scoped advisory lock keyed by call ID;
2. reads the current association snapshot;
3. locks the current and proposed customer interactions in sorted order with `FOR KEY SHARE`;
4. locks the call row with `FOR UPDATE`;
5. re-reads the association;
6. verifies both the transaction snapshot and the client's `expectedCustomerInteractionId`; and
7. rejects a change to deterministic claim ownership, otherwise applies the mutable legacy update or returns `409`.

The sorted interaction locks coordinate with interaction deletion and reduce deadlock risk. The explicit expected association gives the Android UI a clean conflict path: reload the call and show the currently selected interaction. Android's current claimed-call tag and untag paths already update event-booking links, so permanent recording ownership does not remove user-visible tagging behavior.

### 9.4 Call-sync and tagging validation

The call-record integration suite covers:

- authentication;
- rejection of the removed manual-create route;
- get and missing-record behavior;
- strict sync dates;
- exact request-key rejection for sync, claim, and association bodies;
- daily incoming and outgoing prefix traversal and exact direction-path validation;
- production gateway pagination, metadata normalization, and one-client/bucket reuse with an injected fake Storage client;
- valid multi-object import and supported extensions;
- malformed names or missing metadata;
- replay, ID/path collisions, and provider `502` errors;
- a barrier-controlled concurrent import that exercises unique-conflict reclassification and proves one File/CallRecord;
- authoritative range results on both initial sync and fully idempotent retry;
- rejection of blank, leading/trailing-whitespace, and URL-dot-segment source call IDs;
- initial, repeated, and concurrent atomic interaction claims;
- durable claim ownership across attempted untag, retag, deletion, and retry;
- stale claim expectations and invalid/missing recording-path rejection without orphan rows;
- **sync followed by tag**, which proves that a freshly imported call can be associated;
- stable occurrence-time pagination and tie handling;
- normalized phone, linked, and unlinked filters;
- invalid cursor/filter combinations; and
- mutable legacy association tag, retag, untag, missing-target, and concurrent `200`/`409` compare-and-set behavior.

**Main files**

- `src/call-record/call-record.router.ts`
- `src/call-record/call-record-storage.ts`
- `src/call-record/call-record.response.ts`
- `src/call-record/call-record-sync.ts`
- `src/call-record/call-record.service.ts`
- `src/call-record/call-record.validation.ts`
- `src/lib/listing.ts`
- `package.json`
- `yarn.lock`
- `prisma/migrations/20260720120000_add_call_record_occurrence_time/migration.sql`
- `prisma/migrations/20260720200000_restrict_call_record_customer_interaction_delete/migration.sql`
- `tests/call-record.integration.test.ts`
- `docs/call-records-firebase-sync-spec.md`

## 10. Payments and accounting integrity

### 10.1 Explicit payment purpose

**What changed**

- Added `CUSTOMER_RECEIPT`, `COMMISSION_PAYOUT`, and `LEGACY_UNCLASSIFIED`.
- New API writes must explicitly provide a classified purpose.
- Historical rows become `LEGACY_UNCLASSIFIED`; their purpose is not guessed.
- List filtering supports `purpose`.
- A legacy payment must be classified before its amount, service, or deletion can change.
- Initial legacy classification is metadata-only and does not reapply the historical amount to service totals.

**Why it changed**

The old model could not tell whether an amount represented money received from a customer or commission paid to a provider. Guessing from existing values could corrupt accounting.

**Implementation thought**

The system exposes uncertainty honestly. An operator classifies legacy rows deliberately, while new writes cannot create more ambiguous data.

### 10.2 Payment-owned service totals

**What changed**

- `CUSTOMER_RECEIPT` rows adjust `Service.customerPaidAmount`.
- `COMMISSION_PAYOUT` rows adjust `Service.commissionPaidAmount`.
- An update reverses the old classified contribution and applies the new one atomically, including a move between services.
- A delete reverses the classified contribution.
- Totals cannot become negative or exceed `99999999.99`.
- Direct service updates cannot edit these two projections.

**Why it changed**

Allowing service edits and payment writes to change the same total created two sources of truth.

**Implementation thought**

Payment rows are the ledger; service totals are transactionally maintained projections. All financial paths share the same arithmetic and locks.

### 10.3 Payment idempotency, updates, deletion, and proof files

**What changed**

- Payment creation accepts optional idempotency and stores an immutable original response.
- Identical retries remain valid after the payment is edited or deleted; conflicting key reuse is rejected.
- Updates require `expectedUpdatedAt`.
- Payment deletion is supported and runs under the same ledger authorization and locking rules; unlike payment replacement, the current delete route does not take an `expectedUpdatedAt` request field.
- Responses include proof-file metadata.
- Proof files must be active and belong to the target service's booking.
- During safe legacy classification, an unowned proof can be attached to that booking if no cross-booking conflict exists.
- Payment-to-service and payment-to-proof relationships use `RESTRICT`.

**Why and implementation thought**

Financial retries must not duplicate money, and proof files must not be attached across events. Immutable replay preserves the original operation result. Database restrictions prevent a referenced service or proof from disappearing during a race.

### 10.4 Rolling-deploy writer protocol

**What changed**

- PostgreSQL triggers require transaction-local payment writer version `2` for classified `Payment` inserts, updates, or deletes.
- A second trigger requires the same writer version for changes to payment-derived service totals.
- Current code sets and verifies that version inside the transaction.
- Older instances can continue creating explicitly legacy-unclassified rows during a rolling deployment but cannot mutate classified ledger state or its projections.

**Why and implementation thought**

Application validation alone does not protect the database while old and new server versions overlap. Transaction-local configuration prevents the authorization marker from leaking through a pooled connection.

### 10.5 Lock hierarchy

Updates and deletes of existing payments use this consistent hierarchy when the resource exists:

1. payment-mutation advisory lock;
2. event-booking rows;
3. service rows;
4. proof-file rows; and
5. payment rows.

IDs are sorted when a set is locked. This prevents inverse-order deadlocks during cross-service moves and coordinates payment creation with booking, provider, and file deletion.

New-payment creation has no existing payment row to protect, so it does not take the per-payment advisory or row lock. It coordinates through the relevant booking, service, and proof-file locks before inserting the payment and adjusting the projection.

**Main files**

- `src/payment/payment.router.ts`
- `src/payment/payment.service.ts`
- `src/payment/payment.validation.ts`
- `src/payment/payment-writer-version.ts`
- `src/lib/money.ts`
- `tests/payment.integration.test.ts`
- `tests/payment-purpose-migration.integration.test.ts`

## 11. Services, financial batches, and invoices

### 11.1 Service field ownership

**What changed**

- Direct service `PATCH` permits only `contractedAmount`, `grossCommission`, and `deduction`.
- `customerPaidAmount` and `commissionPaidAmount` are read-only payment projections.
- Service edits require `expectedUpdatedAt`.
- All monetary inputs use the shared database-compatible bounds.
- Service responses include `invoiceFileId` and invoice metadata.

**Why and implementation thought**

Each financial fact must have one writer. Terms belong to the service form; paid totals belong to the payment ledger.

### 11.2 Atomic financial batches

**What changed**

- Added `POST /services/{id}/financial-batches`.
- One batch can update service terms, update payments, create payments, create inline proof-file records, and recalculate totals.
- A batch requires an `Idempotency-Key` and observed service version.
- Every nested payment creation has its own idempotency key.
- A request can contain at most 100 updates and 100 creations.
- Commission-payout creation requires proof metadata.
- The batch stores a durable normalized request hash and immutable response snapshot.

**Why it changed**

The Android financial screen represents one logical save. Separate HTTP calls could leave the service half-updated after a timeout or validation error.

**Implementation thought**

The entire form is one database transaction: every term, file, payment, and projection succeeds or all roll back. Batch updates and direct payment update/delete share per-payment advisory locks; create paths coordinate through booking, service, and proof-file locks because no payment row exists yet. Durable snapshots make a lost response safely replayable.

### 11.3 Service invoices and file retirement

**What changed**

- Added unique nullable `Service.invoiceFileId`.
- Added `PUT /services/{id}/invoice` to create, replace, or remove the invoice.
- The mutation checks the expected invoice file, service version, and booking version.
- Booking and service rows are locked parent-first.
- A retry describing the already-applied desired invoice succeeds, including for older clients without an idempotency key.
- A replaced or removed invoice becomes a retirement tombstone when no durable reference remains.

**Why it changed**

Invoice replacement crosses the database and object storage. Deleting the old file row immediately would lose the instruction to remove the object if storage cleanup failed.

**Implementation thought**

The database transition and the external deletion are separated through a durable outbox:

1. switch the service invoice and record retirement in one transaction;
2. let a client or worker delete the storage object; and
3. mark retirement complete through the API.

The desired-state replay rule makes retrying a completed invoice switch harmless.

**Main files**

- `src/service/service.router.ts`
- `src/service/service.service.ts`
- `src/service/service.validation.ts`
- `tests/service.integration.test.ts`
- `tests/service-api.integration.test.ts`

## 12. Files and the retirement outbox

### 12.1 General files

**What changed**

- Normal `POST /files` uploads now require `eventBookingId`; internal call-import and voice-note flows can still create their intentionally unowned source files through their own services.
- Added paginated `GET /files`, optionally filtered by `eventBookingId`.
- Normal listing returns only active files.
- Added `DELETE /files/{id}`.
- Missing files return `404`; referenced files and retirement tombstones return distinct `409` errors.
- Reference relationships from call records, payment proofs, and service invoices use database `RESTRICT` behavior.

**Why and implementation thought**

User-uploaded business files need an event owner so payment-proof and invoice validation can enforce same-booking boundaries. Source recordings use narrower internal paths because their booking or interaction association is intentionally established later.

A count-before-delete check has a race: another transaction can create a reference after the count. The foreign key makes the delete itself the atomic final decision.

### 12.2 Durable retirement

**What changed**

- `File` now records `retiredAt`, `retirementReason`, `retiredFromServiceId`, and `retirementCompletedAt`.
- Added `GET /file-retirements` with `PENDING`, `COMPLETED`, and `ALL` states.
- Added `POST /file-retirements/{id}/complete`.
- Completion is replay-safe and preserves the first completion timestamp.
- Retired files cannot be reused as proofs or deleted through the normal file endpoint.
- The unique `gcsPath` remains reserved permanently.
- A database check prevents partially populated retirement state, and an index supports pending cleanup.

**Why and implementation thought**

The tombstone is both a durable cleanup instruction and a protection against path reuse while the old external object may still exist. Keeping it costs a small amount of database growth but avoids lost cleanup work and unsafe object replacement.

**Main files**

- `src/file/file.router.ts`
- `src/file/file.service.ts`
- `src/file/file.validation.ts`
- `src/file/file-retirement.router.ts`
- `src/file/file-retirement.validation.ts`
- `src/app.ts`
- `tests/file.integration.test.ts`

## 13. Followup completion

**What changed**

- Added `POST /followups/{id}/complete`.
- Completing a booking followup atomically changes the booking status and deletes the followup.
- Booking completion requires `eventStatusId`, `expectedEventBookingUpdatedAt`, and `expectedEventStatusId`.
- A service followup is completed with an empty body and does not alter a booking status.
- Create-race FK errors are re-resolved so the response identifies the related record that actually disappeared.

**Why it changed**

Separate status-update and followup-delete requests could leave only half of the business action completed.

**Implementation thought**

Completion is one transaction. The lock order `EventStatus -> EventBooking -> Followup` matches related deletion paths. Observed booking version and status stop a stale followup screen from replacing a newer decision.

**Main files**

- `src/followup/followup.router.ts`
- `src/followup/followup.service.ts`
- `src/followup/followup.validation.ts`
- `tests/followup.integration.test.ts`

## 14. Prisma schema and migrations

Migrations remain append-only. When an earlier migration needed hardening, a forward repair was added instead of rewriting migration history that may already have been applied.

| Migration | What it changes | Why / implementation reasoning |
| --- | --- | --- |
| `20260719000000_add_payment_purpose` | Adds `PaymentPurpose`; marks historical rows `LEGACY_UNCLASSIFIED`; retains a legacy default for rolling deployment; adds `PHONE_OUT` enum values. | Historical payment meaning cannot be inferred safely, and older writers need an honest compatibility state. |
| `20260719120000_add_event_booking_idempotency` | Introduces booking creation request keys and hashes. | Provides the first database identity for duplicate-request detection. |
| `20260719130000_add_payment_idempotency` | Adds payment request hashes and immutable response snapshots with a nullable payment link. | Preserves replay after a payment is later edited or deleted. |
| `20260719140000_enforce_reference_integrity` | Changes payment-to-service and durable file references to `RESTRICT`. | Makes deletion safe against concurrent reference creation. |
| `20260719150000_make_event_booking_idempotency_durable` | Backfills immutable booking responses and keeps requests after booking deletion via `SET NULL`. | A replay must return the original result, not current or missing state. |
| `20260719160000_keep_payment_purpose_default_legacy` | Forward-repairs databases that applied an earlier version of the purpose migration. | Avoids rewriting already-applied migration history. |
| `20260719170000_gate_classified_payment_writes` | Adds the current-writer trigger for classified payment DML. | Prevents old binaries from changing classified ledger data during rollout. |
| `20260719180000_protect_service_payment_totals` | Adds the current-writer trigger for payment-derived service totals. | Prevents generic or old writers from corrupting ledger projections. |
| `20260719190000_add_service_invoice` | Adds the unique one-to-one invoice file reference with restricted deletion. | Gives each service one protected invoice. |
| `20260719200000_add_service_financial_batch_idempotency` | Adds durable request hashes and result snapshots for financial batches. | Makes the multi-operation form atomic and retry-safe. |
| `20260719210000_normalize_event_booking_phone_numbers` | Canonicalizes safely recognizable Indian numbers without touching unrecognized values or `updatedAt`. | Improves matching without guessing or creating false edit versions. |
| `20260719220000_add_file_retirement_outbox` | Adds retirement lifecycle fields, state consistency check, and pending-cleanup index. | Persists external storage cleanup work and prevents path reuse. |
| `20260719230000_enforce_normalized_user_emails` | Audits and enforces canonical, normalized, unique emails. | Protects the exact two-user identity set beyond application validation. |
| `20260719231000_repair_event_booking_snapshot_timezones` | Repairs misleading `Z` values created under provably non-UTC sessions and refuses unsafe guesses. | Corrects historical snapshot serialization through a forward migration. |
| `20260719240000_add_replay_safe_refresh_rotation` | Adds session generations and one-generation refresh recovery metadata. | Recovers safely from a lost refresh response without plaintext storage. |
| `20260719250000_index_customer_interaction_occurred_at` | Adds the occurred-time index used by interaction filters/order. | Keeps phone and time-window workflows efficient and stable. |
| `20260719260000_enforce_event_booking_time_order` | Adds `bookingEnd > bookingStart` at the database layer. | Protects the invariant from non-API or future writers. |
| `20260720120000_add_call_record_occurrence_time` | Adds required `CallRecord.occurredAt` and its index. This migration arrived in the pulled upstream call-sync commit. | Separates source occurrence time from import/creation time and supports stable occurrence-first listing. The upstream migration states that no pre-existing call rows needed backfill. |
| `20260720200000_restrict_call_record_customer_interaction_delete` | Changes the optional CallRecord-to-CustomerInteraction foreign key from `SET NULL` to `RESTRICT`. | Keeps deterministic claim ownership durable across interaction deletion and makes the database, not only the current API binary, enforce the retry invariant. |

The schema also includes:

- `EventBookingMode.PHONE_OUT` and `CustomerInteractionType.PHONE_OUT`;
- `Session.refreshGeneration` and the one-to-one `RefreshTokenReplay` model;
- durable booking, payment, and financial-batch request records with snapshots;
- service invoice and file-retirement relationships;
- payment-purpose and writer-protocol support;
- restricted durable references; and
- stable interaction occurrence indexing.

`DefaultBookingConfiguration.defaultStartTime` was also rewritten in the Prisma schema from `TIME '08:00:00'` to Prisma's canonical PostgreSQL representation, `'08:00:00'::time without time zone`. The two expressions have the same database behavior; this is a schema-representation/drift cleanup and does not require a data migration.

## 15. API documentation and Android contract

**What changed**

- `docs/api-reference.md` and `docs/openapi.yaml` now describe the resulting backend contract, including:
  - registration `403` behavior and fixed-user assumptions;
  - refresh request ID and session generation;
  - explicit time ranges;
  - booking/payment/batch idempotency and replay headers;
  - expected-state fields and `409` responses;
  - payment purposes and monetary bounds;
  - financial batches and invoice lifecycle;
  - active files and file retirement;
  - followup completion;
  - Firebase call sync; and
  - call link filters and tag/retag/untag.
- The resolved OpenAPI file is mirrored into the Android repository and the equality check passes.

**Why and implementation thought**

These fixes change client responsibilities. Keeping prose documentation, the machine-readable contract, integration tests, and Android's mirror aligned prevents the UI from depending on stale request shapes or unsafe mutation behavior.

## 16. Merge conflict: cause and resolution

### 16.1 What happened

The local remediation work was based on `14cb526`. A pull advanced the backend to upstream commit `1d59377`, which added the Firebase call-record sync endpoint.

The pull itself was a clean fast-forward. Git then automatically reapplied the local working changes from its autostash. The textual conflicts occurred during that **autostash reapplication**, not while merging two commit histories. Consequently:

- there was no unfinished merge or rebase to continue;
- the correct resolution was to reconcile each conflicted file and stage it;
- `HEAD`, `main`, and `origin/main` remained at `1d59377`; and
- the retained `stash@{0}` (`7ff653d`) is only a safety copy and must **not** be popped again because its changes are already represented in the current index/worktree.

The pull occurred at `2026-07-20 07:58:38 -0400`.

### 16.2 Files that conflicted

Seven files required manual semantic resolution:

1. `docs/api-reference.md`
2. `docs/openapi.yaml`
3. `src/call-record/call-record.router.ts`
4. `src/call-record/call-record.service.ts`
5. `src/call-record/call-record.validation.ts`
6. `tests/call-record.integration.test.ts`
7. `tests/customer-interaction.integration.test.ts`

`package.json` and `prisma/schema.prisma` were changed by both sides but auto-merged cleanly.

### 16.3 Resolution decisions by file

| File | Conflict | Resolution and reasoning |
| --- | --- | --- |
| `src/call-record/call-record.router.ts` | Upstream removed manual create and added `/sync`; local work added `/:id/customer-interaction`. | Kept source-owned Firebase sync plus independent atomic-claim POST and association PATCH operations. Did not restore manual `POST /call-records`, because imported metadata—not arbitrary client input—owns call creation. Final routes are list, get, sync, claim, and association mutation. |
| `src/call-record/call-record.service.ts` | Upstream introduced `occurredAt`, source IDs, storage injection, sync, and occurrence-time pagination while removing manual-create code; local work added interaction association/filtering and locking. | Preserved all sync/import behavior plus nullable `customerInteractionId`, linked/unlinked filters, explicit association, advisory/row locks, and `404`/`409` translations. The later atomic claim reuses the association lock namespace, derives deterministic UUID-v8 identity, and creates the interaction plus link in one transaction. Claim ownership is immutable and FK-protected so lost-response retries remain safe even after later mutation attempts. Restored `isForeignKeyError` because the retained legacy association path still needs it when a target interaction disappears. |
| `src/call-record/call-record.validation.ts` | Upstream replaced manual-create parsing with strict sync-date and occurrence-cursor parsing; local work added phone/link filters and the association payload. | Kept strict `fromDate`, `occurredAt` cursor, normalized phone filter, `customerInteractionId`, `unlinkedOnly`, mutual exclusion, and required nullable desired/expected association IDs. Added the claim operation's required nullable expected-association parser. Removed the obsolete manual-create parser. |
| `tests/call-record.integration.test.ts` | Upstream tests expected Firebase sync and source-owned IDs; local tests covered direct fixtures, filters, and association concurrency. | Combined the two suites. Direct fixtures now provide explicit source-like IDs and `occurredAt`. Added sync-then-tag, incoming/outgoing traversal, authoritative retry results, exact body keys, strict call-ID validation, barrier-controlled concurrent import reclassification, initial/repeated/concurrent atomic claims, and durable claim ownership across mutation/deletion/retry attempts. Converted the obsolete concurrent manual-create scenario into a concurrent legacy-association compare-and-set test. Restored valid GET/filter validation cases found missing during the post-resolution review. Final suite contains 31 call-record cases. |
| `tests/customer-interaction.integration.test.ts` | Upstream call schema/fixtures changed while local tests expanded voice-note, links, ignore behavior, reverse call links, and concurrency. | Updated fixtures to the source-owned call shape while preserving interaction behavior. Kept phone voice notes, explicit clear semantics, expected recording identity, reverse `callRecordIds`, file-reference preservation, and the clear-versus-call-tag no-deadlock test. |
| `docs/api-reference.md` | Upstream documented sync; local documentation described association/filtering plus the broader remediation. | Merged semantically: retained sync, occurrence time, stable pagination, link filters, tag endpoint, nullable association, `409` behavior, and unrelated local file/retirement/auth/financial sections. Removed obsolete manual creation. |
| `docs/openapi.yaml` | The same call-record schemas and paths overlapped a region that also contained local File/FileRetirement definitions. | Preserved both valid feature sets. `CallRecord` requires `occurredAt` and `customerInteractionId`; sync, atomic claim, and association schemas remain; manual `CallRecordRequest` is gone; File/FileRetirement schemas were retained. |

### 16.4 Why neither side was accepted wholesale

Choosing only upstream would have lost the audited tag-after-fetch workflow, link filters, compare-and-set association, phone voice-note safeguards, and unrelated API documentation. Choosing only the stashed side would have discarded the new source-owned Firebase sync contract and could have restored an obsolete manual call-create path.

The resolution therefore used the domain boundary as the guide:

- **Firebase owns call discovery and immutable source metadata.**
- **Vedika users own the later customer-interaction association.**
- **The database owns uniqueness, references, and concurrency decisions.**

### 16.5 Post-resolution Git checks

- `git ls-files -u` is empty.
- No conflict markers remain in the seven files.
- `git diff --check` passes for the current tracked unstaged content.
- The current index snapshot still reports two trailing-blank-line warnings in files whose corrected versions are present in the working tree. Git also excludes untracked files from both checks, so stage the complete final tree and rerun `git diff --cached --check` before commit.
- No merge or rebase continuation is pending.

## 17. Verification performed

The resulting code and merged contract were verified with:

| Check | Result |
| --- | --- |
| Backend TypeScript typecheck | Passed |
| Backend unit tests | 27/27 passed |
| Backend integration tests | 398/398 passed |
| Fresh database migration run | All 47 migrations applied |
| Call-record integration suite | 31/31 cases passed in the focused post-claim run |
| Git unmerged entries | 0 |
| Conflict-marker scan | 0 remaining |
| `git diff --check` | Passed for tracked unstaged content; untracked files are outside this command's scope |
| `git diff --cached --check` | Current index reports two trailing-blank-line warnings already corrected in the working tree; stage the final tree and rerun |
| Android full test command | Passed |
| Android OpenAPI mirror check | Passed; exact backend contract match |
| Independent post-resolution semantic reviews | Clean |

The Docker source/runtime layout is covered by `tests/docker-runtime.test.ts`. A successful full Docker image export should not be claimed from this audit because the earlier local image export was affected by Docker storage/I/O conditions rather than a source-test failure.

## 18. Operational and client implications

### Before deployment

1. Include every new source file, script, test, Docker file, and all 18 local migration directories in the commit. The pulled `20260720120000_add_call_record_occurrence_time` migration is already tracked in `1d59377`. At the time of this snapshot, modified tracked files were staged, while most new local implementation files and migrations were still untracked. After adding them, rerun `git diff --cached --check` so the check covers the complete candidate commit.
2. Back up the production database and run the migrations in order. Do not edit already-applied migrations; use forward repairs.
3. Audit existing user emails and legacy payment rows. The email migration fails on noncanonical or duplicate identities by design; legacy payment purposes require deliberate classification.
4. Configure Firebase/Google Cloud credentials with metadata-list access to `vedika-494214.firebasestorage.app` and the expected object prefix.
5. Provision exactly the two configured accounts intentionally. Do not wire provisioning or rotation into container startup.
6. Ensure a worker or client processes pending file retirements, deletes the external object, and calls the completion endpoint.
7. Deploy the Android client with the matching OpenAPI contract, especially the refresh generation/request-ID protocol and expected-state mutation fields.

### Expected runtime behavior

- `409` is now a normal concurrency signal. Android should reload current data and let the user retry or reconcile.
- Idempotency keys must remain stable only for one logical operation and its retries; reusing a key with different normalized input is a conflict.
- Refresh retry state must be persisted atomically on-device.
- Call sync may make partial progress before a provider failure; retrying is safe.
- Call-to-interaction ownership remains explicit by design; claim-owned calls use event-booking links for user-visible tag, retag, and untag actions.
- Retired file rows remain in the database and permanently reserve their storage paths.
- Both fixed users continue to see every record; none of these changes add per-user filtering.

### Repository-state warning

No commit was created as part of the conflict resolution. The retained `stash@{0}` has already been applied and must not be applied again. Before committing, review `git status`, add the new/untracked files, and keep the stash only until the integrated work is safely committed and backed up.

## 19. Changed-file map

This map makes the implementation scope explicit. A file can participate in more than one feature.

### Runtime, configuration, and documentation

- `.dockerignore`
- `Dockerfile`
- `docker/entrypoint.sh`
- `README.md`
- `package.json`
- `yarn.lock`
- `prisma/schema.prisma`
- `src/app.ts`
- `src/config/app.ts`
- `src/config/database.ts`
- `src/config/env.ts`
- `src/config/postgres-connection.ts`
- `src/config/test-database-safety.ts`
- `src/lib/prisma.ts`
- `src/lib/listing.ts`
- `scripts/assert-safe-test-database.ts`
- `docs/api-reference.md`
- `docs/backend-changes-rationale-and-merge-resolution.md`
- `docs/openapi.yaml`
- `docs/call-records-firebase-sync-spec.md`

### Authentication and fixed-user administration

- `src/auth/auth.router.ts`
- `src/auth/auth.service.ts`
- `src/auth/auth.validation.ts`
- `src/auth/tokens.ts`
- `src/auth/registration-policy.ts`
- `src/auth/fixed-user-provisioning.ts`
- `src/auth/fixed-user-credential-rotation.ts`
- `src/scripts/provision-fixed-users.ts`
- `src/scripts/rotate-fixed-user-credential.ts`

### Domain services

- `src/calendar-event/calendar-event.service.ts`
- `src/calendar-event/calendar-event.validation.ts`
- `src/call-record/call-record.router.ts`
- `src/call-record/call-record-storage.ts`
- `src/call-record/call-record-sync.ts`
- `src/call-record/call-record.service.ts`
- `src/call-record/call-record.validation.ts`
- `src/customer-interaction/customer-interaction.router.ts`
- `src/customer-interaction/customer-interaction.service.ts`
- `src/customer-interaction/customer-interaction.validation.ts`
- `src/event-booking/event-booking.router.ts`
- `src/event-booking/event-booking.service.ts`
- `src/event-booking/event-booking.validation.ts`
- `src/event-status/event-status.service.ts`
- `src/event-status/event-status.validation.ts`
- `src/event-type/event-type.service.ts`
- `src/event-type/event-type.validation.ts`
- `src/file/file.router.ts`
- `src/file/file.service.ts`
- `src/file/file.validation.ts`
- `src/file/file-retirement.router.ts`
- `src/file/file-retirement.validation.ts`
- `src/followup/followup.router.ts`
- `src/followup/followup.service.ts`
- `src/followup/followup.validation.ts`
- `src/payment/payment.router.ts`
- `src/payment/payment.service.ts`
- `src/payment/payment.validation.ts`
- `src/payment/payment-writer-version.ts`
- `src/service-provider/service-provider.router.ts`
- `src/service-provider/service-provider.service.ts`
- `src/service-provider/service-provider.validation.ts`
- `src/service/service.router.ts`
- `src/service/service.service.ts`
- `src/service/service.validation.ts`

### Shared helpers

- `src/lib/crud-service.ts`
- `src/lib/iso-instant.ts`
- `src/lib/money.ts`

### Migration directories introduced by the combined work

- `prisma/migrations/20260719000000_add_payment_purpose/`
- `prisma/migrations/20260719120000_add_event_booking_idempotency/`
- `prisma/migrations/20260719130000_add_payment_idempotency/`
- `prisma/migrations/20260719140000_enforce_reference_integrity/`
- `prisma/migrations/20260719150000_make_event_booking_idempotency_durable/`
- `prisma/migrations/20260719160000_keep_payment_purpose_default_legacy/`
- `prisma/migrations/20260719170000_gate_classified_payment_writes/`
- `prisma/migrations/20260719180000_protect_service_payment_totals/`
- `prisma/migrations/20260719190000_add_service_invoice/`
- `prisma/migrations/20260719200000_add_service_financial_batch_idempotency/`
- `prisma/migrations/20260719210000_normalize_event_booking_phone_numbers/`
- `prisma/migrations/20260719220000_add_file_retirement_outbox/`
- `prisma/migrations/20260719230000_enforce_normalized_user_emails/`
- `prisma/migrations/20260719231000_repair_event_booking_snapshot_timezones/`
- `prisma/migrations/20260719240000_add_replay_safe_refresh_rotation/`
- `prisma/migrations/20260719250000_index_customer_interaction_occurred_at/`
- `prisma/migrations/20260719260000_enforce_event_booking_time_order/`
- `prisma/migrations/20260720120000_add_call_record_occurrence_time/` (pulled upstream and already tracked)
- `prisma/migrations/20260720200000_restrict_call_record_customer_interaction_delete/`

### Test coverage added or expanded

- `tests/auth.integration.test.ts`
- `tests/auth.validation.test.ts`
- `tests/calendar-event.integration.test.ts`
- `tests/call-record.integration.test.ts`
- `tests/call-record-storage.test.ts`
- `tests/customer-interaction.integration.test.ts`
- `tests/database-safety.test.ts`
- `tests/docker-runtime.test.ts`
- `tests/event-booking.integration.test.ts`
- `tests/event-booking-phone-migration.integration.test.ts`
- `tests/event-booking-snapshot-migration.integration.test.ts`
- `tests/event-status.integration.test.ts`
- `tests/event-type.integration.test.ts`
- `tests/file.integration.test.ts`
- `tests/fixed-user-credential-rotation.integration.test.ts`
- `tests/fixed-user-credential-rotation.test.ts`
- `tests/fixed-user-provisioning.integration.test.ts`
- `tests/fixed-user-provisioning.test.ts`
- `tests/followup.integration.test.ts`
- `tests/integration-test-utils.ts`
- `tests/payment.integration.test.ts`
- `tests/payment-purpose-migration.integration.test.ts`
- `tests/phone-number.test.ts`
- `tests/postgres-connection.test.ts`
- `tests/registration-policy.test.ts`
- `tests/service-api.integration.test.ts`
- `tests/service-provider.integration.test.ts`
- `tests/service.integration.test.ts`
- `tests/user-email-migration.integration.test.ts`

## 20. Final implementation position

The backend now reflects the actual operating model: two equally privileged trusted users, complete shared data visibility, explicit handling of concurrent edits, retry-safe mobile operations, source-owned call imports followed by explicit tagging, and database-enforced financial and file integrity.

The implementation favors visible conflicts over silent overwrites, durable recovery over best-effort retries, and explicit uncertainty over guessed historical data. Those choices add client responsibilities—especially handling `409`, persisting idempotency/refresh state, and processing file retirements—but they keep the two-user workflow correct when requests overlap, responses are lost, or a deployment contains mixed writer versions.
