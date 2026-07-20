# Vedika Express API

`Express + TypeScript + Prisma + PostgreSQL` backend with mobile-oriented token auth.

## Prerequisites

- Node.js 22 LTS or newer
- Corepack enabled (`corepack enable`)
- PostgreSQL running on `localhost:4444`
- the repo is ESM (`"type": "module"`) and Prisma client code is generated into `src/generated/prisma`

## Setup

1. Enable Corepack so the repo can use the pinned Yarn version:

   ```bash
   corepack enable
   ```

2. Install dependencies:

   ```bash
   yarn install
   ```

3. Apply the committed Prisma migrations to your local database:

   ```bash
   yarn prisma:migrate:deploy
   ```

4. Generate the Prisma 7 client into `src/generated/prisma`:

   ```bash
   yarn prisma:generate
   ```

## Development

Start the API in watch mode:

```bash
yarn dev
```

Build and run the compiled output:

```bash
yarn build
yarn start
```

Health check:

```bash
curl http://localhost:3000/health
```

Run the integration test suite:

```bash
createdb -p 4444 -U vedika vedika_test
psql -p 4444 -U vedika -d vedika_test -c 'CREATE SCHEMA "vedika_integration_test"'
export TEST_DATABASE_NAME=vedika_test
export TEST_DATABASE_SCHEMA=vedika_integration_test
export TEST_DATABASE_DESTRUCTIVE_TARGET=vedika_test/vedika_integration_test
yarn test
```

`yarn test` runs a read-only database preflight before applying any test migration. The preflight
requires the exact `database/schema` confirmation above and verifies that PostgreSQL reports the
same `current_database()` and `current_schema()`. It will not create the database or schema for you.
`yarn test:integration` uses the same explicit generate, preflight, migration, and test ordering;
it does not depend on package-manager lifecycle hooks.

Run type checking:

```bash
yarn typecheck
```

## Auth API

The API uses short-lived bearer access tokens and opaque rotating refresh tokens.

Public self-registration is intentionally unavailable in production. In development it is disabled
by default and can be enabled only with `ALLOW_PUBLIC_REGISTRATION=true`; the test environment enables
it by default for isolated integration tests. Production users must be provisioned through a trusted
administrative migration or seed process, then authenticate with `/auth/login`. This deployment has a
fixed two-user operating model (super admin and manager), so do not expose `/auth/register` as an
account-creation UI.

Provision those two accounts with the committed create-only workflow after migrations and a build:

```bash
export NODE_ENV=production
export DATABASE_URL='postgresql://...'
export JWT_SECRET='...'
export FIXED_USER_PROVISION_CONFIRMATION='provision-exactly-two-vedika-users'
export VEDIKA_ADMIN_EMAIL='admin@example.com'
export VEDIKA_ADMIN_PASSWORD='use-a-secret-manager-value'
export VEDIKA_MANAGER_EMAIL='manager@example.com'
export VEDIKA_MANAGER_PASSWORD='use-a-different-secret-manager-value'
yarn build
yarn provision:fixed-users
```

The command refuses to run outside production, requires the exact confirmation phrase, requires
distinct valid emails and passwords, and aborts atomically if any third account exists. It creates
only missing configured users. A replay does not rotate existing password hashes or revoke sessions,
so an ordinary container restart cannot unexpectedly lock either person out. Password values are
read only from environment variables and are never logged; inject them from the deployment secret
manager. User emails are stored in trimmed lowercase form; a database check and normalized unique
index reject noncanonical or case-variant duplicates, and provisioning audits the existing rows
before it changes anything. The current data model has no role-based authorization boundary:
“super admin” and “manager” are deployment labels, and both authenticated accounts can see and
operate on all records. Public registration remains disabled.

In the production Docker image, run the same one-shot after migration with the image command
`node dist/scripts/provision-fixed-users.js`; do not add it to every-start initialization.

Rotate one existing fixed user's credential with the separate, target-confirmed one-shot command:

```bash
export NODE_ENV=production
export DATABASE_URL='postgresql://...'
export JWT_SECRET='...'
export VEDIKA_ADMIN_EMAIL='admin@example.com'
export VEDIKA_MANAGER_EMAIL='manager@example.com'
export VEDIKA_FIXED_USER_ROTATION_EMAIL='admin@example.com'
export VEDIKA_FIXED_USER_NEW_PASSWORD='use-a-new-secret-manager-value'
export FIXED_USER_CREDENTIAL_ROTATION_CONFIRMATION='rotate-one-fixed-vedika-user:admin@example.com:and-revoke-all-sessions'
yarn build
yarn rotate:fixed-user-credential
```

The confirmation phrase is derived from the normalized target email and must match exactly. The
command refuses non-production execution, requires the database to contain exactly the configured
admin and manager emails in canonical form, changes only the selected password hash, and revokes
all of that user's sessions in the same transaction. It never logs either password. Do not use the
create-only provisioning command for credential rotation. The production image includes the
compiled command at `node dist/scripts/rotate-fixed-user-credential.js`; run it as an intentional
one-shot, never from the normal container entrypoint.

- `POST /auth/register` with `{ emailAddress, password, deviceName? }`
- `POST /auth/login` with `{ emailAddress, password, deviceName? }`
- `POST /auth/refresh` with `{ refreshToken, refreshRequestId, sessionGeneration, deviceName? }`
- `POST /auth/logout` with `{ refreshToken }`
- `GET /auth/me` with `Authorization: Bearer <accessToken>`

For React Native:

- keep the access token in memory
- keep the refresh token and server-issued `sessionGeneration` in secure storage
- call `/auth/refresh` on app boot when a refresh token exists
- before refresh, durably freeze a new `refreshRequestId`, the stored token/generation, and the
  optional device name; reuse that exact request until its response is durably committed
- atomically store the returned refresh token/generation and clear the pending refresh attempt
- retry one failed protected request after a successful refresh

The server retains only a hash-backed recovery record for the immediately previous generation and
accepts an exact replay for five minutes. An identical retry recovers the same next refresh token;
a different request id, generation, or device name is rejected, and another successful rotation
evicts the older recovery record.

## Prisma workflow

The repository includes `User` and `Session` models plus the committed auth migrations. Add new models or fields in `prisma/schema.prisma`, then create a new migration for your changes.

Runtime configuration is resolved directly from environment variables at process startup. In non-production environments, the app falls back to these local development defaults when `DATABASE_URL` is unset:

- host `localhost`
- port `4444`
- user `vedika`
- database `vedika`
- schema `public`

When `NODE_ENV=test`, the app intentionally switches to a separate test database by default:

- database `vedika_test`
- override with `TEST_DATABASE_URL` or `TEST_DATABASE_*`
- the database or schema must contain a standalone `test` identifier segment (so names such as
  `latest` and `contest` do not qualify)
- destructive cleanup and test migrations require `TEST_DATABASE_DESTRUCTIVE_TARGET` to exactly
  equal the configured `database/schema`; both the preflight and cleanup verify the live database
  and schema match that target

In production, both `DATABASE_URL` and `JWT_SECRET` are required.
`ALLOW_PUBLIC_REGISTRATION` is ignored in production and cannot re-enable public signup.

`User.passwordHash` stores a versioned scrypt hash. Do not store plaintext passwords in the database.

Prisma CLI reads the same connection settings through [`prisma.config.ts`](prisma.config.ts), while runtime queries use the generated Prisma client in `src/generated/prisma` plus the PostgreSQL adapter.
The application discards a URL-level PostgreSQL `options` parameter and supplies its own
`search_path`; put the target namespace in the Prisma `schema` query parameter instead.

Create a development migration after schema changes:

```bash
yarn prisma:migrate:dev --name init
```

Regenerate the Prisma client after schema changes and before running `yarn dev`, `yarn typecheck`, `yarn build`, or `yarn test`:

```bash
yarn prisma:generate
```

Apply committed migrations in deployment environments:

```bash
yarn prisma:migrate:deploy
```
