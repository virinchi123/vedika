# Cloud Run + e2-micro Deployment Context

This document captures the deployment shape that was worked through in the July 2026 deployment/debugging thread.

> This is historical and implementation context. Use
> [production-maintenance-handoff.md](./production-maintenance-handoff.md) for
> the current release, migration, verification, rollback, security, and
> maintenance procedure. If the documents conflict, follow the maintenance
> handoff and verify live state.

It is meant to answer:

- how this backend is intended to be deployed
- what infra assumptions the repo currently makes
- what went wrong during the first Cloud Run attempts
- what to check next when deployment or runtime behavior changes

This is not an authoritative source of live GCP state. For the current live URL, revision, and logs, use the `gcloud` commands in the verification section.

## Current Deployment Shape

The intended production shape is:

- API on Cloud Run
- PostgreSQL on a private Compute Engine `e2-micro` VM
- Cloud Run connected to the VPC with Direct VPC egress
- Prisma migrations run against the VM-hosted Postgres before or during deploy workflows

The thread used these concrete values:

- GCP project: `vedika-494214`
- Cloud Run service: `vedika`
- Cloud Run region: `us-central1`
- VPC network: `vedika-net`
- Cloud Run subnet: `vedika-run-us-central1`
- Postgres VM private IP: `10.10.1.2`

These values may have changed after this document was written. Check live state before assuming they are still current.

## Application Runtime Assumptions

The app now resolves configuration directly from environment variables at runtime via [`src/config/env.ts`](../src/config/env.ts).

Production requires:

- `DATABASE_URL`
- `JWT_SECRET`

Cloud Run also injects `PORT`, which the app reads and binds in [`src/server.ts`](../src/server.ts).

Use Secret Manager references for `DATABASE_URL` and `JWT_SECRET`; do not put
their literal values in a Cloud Run revision. The active service uses the
dedicated `vedika-runtime@vedika-494214.iam.gserviceaccount.com` account, which
has access only to those two secrets and bucket object metadata.

Non-production still has local development defaults in `env.ts`, including the default local database values.

## Build And Containerization

Cloud Run is expected to build this repo using the checked-in [`Dockerfile`](../Dockerfile), not inferred buildpacks.

Important related files:

- [`Dockerfile`](../Dockerfile)
- [`.dockerignore`](../.dockerignore)
- [`.gcloudignore`](../.gcloudignore)
- [`package.json`](../package.json)
- [`prisma.config.runtime.ts`](../prisma.config.runtime.ts)

The Docker image:

- installs dependencies with Yarn 4
- runs `yarn build`
- copies `dist/`, `prisma/`, and `prisma.config.runtime.ts` into the runtime image
- starts with `node dist/server.js`

## What Went Wrong Earlier

### 1. Source-build / buildpack mismatch

The first Cloud Run deployment used `gcloud run deploy --source ...` without an explicit Dockerfile-backed flow.

That produced a container that tried to start with:

```text
node dist/server.js
```

but the image did not contain `dist/server.js`.

The concrete runtime error was:

```text
Error: Cannot find module '/workspace/dist/server.js'
```

This was a build-image problem, not a port-binding or database problem.

### 2. Existing service still had a base-image setting

After switching to a Dockerfile-based deployment, Cloud Run required:

```bash
--clear-base-image
```

because the existing service had older source-build metadata attached to it.

### 3. `.gcloudignore` removed Docker build inputs

At one point `.gcloudignore` delegated to `.gitignore`, and `.gitignore` excluded `.yarn/*`.

That conflicted with the Dockerfile, which at the time did:

```dockerfile
COPY .yarn ./.yarn
```

The fix was to make [`.gcloudignore`](../.gcloudignore) explicit, so local junk and secrets are excluded without stripping required Docker build inputs. The Dockerfile no longer copies `.yarn`: Git doesn't track anything in it, so a fresh clone doesn't have the folder, and Corepack provides the pinned Yarn version.

## Database Setup Assumptions

The deployment thread used a self-managed Postgres instance on the `e2-micro` VM.

The working DB values in the thread were:

- database host: `10.10.1.2`
- database name: `vedika`
- database user: `vedika`

The app is expected to connect through `DATABASE_URL`, for example:

```text
postgresql://vedika:...@10.10.1.2:5432/vedika?schema=public
```

Prisma migrations should be applied using a valid `DATABASE_URL` before relying on the service.

### Postgres host authentication for Cloud Run

The Postgres VM must also permit the Cloud Run subnet in `pg_hba.conf`. The
active Direct VPC egress subnet is `10.10.0.0/26`; the application role needs a
matching rule such as:

```text
host    vedika    vedika    10.10.0.0/26    scram-sha-256
```

Reload PostgreSQL after changing the file. Without this rule, Prisma migration
jobs fail with `no pg_hba.conf entry` even if `DATABASE_URL` and database grants
are correct. Keep the rule limited to the application database, application
role, and Cloud Run subnet.

Use a short-lived Cloud Run job for `prisma migrate deploy`, configured with the
same VPC network and subnet as the service. Supply `DATABASE_URL` only through a
pinned Secret Manager reference. Never place the URL in `--set-env-vars`, a
command argument, or a copied local value: Cloud Audit logs can retain the job
configuration after the job is deleted.

## Historical Direct Deploy Command Shape

The thread converged on the following direct deployment shape. It is retained
to explain the live revision's settings; new releases should use the
no-traffic candidate and explicit promotion workflow in
[production-maintenance-handoff.md](./production-maintenance-handoff.md).

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"

gcloud run deploy vedika \
  --project vedika-494214 \
  --source "$REPO_ROOT" \
  --region us-central1 \
  --clear-base-image \
  --allow-unauthenticated \
  --min-instances 0 \
  --max-instances 1 \
  --concurrency 4 \
  --memory 256Mi \
  --cpu 1 \
  --service-account vedika-runtime@vedika-494214.iam.gserviceaccount.com \
  --network vedika-net \
  --subnet vedika-run-us-central1 \
  --vpc-egress private-ranges-only \
  --update-env-vars "NODE_ENV=production,CALL_RECORD_EVENTARC_AUDIENCE=https://vedika-xrqo2njjla-uc.a.run.app/call-records/events/storage-finalized,CALL_RECORD_EVENTARC_SERVICE_ACCOUNT_EMAIL=eventarc-call-records@vedika-494214.iam.gserviceaccount.com" \
  --update-secrets "DATABASE_URL=vedika-runtime-database-url:2,JWT_SECRET=vedika-runtime-jwt-secret:1"
```

Treat the secret names and host details above as examples. Verify live infra
before reuse. The version numbers in the example are the versions pinned by the
active July 2026 revision; replace them with the exact versions intended for a
future rollout. Never substitute `latest`: pin a specific secret version, then
promote traffic only after that revision is ready.

Use `--update-env-vars` for normal deployments so unrelated configuration is
preserved. The command still names every Eventarc variable explicitly, making
the required audience and trigger identity visible and repeatable.

## Verification Commands

Use these commands to inspect current live state.

Get the public service URL:

```bash
gcloud run services describe vedika \
  --project vedika-494214 \
  --region us-central1 \
  --format='value(status.url)'
```

Get the latest ready revision:

```bash
gcloud run services describe vedika \
  --project vedika-494214 \
  --region us-central1 \
  --format='value(status.latestReadyRevisionName)'
```

Read recent service logs:

```bash
gcloud run services logs read vedika \
  --project vedika-494214 \
  --region us-central1 \
  --limit 100
```

Check health:

```bash
curl "$(gcloud run services describe vedika \
  --project vedika-494214 \
  --region us-central1 \
  --format='value(status.url)')/health"
```

See what `gcloud run deploy --source` will upload:

```bash
gcloud meta list-files-for-upload
```

## Security Notes

A few deployment-related concerns remain worth watching:

- Do not rely on local fallback secrets for production. Use Secret Manager
  references for `JWT_SECRET` and `DATABASE_URL`, and rotate both after any
  accidental plaintext exposure.
- Keep `.env` files out of source upload and Docker build contexts.
- The runtime image currently carries the copied `node_modules` tree from the build stage; if image hardening becomes important, revisit dependency pruning in the Dockerfile.
- This repo uses a self-managed Postgres VM, so backups, patching, monitoring, and DB hardening are operational responsibilities outside Cloud Run.

## Scope Of This Document

This document records the deployment context derived from the July 2026 deployment thread and the current repo files. It does not prove the live service is healthy today.

Use the verification commands above for live confirmation.
