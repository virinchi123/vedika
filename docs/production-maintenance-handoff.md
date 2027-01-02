# Production Deployment and Maintenance Handoff

This is the starting point for anyone taking responsibility for Vedika
production. It explains what is deployed, why it has this shape, how releases
and migrations should be performed, how to roll back, and which operational
risks still need an owner.

The live deployment is the source of truth. Resource names and revision numbers
in this document are a snapshot verified on **2026-07-28**; run the verification
commands before every maintenance session.

This document never contains secret payloads. Do not add database URLs,
passwords, JWT secrets, access tokens, private keys, or copied environment
variable values to this repository, shell history, tickets, or logs.

## Read this first

The production model is currently:

- one manually deployed Express API on Cloud Run
- one self-managed PostgreSQL server on a Compute Engine `e2-micro`
- Direct VPC egress from Cloud Run to PostgreSQL's private address
- Secret Manager references for the database URL and JWT secret
- Eventarc delivery from the Firebase Storage bucket to an internal application
  route on the otherwise public Cloud Run service
- no checked-in infrastructure as code
- no checked-in CI/CD deployment workflow
- no persistent migration job

The detailed history of how this shape was reached is in
[deploy-cloud-run-e2-micro.md](./deploy-cloud-run-e2-micro.md). The Eventarc
application contract is in [call-record-eventarc.md](./call-record-eventarc.md).
This document is the operational handoff; those documents contain supporting
implementation and debugging context.

## Architecture

```mermaid
flowchart LR
    Mobile["Mobile/API clients"] -->|"HTTPS + application bearer token"| Run["Cloud Run: vedika<br/>us-central1"]
    Run -->|"Direct VPC egress<br/>TCP 5432"| DB["Compute Engine: vedika-db<br/>PostgreSQL, us-central1-a"]
    Run -->|"Secret references"| Secrets["Secret Manager<br/>DATABASE_URL + JWT_SECRET"]
    Run -->|"List call-record metadata"| Bucket["Firebase Storage bucket<br/>asia-south1"]
    Plivo["Plivo"] -->|"Call recordings"| Run
    Run -->|"Copy new recordings"| Bucket
    Scheduler["Cloud Scheduler"] -->|"OIDC request"| FetchRoute["POST /call-records/events/fetch-due"]
    FetchRoute --> Run
    Bucket -->|"object finalized"| Eventarc["Eventarc trigger<br/>asia-south1"]
    Eventarc -->|"OIDC push"| EventRoute["POST /call-records/events/storage-finalized"]
    EventRoute --> Run
    Source["Operator checkout"] -->|"gcloud run deploy --source"| Build["Cloud Build + Artifact Registry"]
    Build --> Run
```

The API is public at the Cloud Run IAM layer because it serves mobile clients.
Application routes enforce their own authentication. The Eventarc route uses a
separate Google OIDC check: both the exact audience and the Eventarc service
account email must match. The route for Cloud Scheduler checks its own audience and
account in the same way.

Plivo and Cloud Scheduler are part of this from the release that introduces the
[recording fetch](#recording-fetch).

## Current resource inventory

| Concern | Current resource |
| --- | --- |
| GCP project | `vedika-494214` |
| Primary application region | `us-central1` |
| Cloud Run service | `vedika` |
| Verified active revision | `vedika-00012-sdd`, 100% traffic |
| Canonical service URL | `https://vedika-xrqo2njjla-uc.a.run.app` |
| Runtime service account | `vedika-runtime@vedika-494214.iam.gserviceaccount.com` |
| Container repository | `us-central1-docker.pkg.dev/vedika-494214/cloud-run-source-deploy/vedika` |
| VPC | `vedika-net` |
| Cloud Run subnet | `vedika-run-us-central1`, `10.10.0.0/26` |
| Database VM | `vedika-db`, `us-central1-a`, `e2-micro`, Debian 12 |
| Database VM subnet | `vedika-db-us-central1` |
| Database private address | `10.10.1.2` |
| Database boot disk | `vedika-db`, 20 GiB `pd-standard` |
| Firebase Storage bucket | `vedika-494214.firebasestorage.app`, `asia-south1` |
| Eventarc trigger | `call-record-storage-finalized`, `asia-south1` |
| Eventarc identity | `eventarc-call-records@vedika-494214.iam.gserviceaccount.com` |
| Eventarc destination | Cloud Run `vedika` in `us-central1`, path `/call-records/events/storage-finalized` |
| Database secret | `vedika-runtime-database-url`, active deployment pinned to version `2` |
| JWT secret | `vedika-runtime-jwt-secret`, active deployment pinned to version `1` |

The bucket and Eventarc trigger are in `asia-south1` because Eventarc direct
Cloud Storage triggers must be created in the bucket's location. The
application remains in `us-central1`, where its VPC and database live.

Do not copy the current revision or secret versions blindly into a future
deployment. Inspect the live service and select the intended versions.

## Current Cloud Run shape

The active revision was verified with:

- 1 vCPU
- 256 MiB memory
- concurrency 4
- request timeout 300 seconds
- revision minimum instances 0
- revision maximum instances 1
- startup CPU boost enabled
- Direct VPC egress through `vedika-net` / `vedika-run-us-central1`
- private-ranges-only VPC routing
- `NODE_ENV=production`
- `DATABASE_URL` and `JWT_SECRET` supplied as pinned Secret Manager references
- Eventarc audience and service-account email supplied as ordinary environment
  variables

`TRUST_PROXY_HOPS` isn't set. Its production default of `1` assumes this setup:
clients call the `run.app` URL directly, and Google's front end adds the
caller's address as the last `X-Forwarded-For` entry. Change it if a load
balancer or another proxy is put in front of the service.

To confirm this on the live service, send 11 empty sign-in requests within a
minute, each with a made-up address. The first 10 print `400` and the last
prints `429`. If the last also prints `400`, the made-up address was believed.

```bash
for i in $(seq 1 11); do
  curl --silent --output /dev/null --write-out '%{http_code}\n' \
    --header "X-Forwarded-For: 198.51.100.$i" \
    --header 'Content-Type: application/json' --data '{}' \
    https://vedika-xrqo2njjla-uc.a.run.app/auth/login
done
```

There are two scaling layers in the live service:

- the service-level maximum currently reports `20`
- the active revision maximum is `1`

With one active revision, the revision limit is the effective cap. This mismatch
is easy to misread and could matter during traffic splits. Reconcile it
deliberately if the intended cost/concurrency policy is a strict service-wide
maximum of one instance. The limits on password guessing are counted in each
instance's memory, so they also rely on there being only one.

Minimum instances is zero, so cold starts are expected. Recent Eventarc request
latency was below two seconds, but that is an observation rather than a
guarantee.

## Repository deployment inputs

The production container comes from:

- [Dockerfile](../Dockerfile)
- [.gcloudignore](../.gcloudignore)
- [.dockerignore](../.dockerignore)
- [package.json](../package.json)
- [prisma.config.runtime.ts](../prisma.config.runtime.ts)
- [prisma/schema.prisma](../prisma/schema.prisma)
- [prisma/migrations](../prisma/migrations)

The Docker build installs the pinned Yarn dependencies, builds TypeScript, and
copies `dist`, `prisma`, and the runtime Prisma configuration into the runtime
image. Production starts with `node dist/server.js`.

Do not use `yarn start` as the production container entrypoint. It currently
sets localhost Eventarc values for local testing. The Dockerfile intentionally
bypasses that script.

`gcloud run deploy --source` uploads the operator's local filesystem according
to `.gcloudignore`; it does not mean "deploy the current remote Git commit."
Deploy only from a reviewed, clean checkout and record the exact commit SHA.

## Access prerequisites

The maintainer needs:

1. access to this repository
2. a Google identity with only the roles required for the maintenance task
3. `gcloud`, Node.js 22, Corepack, Yarn 4, and Git
4. permission to inspect Cloud Run, Compute Engine, Eventarc, Pub/Sub, Secret
   Manager metadata, Cloud Logging, and Artifact Registry
5. separate approval for secret access, IAM changes, production writes,
   migration execution, traffic promotion, rollback, or deletion
6. IAP SSH access for database-host maintenance

Authenticate and pin the project explicitly:

```bash
gcloud auth login
gcloud config set project vedika-494214
gcloud config set run/region us-central1
gcloud auth list
gcloud config list project run/region
```

Do not rely on an old global `gcloud` project or region. Every command in this
runbook still names the project and region to make the target visible.

## First-hour takeover checklist

Before changing anything:

1. Read this document, [deploy-cloud-run-e2-micro.md](./deploy-cloud-run-e2-micro.md),
   [call-record-eventarc.md](./call-record-eventarc.md), and
   [call-records-firebase-sync-spec.md](./call-records-firebase-sync-spec.md).
2. Confirm the active identity and project.
3. Run the read-only snapshot commands below.
4. Confirm `/health` and inspect recent error logs.
5. Confirm the active revision, traffic allocation, image digest, runtime
   service account, VPC settings, environment variable names, and secret
   references.
6. Confirm the database VM is running.
7. Confirm the Eventarc trigger and Pub/Sub subscription are active.
8. Locate the latest database backup and the last documented restore test.
9. Identify the previous known-good Cloud Run revision.
10. Record who can approve production traffic, migrations, secret rotation, IAM
    changes, database-host work, and destructive cleanup.

If steps 8 or 10 have no answer, stop and assign ownership before treating the
deployment as safely maintainable.

## Read-only production snapshot

```bash
gcloud run services describe vedika \
  --project=vedika-494214 \
  --region=us-central1

gcloud compute instances describe vedika-db \
  --project=vedika-494214 \
  --zone=us-central1-a

gcloud eventarc triggers describe call-record-storage-finalized \
  --project=vedika-494214 \
  --location=asia-south1

gcloud secrets versions list vedika-runtime-database-url \
  --project=vedika-494214

gcloud secrets versions list vedika-runtime-jwt-secret \
  --project=vedika-494214

gcloud run jobs list \
  --project=vedika-494214 \
  --region=us-central1
```

These commands show secret metadata, not secret payloads.

Check health and logs:

```bash
curl --fail --silent --show-error \
  https://vedika-xrqo2njjla-uc.a.run.app/health

gcloud run services logs read vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --limit=100

gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="vedika" AND severity>=ERROR' \
  --project=vedika-494214 \
  --freshness=24h \
  --limit=100 \
  --order=desc
```

## Normal release procedure

### 1. Prepare and validate the checkout

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

git status --short
git rev-parse HEAD
gcloud meta list-files-for-upload

yarn install --immutable
yarn typecheck
yarn test
yarn build
```

Do not deploy if:

- the checkout contains unexplained changes
- required Docker build inputs are missing from the upload list
- tests, type checking, or the build fail
- the release contains an unreviewed destructive migration
- no rollback revision or database recovery point has been recorded

### 2. Capture the current rollback target

```bash
PREVIOUS_REVISION="$(gcloud run services describe vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --format='value(status.traffic[0].revisionName)')"

printf '%s\n' "$PREVIOUS_REVISION"
```

If traffic is split, inspect the full traffic map instead of assuming element
zero is the rollback target.

### 3. Choose pinned secret versions

```bash
gcloud secrets versions list vedika-runtime-database-url \
  --project=vedika-494214

gcloud secrets versions list vedika-runtime-jwt-secret \
  --project=vedika-494214
```

Set local variables to the approved enabled versions:

```bash
DB_SECRET_VERSION="<approved-database-secret-version>"
JWT_SECRET_VERSION="<approved-jwt-secret-version>"
```

Never use `latest` in production. A pinned version makes rollback behavior
repeatable.

### 4. Deploy a candidate revision with no traffic

```bash
gcloud run deploy vedika \
  --project=vedika-494214 \
  --source="$REPO_ROOT" \
  --region=us-central1 \
  --clear-base-image \
  --allow-unauthenticated \
  --no-traffic \
  --tag=candidate \
  --min-instances=0 \
  --max-instances=1 \
  --concurrency=4 \
  --memory=256Mi \
  --cpu=1 \
  --timeout=300 \
  --service-account=vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --update-env-vars="NODE_ENV=production,CALL_RECORD_EVENTARC_AUDIENCE=https://vedika-xrqo2njjla-uc.a.run.app/call-records/events/storage-finalized,CALL_RECORD_EVENTARC_SERVICE_ACCOUNT_EMAIL=eventarc-call-records@vedika-494214.iam.gserviceaccount.com" \
  --update-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION}"
```

The Eventarc audience must remain the canonical service URL plus the exact
route, not the candidate tag URL.

Capture the candidate revision and immutable image:

```bash
NEW_REVISION="$(gcloud run services describe vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --format='value(status.latestCreatedRevisionName)')"

NEW_IMAGE="$(gcloud run revisions describe "$NEW_REVISION" \
  --project=vedika-494214 \
  --region=us-central1 \
  --format='value(spec.containers[0].image)')"

printf '%s\n%s\n' "$NEW_REVISION" "$NEW_IMAGE"
```

Confirm the new revision is ready and inspect its candidate URL:

```bash
gcloud run services describe vedika \
  --project=vedika-494214 \
  --region=us-central1
```

Call `/health` on the candidate-tag URL. It only proves the process is serving
HTTP, so when possible also perform an authenticated, read-only application
request that reaches PostgreSQL. If the release has migrations,
[run them](#database-migrations), and the [first Admin](#first-admin) job if
needed, before trying that request. Use an account that has a role.

## Database migrations

Prisma migrations must run from the same image that will receive traffic.
Migration compatibility must be reviewed before deployment:

- Prefer expand/contract changes.
- The old and new application revisions must both tolerate the schema during a
  traffic transition and rollback window.
- Do not remove or rename a column in the same release that stops old code from
  using it.
- Prisma does not automatically roll back a production migration.

If this release introduces event base types, first do the check under
[Event types](#event-types).

Never pass `DATABASE_URL` with `--set-env-vars`, in a command argument, or via a
copied local value. Earlier maintenance created Cloud Audit records containing
a plaintext migration URL. Those locked records are retained even though the
job was deleted. The active database secret differs from the exposed value, but
the old database password must also have been revoked at PostgreSQL.

Deploy a temporary, secret-backed migration job using the candidate image:

```bash
MIGRATION_JOB="vedika-prisma-migrate"

gcloud run jobs deploy "$MIGRATION_JOB" \
  --project=vedika-494214 \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account=vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION}" \
  --command=/app/node_modules/.bin/prisma \
  --args=migrate,deploy,--config=prisma.config.runtime.ts \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=5m
```

Execute it and wait for completion:

```bash
gcloud run jobs execute "$MIGRATION_JOB" \
  --project=vedika-494214 \
  --region=us-central1 \
  --wait

gcloud run jobs executions list \
  --job="$MIGRATION_JOB" \
  --project=vedika-494214 \
  --region=us-central1
```

Do not promote traffic unless the migration execution succeeded. Preserve the
execution name and result in the release record. The temporary job may be
deleted after the release is confirmed; because it uses a Secret Manager
reference, keeping it briefly does not expose the secret payload.

The job needs the same Direct VPC path as the API. If it reports
`no pg_hba.conf entry`, verify both:

- the job uses `vedika-run-us-central1`
- PostgreSQL permits the `10.10.0.0/26` Cloud Run subnet for the application
  database and role

## First Admin

Public registration is closed and only an Admin can add users, so a command
creates the first Admin. The release that introduces roles needs this order:

1. Run the migrations with the job above.
2. Run this command.
3. Have the Admin sign in through the candidate address and assign a role to
   everyone who needs access.
4. Promote the new revision.
5. Once the new revision has all traffic, run the same job again. Only then
   delete the job, its access and the secret.

The second run is needed because the old revision can still store a session for a
sign-in that checked the old password just before the first run changed it. The
second run ends any such session.

Existing accounts start without a role, and this command gives access to one
account only. Everyone else is denied until an Admin assigns them a role. Don't
promote a build that has no user and role management (Phases 1b to 1d): the
Admin couldn't give anyone else access.

The command takes this JSON. Replace every placeholder:

```json
{"name":"<full name>","phoneNumber":"<10-digit mobile number>","password":"<new password>","existingEmail":"<email address of their account>"}
```

- With `existingEmail`, that account becomes the Admin. It keeps its id and other
  roles, gets this name, number and password, and is signed out everywhere.
- Leave `existingEmail` out to create a new account.
- Once an Admin exists, the command refuses anyone else. For an existing Admin,
  found by `phoneNumber` or `existingEmail`, it resets the password and signs
  them out everywhere. Their name and number stay as they were, even if the JSON
  has different ones.

Put the JSON in a temporary secret. The command below waits for input: paste the
JSON, press Enter, then Ctrl-D. That keeps it out of the shell history. Never put
it in a command argument, an ordinary environment variable or a file.

```bash
ADMIN_SECRET="vedika-bootstrap-admin"
ADMIN_JOB="vedika-bootstrap-admin"

gcloud secrets create "$ADMIN_SECRET" \
  --project=vedika-494214 \
  --replication-policy=automatic \
  --data-file=-
```

Let the runtime service account read only this secret:

```bash
gcloud secrets add-iam-policy-binding "$ADMIN_SECRET" \
  --project=vedika-494214 \
  --member=serviceAccount:vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --role=roles/secretmanager.secretAccessor
```

Run a one-off job from the candidate image, with the migration job's network
settings:

```bash
gcloud run jobs deploy "$ADMIN_JOB" \
  --project=vedika-494214 \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account=vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION},BOOTSTRAP_ADMIN_JSON=${ADMIN_SECRET}:1" \
  --command=node \
  --args=dist/commands/bootstrap-admin.js \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=5m

gcloud run jobs execute "$ADMIN_JOB" \
  --project=vedika-494214 \
  --region=us-central1 \
  --wait
```

The job's log shows only the Admin's user id or, if it failed, the reason:

```bash
gcloud logging read \
  "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${ADMIN_JOB}\"" \
  --project=vedika-494214 \
  --freshness=1h \
  --limit=20
```

If it failed, the reason decides what to do:

- If the message says to try again, run the same job again with the
  `gcloud run jobs execute` command above.
- If the JSON was wrong, delete the job, its access and the secret with the
  commands below, then start over with a new secret.
- Otherwise, fix what the message names, such as a migration that hasn't run or
  a wrong database secret version, and run the job again with the same secret.
  If one of the job's own settings was wrong, deploy the job again first.

If it succeeded, keep them. Have the Admin assign the other roles through the
candidate address, then [promote the new revision](#promote-and-verify).
Once it has all traffic, run the job a second time with the same
`gcloud run jobs execute` command and check its log again. It prints the same
user id. This also signs the Admin out, so they should sign in after it.

Then delete the job, its access and the secret:

```bash
gcloud run jobs delete "$ADMIN_JOB" \
  --project=vedika-494214 \
  --region=us-central1

gcloud secrets remove-iam-policy-binding "$ADMIN_SECRET" \
  --project=vedika-494214 \
  --member=serviceAccount:vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --role=roles/secretmanager.secretAccessor

gcloud secrets delete "$ADMIN_SECRET" \
  --project=vedika-494214
```

## Event types

The release that introduces event base types makes the names of event types
unique without regard to capitals and outer spaces. Its migration stops if two
names clash, and Prisma then refuses every later migration too.

Before running the [migrations](#database-migrations), list the clashing names in
the application's database:

```sql
SELECT array_agg("name") AS names
FROM "EventType"
GROUP BY lower(btrim("name"))
HAVING count(*) > 1;
```

Rename event types until the query returns no rows.

If the migration still stops, the job's log names the clashing event types. The
failed migration changed nothing, but it has to be cleared:

1. Rename one of each pair.
2. Mark the migration as rolled back, with the migration job:

   ```bash
   PROJECT_ID="<project-id>"

   gcloud run jobs execute "$MIGRATION_JOB" \
     --project="$PROJECT_ID" \
     --region=us-central1 \
     --args=migrate,resolve,--rolled-back,20261230090000_add_event_base_types,--config=prisma.config.runtime.ts \
     --wait
   ```

3. Execute the job again without `--args` to run the migrations.

Older versions of the app can't create events once the new revision has traffic,
so release the app right after it, as under [Payment kinds](#payment-kinds).

## Payment kinds

The release that introduces payment kinds needs this order:

1. Run the [migrations](#database-migrations).
2. Have the new app ready for every phone. Once the new revision has traffic,
   older versions of the app can neither record payments nor create events.
3. Tell staff not to change the amount of older payments or remove them until the
   corrections are applied. They can record new payments as usual. With the new
   revision, changing or removing a payment also changes its paid total, which may
   already be right.
4. [Promote the new revision](#promote-and-verify).
5. Release the app to every phone right away.
6. [Review the existing payments](#review-existing-payments).
7. Once the corrections are applied, tell staff that they can change and remove
   older payments again.

## Edit Event

The release that introduces `PATCH /event-bookings/{id}` changes three things for
phones that still have an older version of the app:

- "Followed Up" on the Follow-ups page can't book an Ala-Carte event, even when its
  services are complete, because it sends no vendors. Book it in the new app, or on
  the older app's Edit Details page.
- After an Admin has changed the booking start or end, a Manager who opened the
  event before that can't save it: "Only an Admin can change the booking start and
  end." Open the page again and repeat the change.
- Every new event gets a follow-up for the next day. Older versions can't mark it as
  done, and changing the status leaves it in the list, also for a lost or cancelled
  event. Clear its date.

## Calls

The release that introduces `POST /customer-interactions/{id}/event` changes how
calls are listed, tagged and turned into events. It needs this order:

1. Check that the [Edit Event](#edit-event) release is live. The new app takes a
   single event off a call with a request of that release.
2. Make a backup of the database and enter it in the
   [release record](#release-record-template) as the recovery point, since
   [none is on record](#backups-and-recovery).
3. Run the [migrations](#database-migrations).
4. Run `yarn calls:review-links` as the job under
   [One event per call](#one-event-per-call). If it names calls, leave the index out
   for now, and run the job with `--confirm` once staff have untagged them.
5. [Promote the new revision](#promote-and-verify).
6. Run the [fetch command](./recording-fetch.md#the-command) once, which fills in the
   lengths of the calls that were fetched so far:

   ```bash
   node dist/commands/fetch-recordings.js --from <the day in PLIVO_FETCH_FROM> --confirm
   ```

   Never give it an earlier day: calls that came another way would be added twice.
   In production it is a job with the server's image, service account and network,
   its secrets and the three `PLIVO_` settings. Its log has only counts.
7. Release the app to every phone right away.

Until a phone has the new app:

- Its Manual Match says nothing when a tagging is refused.
- Its "Untag" in the list of calls takes **all** events off an old call that has
  several.
- Its Edit Interaction can be refused with `CALL_ALREADY_TAGGED`, when it adds an
  event to a call that has one.
- Its Create & Tag must not be used on a missed call: it makes the event, but the
  call can't be tagged to it.

The server before this release was tested on the migrated database. All its
integration tests passed, except those that link two events to one call, which the
index doesn't allow. Without the index, these passed too.

## One event per call

The release that introduces `PUT /customer-interactions/{id}/event-bookings/{eventBookingId}`
lets a call belong to one event only. Its migration also makes a unique index for
this, unless some calls have several events from before. Then it goes on without
the index, and the server alone refuses a second event. No link is removed.

Once the migrations have run, one command shows whether the index is there, and
which calls have several events. It prints ids, and each call's direction and its day
and time in India, never names or phone numbers. Set the values as in the
[release procedure](#normal-release-procedure):

```bash
PROJECT_ID="<project-id>"
RUNTIME_ACCOUNT="<runtime-service-account-email>"

gcloud run jobs deploy vedika-review-call-links \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account="$RUNTIME_ACCOUNT" \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION}" \
  --command=node \
  --args=dist/commands/review-call-links.js \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=5m

gcloud run jobs execute vedika-review-call-links \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait
```

If it says that the index is there, nothing is left to do. Otherwise wait until staff
have the app version that comes with this release. It shows each event of a call with
its own "Untag". In an older version, "Untag" in the list of calls takes **all** events
off the call, also the one that should stay.

Give staff the direction and time of the listed calls, because the app shows no ids.
They find each call under "Tagged", in the week of that day, and untag it from the
wrong events until one is left. Then make the index:

```bash
gcloud run jobs execute vedika-review-call-links \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --args=dist/commands/review-call-links.js,--confirm \
  --wait
```

While a call still has several events, this changes nothing and the job fails with
their number. It can be run again at any time. In a checkout, the command is
`yarn calls:review-links`.

## Promote and verify

If this release introduces roles, first finish steps 1 to 3 under
[First Admin](#first-admin). Otherwise everyone without a role is locked out.

If this release introduces payment kinds, first finish steps 1 to 3 under
[Payment kinds](#payment-kinds).

If this release introduces the [calls changes](#calls), first finish steps 1 to 4
there.

If this release introduces the `/stored-files` requests, first give the server its
[rights to stored files](#rights-to-stored-files).

If this release introduces the [recording fetch](#recording-fetch), first look at
the report of its command. Create the schedule only after the promotion.

Promote only the explicit candidate revision:

```bash
gcloud run services update-traffic vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --to-revisions="${NEW_REVISION}=100"
```

If this release created the [first Admin](#first-admin), run that job again now,
then delete the job, its access and the secret.

If this release introduces [payment kinds](#payment-kinds), release the app to
every phone now.

Then verify:

```bash
gcloud run services describe vedika \
  --project=vedika-494214 \
  --region=us-central1

curl --fail --silent --show-error \
  https://vedika-xrqo2njjla-uc.a.run.app/health

gcloud run services logs read vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --limit=100
```

Release verification should include:

- canonical `/health`
- an authenticated read-only database-backed endpoint, with an account that has a
  role
- no new 5xx spike
- no database connection or Prisma initialization errors
- Eventarc authentication still succeeds
- a finalized recording is processed or acknowledged as already imported
- the traffic map points only to the intended revision
- the active revision still has pinned secret references and the intended VPC
  settings
- the [11-request check](#current-cloud-run-shape) that sign-in limits count the
  caller's real address

Remove the candidate tag after the rollout:

```bash
gcloud run services update-traffic vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --remove-tags=candidate
```

If this release introduces payment kinds, now continue with step 6 under
[Payment kinds](#payment-kinds).

If this release introduces the [calls changes](#calls), now continue with step 6
there.

## Review existing payments

Payments recorded before they had a kind may not say whether they were a customer
payment or a commission, and some paid totals are wrong. One command reports
them, and applies what the owner decides. Do this once, after the revision that
introduces payment kinds has all traffic: the previous one still saves payments
without a kind. Before the first report, check that staff know the rule in step 3
under [Payment kinds](#payment-kinds).

Someone with production access runs `report`, goes through it with the owner,
fills in `decisions.json`, runs `apply`, compares the changes it shows, then runs
it again with `--confirm`.

The files hold customer names and amounts. Keep them private: not in this
repository, tickets or chats. Delete them afterwards. The job logs show ids and
amounts, never names.

### Report

Both jobs use one private bucket that exists only for this review. Pick a new name
for it. Set the other values as in the [release procedure](#normal-release-procedure);
`NEW_IMAGE` is the image of the revision that has all traffic.

```bash
PROJECT_ID="<project-id>"
REVIEW_BUCKET="<new-private-bucket-name>"
RUNTIME_ACCOUNT="<runtime-service-account-email>"

gcloud storage buckets create "gs://${REVIEW_BUCKET}" \
  --project="$PROJECT_ID" \
  --location=us-central1 \
  --uniform-bucket-level-access \
  --public-access-prevention \
  --soft-delete-duration=0

gcloud storage buckets add-iam-policy-binding "gs://${REVIEW_BUCKET}" \
  --member="serviceAccount:${RUNTIME_ACCOUNT}" \
  --role=roles/storage.objectUser
```

Without `--soft-delete-duration=0`, deleted files would stay recoverable for seven
days.

Run the report. The mount path in `--add-volume-mount` must be the folder in
`--args`:

```bash
gcloud run jobs deploy vedika-payment-report \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account="$RUNTIME_ACCOUNT" \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION}" \
  --add-volume="name=review,type=cloud-storage,bucket=${REVIEW_BUCKET}" \
  --add-volume-mount=volume=review,mount-path=/review \
  --command=node \
  --args=dist/commands/review-payments.js,report,/review \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=5m

gcloud run jobs execute vedika-payment-report \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait
```

It writes `payments.csv` and an empty `decisions.json`. Copy both to a private
folder outside the checkout:

```bash
REVIEW_FOLDER="$(mktemp -d)"
echo "$REVIEW_FOLDER"
gcloud storage cp "gs://${REVIEW_BUCKET}/*" "$REVIEW_FOLDER/"
```

Note the folder's path. If you continue in a new shell, set `REVIEW_FOLDER` to
that path. Don't run `mktemp` again: the first folder would be left behind, with
customer names and amounts in it.

Running the report again replaces `payments.csv` and keeps the `decisions.json`
that is in the bucket. Copy only the new `payments.csv` to the same folder, as
under [Clean up](#clean-up).

### Decide

`payments.csv` has one row per payment, and one row for a service without
payments. It lists only services with at least one of these:

- a payment of kind `UNSORTED`
- a paid total that differs from the sum of its payments of that kind
- payments with the same amount, date and mode, which may be one payment saved
  twice

Removed payments are left out. A total that differs isn't always wrong: it may
have been typed for money that was never recorded as a payment.

Fill in `decisions.json`. Leave a list empty if there is nothing to put in it:

```json
{
  "customer": ["<payment id>"],
  "commission": ["<payment id>"],
  "remove": ["<payment id>"],
  "totals": [
    {
      "serviceId": "<service id>",
      "customerPaid": { "was": "<total in the report>", "correct": "<right total>" },
      "commissionPaid": { "was": null, "correct": "<right total>" }
    }
  ]
}
```

- `customer` and `commission` sort `UNSORTED` payments.
- `remove` takes out payments of any kind that were recorded by mistake. The
  records stay in the database.
- None of these three lists changes a total. If a total has to change, also put
  it in `totals`.
- For every payment in `remove`, put the total it belongs to in `totals`, even if
  that total is right: then `was` and `correct` are the same. If someone removes
  the other copy of a doubled payment in the meantime, `apply` then refuses
  instead of removing the last one. Without that total, `apply` refuses the whole
  file, also in the first run that only shows the changes. For an `UNSORTED`
  payment, either total of its service is enough.
- `was` is the total in the report, or `null` where the report shows none.
  `correct` is what it should be. Write both in quotes without separators, such as
  `"1200.00"`. Leave out `customerPaid` or `commissionPaid` if that total is right
  and no payment in `remove` belongs to it.

Copy the file back:

```bash
gcloud storage cp "$REVIEW_FOLDER/decisions.json" "gs://${REVIEW_BUCKET}/decisions.json"
```

### Apply

The first run only shows the changes:

```bash
gcloud run jobs deploy vedika-payment-apply \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account="$RUNTIME_ACCOUNT" \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION}" \
  --add-volume="name=review,type=cloud-storage,bucket=${REVIEW_BUCKET},readonly=true" \
  --add-volume-mount=volume=review,mount-path=/review \
  --command=node \
  --args=dist/commands/review-payments.js,apply,/review/decisions.json \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=5m

gcloud run jobs execute vedika-payment-apply \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait
```

Read its log, and raise the limit if there are more changes than that. For the
report's log, use `vedika-payment-report`:

```bash
gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="vedika-payment-apply"' \
  --project="$PROJECT_ID" \
  --freshness=1h \
  --order=asc \
  --limit=1000 \
  --format='value(textPayload)'
```

A `DeprecationWarning` in the log is harmless.

Compare every line with what was decided. If they match, make the changes. No
command undoes them, so have a [recovery point](#backups-and-recovery) first:

```bash
gcloud run jobs execute vedika-payment-apply \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --args=dist/commands/review-payments.js,apply,/review/decisions.json,--confirm \
  --wait
```

All changes are made together or, if one is refused, none is. The log gives the
reason. If a total isn't what the report showed any more, run the report again,
check that service with the owner, correct `decisions.json` and start again with
the run that only shows the changes.

### Clean up

Run the report once more, and copy it to the same folder as before:

```bash
gcloud run jobs execute vedika-payment-report \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait

gcloud storage cp "gs://${REVIEW_BUCKET}/payments.csv" "$REVIEW_FOLDER/"
```

`payments.csv` should list only what was left as it is on purpose. Then delete the
jobs, the bucket with its files, and every local copy:

```bash
gcloud run jobs delete vedika-payment-report \
  --project="$PROJECT_ID" \
  --region=us-central1

gcloud run jobs delete vedika-payment-apply \
  --project="$PROJECT_ID" \
  --region=us-central1

gcloud storage rm --recursive "gs://${REVIEW_BUCKET}"

rm -r "$REVIEW_FOLDER"
```

## Application rollback

**Don't roll back past the release that introduced roles if you can fix forward.**
Revisions from before it reopen public registration and give every account full
access. They also accept only an email address at sign-in, so anyone without one
can't sign in, including an Admin created without `existingEmail`. The roles
migration itself is compatible with them.

If you must roll back that far, return to the new revision as soon as possible.
Then review every account created in the meantime and, if the
[first Admin](#first-admin) job still exists, run it again, for the same reason as
its second run.

**Don't roll back past the release that introduced payment kinds once phones have
the new app. Repair forward instead.** The previous version would save payments
without changing a total, and a retry could save one twice. If a rollback can't be
avoided, nobody records, changes or removes payments, and nobody takes a vendor
off an event, until the new version is back: the previous version deletes that
vendor's payments without a warning. Then
[run the payment report again](#review-existing-payments) before anyone does any
of this.

**Don't roll back past the release that introduced the `PHONE_OUT` event mode once
an event uses it. Repair forward instead.** The previous version can't read such an
event, or a list that contains it. If a rollback can't be avoided, nobody creates an
event from an outgoing call until the new version is back, and before traffic moves,
the mode of the `PHONE_OUT` events is set to `PHONE_IN` with a reviewed statement.
The added enum value can stay.

**Don't roll back past the release that introduced `Followup.completedAt` once a
follow-up has been marked as done. Repair forward instead.** The previous version
takes every done follow-up for an open one, and deleting it there removes it for
good. If a rollback can't be avoided, nobody changes or deletes a follow-up date
until the new version is back. Until then, done follow-ups show up again, and so do
documents that were uploaded but never saved, and removed documents whose file
couldn't be deleted.

**Don't roll back past the release that introduced the [calls changes](#calls) once
phones have the new app. Repair forward instead.** The previous version has none of
the new requests and ignores `state`, so all three lists show the same calls, and
tagging, suggestions, search and creating an event from a call fail. Nothing is made
twice or without its tag, because creating has a request of its own. If a rollback
can't be avoided, nobody works on calls until the new version is back. Before phones
have the new app, going back is safe, because the previous version ignores the new
columns. Only a second event for a call is then answered as a success without being
linked, where the [index](#one-event-per-call) is there.

Traffic rollback is immediate and does not rebuild:

```bash
gcloud run services update-traffic vedika \
  --project=vedika-494214 \
  --region=us-central1 \
  --to-revisions="${PREVIOUS_REVISION}=100"
```

After rollback, verify health, a database-backed read, and logs.

Traffic rollback does **not** undo migrations. If the new migration is not
backward compatible with the previous revision, stop and use the migration's
reviewed recovery plan. Never improvise destructive SQL during an incident.

## Secret rotation

Add new secret payloads through standard input or an approved secure workflow,
not command-line values:

```bash
gcloud secrets versions add vedika-runtime-jwt-secret \
  --project=vedika-494214 \
  --data-file=-
```

For database credential rotation:

1. create or rotate the PostgreSQL credential using an approved database
   procedure
2. create a new `vedika-runtime-database-url` version containing the matching
   URL
3. deploy a no-traffic candidate pinned to that version
4. validate database connectivity
5. promote the candidate
6. verify all active revisions use the new version
7. revoke the old credential in PostgreSQL
8. disable the old Secret Manager version

Disabling a Secret Manager version does not invalidate a database password.

JWT rotation invalidates existing access tokens signed by the old secret.
Refresh tokens keep working, but a refresh can't be repeated across the change.
Coordinate the user impact before promotion.

## Eventarc call-record ingestion

Normal call-record operation is event-driven:

1. a recording is finalized in the Firebase Storage bucket
2. the regional Eventarc trigger publishes through its generated Pub/Sub topic
3. the push subscription sends a Google OIDC token whose audience is the exact
   production endpoint
4. the application validates audience and Eventarc service-account email
5. the importer creates the File, CustomerInteraction, and CallRecord
   transactionally
6. duplicates are acknowledged as already imported
7. persistence failures return 5xx so Eventarc retries

The generated resources currently use:

- topic `eventarc-asia-south1-call-record-storage-finalized-220`
- subscription `eventarc-asia-south1-call-record-storage-finalized-sub-094`
- 24-hour message retention
- retry backoff from 10 to 600 seconds

The 24-hour retention and lack of a dead-letter queue are accepted constraints.
`POST /call-records/sync` is the reconciliation/backfill path after a longer
outage.

The Cloud Storage service agent has Pub/Sub Publisher only on the generated
Eventarc topic. Do not replace this with a permanent project-wide Publisher
grant. If trigger creation temporarily requires the project role, remove it
after provisioning and preserve the exact-topic binding.

Verify the flow:

```bash
gcloud eventarc triggers describe call-record-storage-finalized \
  --project=vedika-494214 \
  --location=asia-south1

gcloud pubsub subscriptions describe \
  eventarc-asia-south1-call-record-storage-finalized-sub-094 \
  --project=vedika-494214

gcloud pubsub topics get-iam-policy \
  eventarc-asia-south1-call-record-storage-finalized-220 \
  --project=vedika-494214

gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="vedika" AND (textPayload:"[call-records/eventarc]" OR textPayload:"[call-records] import failed")' \
  --project=vedika-494214 \
  --freshness=24h \
  --limit=100 \
  --order=desc
```

`[call-records] import failed` can also come from the
[recording fetch](#recording-fetch). Then `[recording-fetch] recording failed` with
the same `objectId` usually follows it.

The repository's local fixture script is ignored by Git and is not part of a
clean checkout. Do not make production maintenance depend on that untracked
helper until it is deliberately versioned and reviewed.

## Recording fetch

The server copies new call recordings from Plivo into the bucket, on a schedule and
when someone presses Fetch Calls. [recording-fetch.md](./recording-fetch.md)
describes the runs, the settings, the command and the log.

What it needs in production:

- the three `PLIVO_` settings. The password is a pinned Secret Manager reference,
  like the other secrets
- a service account of its own for Cloud Scheduler, and the two
  `RECORDING_FETCH_` settings that name it and the exact route
- one Cloud Scheduler job that sends `POST` without a body, with an OIDC token for
  that audience, a limit of 300 seconds and one repeat

Nothing else may copy the same recordings into the bucket: a call would be in
Vedika twice.

To stop it, pause the schedule. To turn it off completely, also remove all three
`PLIVO_` settings together, because the server doesn't start with only some of
them. Calls that were fetched stay and can be played.

Before rolling back to a revision from before the recording fetch, pause the
schedule: that revision doesn't know its request.

## Database host maintenance

The database is self-managed PostgreSQL, not Cloud SQL. The maintainer owns:

- operating-system security updates and reboots
- PostgreSQL updates
- database backups and restore testing
- disk-capacity monitoring
- PostgreSQL logs and performance
- `pg_hba.conf`
- role and password rotation
- vacuum/analyze health
- recovery from VM, disk, or data loss

SSH ingress is limited to Google's IAP range and the `vedika-db` network tag.
PostgreSQL ingress is limited to the Cloud Run subnet on TCP 5432. The VM
currently also has external NAT, but there is no broad public ingress firewall
rule in `vedika-net`.

Use IAP rather than opening SSH or PostgreSQL to the internet:

```bash
gcloud compute ssh vedika-db \
  --project=vedika-494214 \
  --zone=us-central1-a \
  --tunnel-through-iap
```

Host-level commands may require `sudo`; follow the organization's access and
change-control policy.

## Backups and recovery

As of the verified snapshot:

- no Compute Engine snapshots of `vedika-db` were found
- no snapshot resource policy was attached
- VM deletion protection was disabled
- the boot disk is configured to auto-delete with the VM

This is the most important unowned operational risk. Before routine maintenance
is considered safe:

1. choose a PostgreSQL-aware backup method
2. store backups outside the VM's boot disk
3. define retention and encryption
4. automate backup-failure alerting
5. document recovery time and recovery point objectives
6. perform and record a restore test
7. decide whether to enable VM deletion protection and/or detach disk lifecycle
   from VM deletion

Disk snapshots alone are not a substitute for a tested PostgreSQL backup, but
they can be one layer of recovery.

Do not claim a backup exists merely because Storage soft delete is enabled; that
policy applies to objects in the Firebase Storage bucket, not PostgreSQL.

## Storage maintenance

The Firebase Storage bucket was verified with:

- regional location `asia-south1`
- seven-day soft delete
- uniform bucket-level access disabled
- legacy ACLs still present
- runtime service account restricted to a custom metadata-listing role

The call-record importer reads metadata and never downloads audio. Copying audio
from Plivo into the bucket is a part of its own, the
[recording fetch](#recording-fetch). Review
bucket ACLs, uniform access, object lifecycle, retention, and soft-delete costs
before changing them because Firebase client behavior may depend on the current
configuration.

### Rights to stored files

The server lists, describes, labels and deletes stored files, and signs links that
read or upload one file. For this its service account needs:

- `roles/storage.objectUser` on the file bucket only
- `roles/iam.serviceAccountTokenCreator` on itself only, to sign links without a
  key file
- the IAM Service Account Credentials API, which does the signing

```bash
PROJECT_ID="<project-id>"
FILE_BUCKET="<file-bucket-name>"
RUNTIME_ACCOUNT="<runtime-service-account-email>"

gcloud services enable iamcredentials.googleapis.com \
  --project="$PROJECT_ID"

gcloud storage buckets add-iam-policy-binding "gs://${FILE_BUCKET}" \
  --member="serviceAccount:${RUNTIME_ACCOUNT}" \
  --role=roles/storage.objectUser

gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_ACCOUNT" \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_ACCOUNT}" \
  --role=roles/iam.serviceAccountTokenCreator
```

### Remove download tokens

One command goes through every file in the bucket and removes the label
`firebaseStorageDownloadTokens`. It changes nothing else, and needs neither the
database nor any secret. Without `--confirm` it only counts:

```bash
gcloud run jobs deploy vedika-remove-download-tokens \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account="$RUNTIME_ACCOUNT" \
  --command=node \
  --args=dist/commands/remove-download-tokens.js \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=1h

gcloud run jobs execute vedika-remove-download-tokens \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait
```

`NEW_IMAGE` is the image of the revision that has all traffic. The log has one
line with four numbers, never a file name:

```bash
gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="vedika-remove-download-tokens"' \
  --project="$PROJECT_ID" \
  --freshness=1h \
  --order=asc \
  --format='value(textPayload)'
```

To remove them:

```bash
gcloud run jobs execute vedika-remove-download-tokens \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --args=dist/commands/remove-download-tokens.js,--confirm \
  --wait
```

The job fails if `Failed` isn't 0, or if the files can't be listed. It can be run
again at any time, also after it was stopped, and goes on with the files that are
left. Run it once more without `--confirm` to see `With token: 0`, then delete the
job:

```bash
gcloud run jobs delete vedika-remove-download-tokens \
  --project="$PROJECT_ID" \
  --region=us-central1
```

## IAM and identity boundaries

Current intended boundaries:

- Cloud Run is invokable by `allUsers`; application authentication protects
  normal API routes.
- `vedika-runtime` runs the container and can access only the two runtime
  secrets, the bucket metadata-listing role needed by reconciliation, and, from
  the release that introduces `/stored-files`, its
  [rights to stored files](#rights-to-stored-files). From the release that
  introduces the [recording fetch](#recording-fetch), it can also read the secret
  with Plivo's password.
- the account of Cloud Scheduler can only call the service, and is the identity
  expected by the scheduled fetch.
- `eventarc-call-records` has Eventarc Event Receiver and is the identity
  expected by the ingestion route.
- the Cloud Storage service agent publishes only to the generated Eventarc
  topic.
- neither application service account has a user-managed key.
- an operator identity currently has Token Creator on the Eventarc service
  account for exact local OIDC replay.

Token Creator is a standing ability to mint tokens accepted by the production
Eventarc route. Remove that binding when exact local replay is no longer
needed. Do not create service-account keys for local testing.

Review IAM by resource; project-only IAM output does not include secret,
bucket, topic, or service-account policies.

## Observability

Useful application log markers:

- `[call-records/sync] started`
- `[call-records/sync] prefix completed`
- `[call-records/sync] completed`
- `[call-records/sync] failed`
- `[call-records/eventarc] finalized object processed`
- `[call-records] recording skipped`
- `[call-records] import failed`
- `[recording-fetch] finished`
- `[recording-fetch] time was up while reading`
- `[recording-fetch] recordings skipped`
- `[recording-fetch] recording failed`
- `[recording-fetch] provider request failed`
- `[http] unhandled request error`

Call-record logs contain timing breakdowns and hashed object identifiers rather
than paths or phone numbers. Request errors include a request ID, trace ID when
present, safe error class/code, and a stack fingerprint.

At minimum, alert on:

- Cloud Run 5xx rate and latency
- instance startup failures
- database connection failures
- Eventarc push failures or growing undelivered-message age
- failed or missing runs of the recording fetch
- database VM stopped/unhealthy
- disk utilization
- PostgreSQL backup failures
- absence of expected backups
- secret access anomalies

No alerting configuration is defined in this repository. Verify the live
Monitoring project separately and assign ownership.

## Incident playbooks

### API is unavailable or returning 5xx

1. Check Cloud Run service readiness and traffic allocation.
2. Inspect revision logs and the `[http] unhandled request error` fingerprint.
3. Check whether failures began with a deployment or secret change.
4. Confirm the database VM is running.
5. Confirm the active revision still has Direct VPC egress and pinned secrets.
6. If a new revision caused the incident, read the warning under
   [Application rollback](#application-rollback), then route traffic to the
   recorded previous revision if rolling back is still the right choice.
7. If a migration caused incompatibility, use its reviewed database recovery
   procedure.

### Database connection failures

1. Confirm `vedika-db` is running.
2. Confirm Cloud Run/job network and subnet.
3. Confirm the TCP 5432 firewall rule still accepts `10.10.0.0/26`.
4. Check PostgreSQL service status and `pg_hba.conf` through IAP.
5. Confirm the secret version is enabled and the active revision references it.
6. Do not print or paste the URL while diagnosing.

### Eventarc imports stop

1. Confirm the trigger and subscription are active.
2. Confirm the push audience, service-account email, endpoint, and application
   environment variables are identical.
3. Search Cloud Run logs for Eventarc authentication, validation, and
   persistence failures. The last are `[call-records] import failed`.
4. Check Pub/Sub delivery metrics and retry age.
5. Confirm the Storage service agent still publishes to the generated topic.
6. After recovery, run the authenticated reconciliation endpoint for the
   affected date range.

### New calls stop arriving from Plivo

1. Look for `[recording-fetch] finished` in the logs. If it is there after each
   scheduled time, its counts and the lines before it say what happened to the
   recordings.
2. If it is missing, check that the schedule isn't paused, and the status of its
   last run. `401` means that the audience or the account differs from the
   server's settings, and `503` that settings are missing.
3. `provider request failed` with `401` or `403` means that Plivo refused the
   request: check the account id and the version of the password. With another
   status, or `null`, check whether Plivo has an outage.
4. Runs look back 7 days, so a shorter outage is made up by the next run. After a
   longer one, use the [command](./recording-fetch.md#the-command) for the missing
   days.

### Deployment builds but candidate does not start

1. Keep traffic on the old revision.
2. Inspect candidate revision logs.
3. Confirm `Dockerfile`, `.gcloudignore`, `dist`, Prisma schema, and runtime
   Prisma configuration were included correctly.
4. Confirm the candidate has secret references and VPC configuration.
5. Abandon the failed candidate; do not promote it.

### Database disk is near capacity

1. Stop nonessential writes if data integrity is at risk.
2. Create and verify a recovery point.
3. Inspect PostgreSQL tables, indexes, WAL, logs, and temporary files.
4. Resize the persistent disk if required.
5. Expand the filesystem and verify PostgreSQL health.
6. Record the cause and add an alert threshold.

## Known deployment history and traps

The following failures already occurred:

- A source/buildpack deployment produced an image without `dist/server.js`.
- The service retained an old base-image setting; `--clear-base-image` was
  required when moving to the checked-in Dockerfile.
- An earlier `.gcloudignore` inherited `.gitignore` and excluded `.yarn`,
  breaking the Docker build context. The Dockerfile no longer copies `.yarn`.
- A migration job was configured once with a plaintext database URL. Cloud
  Audit logs retain that value even after deleting the job. Always use
  `--set-secrets`.
- The first local fixture helper read the wrong `gcloud storage objects
  describe` field (`timeCreated` instead of `creation_time`).
- The helper initially discovered impersonation failure only after uploading a
  production fixture. Preflight all non-mutating checks before production
  writes.

Do not "simplify" the deployment by removing the Dockerfile, Direct VPC
settings, pinned secrets, exact Eventarc audience, or runtime service accounts
without replacing the behavior intentionally.

## Routine maintenance cadence

### Every deployment

- validate checkout, tests, build, and upload manifest
- record commit, previous revision, candidate revision, image digest, migration
  execution, and secret versions
- deploy without traffic first
- run secret-backed migrations
- verify before and after promotion
- retain a rollback target

### Weekly

- review Cloud Run and Eventarc errors
- review database disk capacity and PostgreSQL logs
- verify the latest backup completed
- investigate unexpected secret access

### Monthly

- patch Debian and PostgreSQL through an approved maintenance window
- test backup restoration
- review IAM at project and resource level
- review enabled secret versions
- remove unneeded Token Creator access
- review Artifact Registry growth and retention
- review Firebase Storage soft-delete and lifecycle costs
- look for [stored files that nobody uses](./unused-files.md)
- verify Eventarc reconciliation readiness

### Quarterly

- perform a rollback exercise
- perform a database restore exercise
- review recovery objectives
- review Cloud Run sizing, min/max scaling, and costs
- review whether self-managed PostgreSQL on `e2-micro` is still appropriate
- review container vulnerability scanning and dependency posture

## Current operational risks

1. **Database recovery:** no automated snapshot policy or verified backup was
   found; deletion protection is off and the boot disk auto-deletes.
2. **Manual releases:** no CI/CD or infrastructure-as-code definition is
   checked in, so configuration drift and operator error are possible.
3. **Scaling ambiguity:** service maximum 20 versus active revision maximum 1.
4. **Cold starts:** minimum instances is zero.
5. **Migration history:** old plaintext credentials remain in locked audit logs;
   verify the corresponding PostgreSQL password was revoked.
6. **Artifact hygiene:** the source-deploy repository was about 1.17 GB and
   container vulnerability scanning was disabled at verification time.
7. **Bucket controls:** uniform bucket-level access is disabled and legacy ACLs
   remain.
8. **Local replay access:** a human operator retains Token Creator on the
   production Eventarc identity.
9. **Local fixture tooling:** the upload/replay helper is ignored by Git and not
   part of the maintainable repository.

These are documented risks, not authorization to change production. Each needs
an owner, approved remediation, and a rollback/recovery plan.

## Release record template

For each production change, record:

```text
Date/time:
Operator:
Approved by:
Git commit:
Change summary:
Previous revision:
Candidate/new revision:
Image digest:
Database migration(s):
Migration execution:
Database recovery point:
Database secret version:
JWT secret version:
Plivo secret version:
Pre-promotion checks:
Traffic promotion time:
Post-promotion checks:
Rollback result, if used:
Follow-up actions:
```

Do not include secret payloads or customer data.

## Documentation map

- [README.md](../README.md): local development and repository entrypoint
- [deploy-cloud-run-e2-micro.md](./deploy-cloud-run-e2-micro.md): deployment
  history and original Cloud Run/VM debugging context
- [call-record-eventarc.md](./call-record-eventarc.md): Eventarc ingestion
  application contract and trigger context
- [call-records-firebase-sync-spec.md](./call-records-firebase-sync-spec.md):
  reconciliation importer contract
- [recording-fetch.md](./recording-fetch.md): how call recordings come from Plivo
- [unused-files.md](./unused-files.md): the command that finds stored files that
  nobody uses
- [api-reference.md](./api-reference.md): human-readable API reference
- [openapi.yaml](./openapi.yaml): machine-readable public API contract

When live state changes, update this handoff in the same change as the
deployment whenever practical. Preserve history in Git; do not leave stale
resource names presented as current facts.

## Suggested skills for future Codex maintenance sessions

- Use `review` before a production release to compare the change against
  repository standards and the originating requirement.
- Use `diagnose` for deployment, Eventarc, database, or performance incidents.
- Use `handoff` at the end of a maintenance session to preserve decisions,
  evidence, remaining risks, and exact next steps without copying secrets.

