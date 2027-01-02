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

5. Create a local Admin, because there is no public registration and accounts without a role get `403` on business routes. The values here are made up:

   ```bash
   yarn build
   BOOTSTRAP_ADMIN_JSON='{"name":"Local Admin","phoneNumber":"9876543210","password":"local-pass-1"}' \
     node dist/commands/bootstrap-admin.js
   ```

   The last line it prints is the Admin's user id. Sign in with that number and password. To upgrade an account that is already in your local database instead, add `"existingEmail":"<email address of that account>"` to the JSON; the account gets this name, number and password.

   This is for local databases only. In production, follow [First Admin](docs/production-maintenance-handoff.md#first-admin) in the handoff.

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

`yarn dev` and `yarn start` read their settings from the environment of the shell, never from a file. The defaults are enough for everything except stored files, fetching calls from Plivo ([settings](docs/recording-fetch.md#settings)) and the routes that Google calls.

To work with stored files, set [`FILE_BUCKET_NAME`](#prisma-workflow), for example:

```bash
FILE_BUCKET_NAME="<bucket for development>" yarn start
```

To test the route for new recordings (`POST /call-records/events/storage-finalized`) locally, which is rarely needed, set its two Eventarc values too. The bucket is the one that the event names:

```bash
CALL_RECORD_EVENTARC_AUDIENCE=http://localhost:3000/call-records/events/storage-finalized \
CALL_RECORD_EVENTARC_SERVICE_ACCOUNT_EMAIL=eventarc-call-records@vedika-494214.iam.gserviceaccount.com \
FILE_BUCKET_NAME="<bucket of the event>" \
  yarn start
```

Health check:

```bash
curl http://localhost:3000/health
```

Run the integration test suite:

```bash
createdb -p 4444 -U vedika vedika_test
NODE_ENV=test TEST_DATABASE_NAME=vedika_test yarn prisma:migrate:deploy
yarn test
```

Run type checking:

```bash
yarn typecheck
```

## Auth API

The API uses short-lived bearer access tokens and opaque rotating refresh tokens.

- `POST /auth/login` with `{ phoneNumber, password, deviceName? }` or `{ emailAddress, password, deviceName? }`
- `POST /auth/device-phone-whitelist` with `{ phoneNumber }`
- `POST /auth/refresh` with `{ refreshToken, deviceName? }`
- `POST /auth/logout` with `{ refreshToken }`
- `GET /auth/me` with `Authorization: Bearer <accessToken>`

There is no public registration.

Password guessing is limited in two ways, both answered with `429`:

- 10 sign-in requests a minute from one network address. All IPv6 addresses in one `/64` network count as one, because one caller usually controls all of them. `/auth/refresh` has its own count of 10. `AUTH_RATE_LIMIT_WINDOW_MS` and `AUTH_RATE_LIMIT_MAX_REQUESTS` change this limit.
- 10 failed sign-ins in 15 minutes for one phone number or email address, from any address and whether or not the account exists. A successful sign-in clears the count. Sessions that are already open keep working.

`/auth/device-phone-whitelist` allows 10 requests a minute from one network address, counted on its own. Those variables don't change it.

These counts are held in memory. They reset when the server restarts, and they assume one running instance, which is today's production setting. With more instances, each would count separately.

For React Native:

- keep the access token in memory
- keep the refresh token in secure storage only
- call `/auth/refresh` on app boot when a refresh token exists
- retry one failed protected request after a successful refresh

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
- the integration test suite refuses to run destructive cleanup unless the connected database or schema name contains `test`

In production, both `DATABASE_URL` and `JWT_SECRET` are required.

`FILE_BUCKET_NAME` is the Cloud Storage bucket with the documents, images and recordings. In production it is optional and defaults to the production bucket. Tests have a name of their own. Elsewhere there is no default: the server starts without it, and whatever needs the storage fails with an error that names this setting. Set it to a bucket for development that your Google credentials can use.

`TRUST_PROXY_HOPS` is the number of proxies in front of the server. It decides which `X-Forwarded-For` entry counts as the caller's address for the sign-in limits. The default is `1` in production, which expects Cloud Run to add the caller's address as the last entry, and `0` elsewhere, which ignores the header. Raise it only when another proxy, such as a load balancer, is added: if it is too high, callers can invent their address. The server doesn't start unless it is a non-negative integer. After deploying, confirm the setting with the check under "Current Cloud Run shape" in the [production handoff](docs/production-maintenance-handoff.md).

`User.passwordHash` stores a versioned scrypt hash. Do not store plaintext passwords in the database.

Prisma CLI reads the same connection settings through
[`prisma.config.ts`](prisma.config.ts), while runtime queries use the generated
Prisma client in `src/generated/prisma` plus the PostgreSQL adapter.

Create a development migration after schema changes:

```bash
yarn prisma:migrate:dev --name init
```

Every new migration made this way also has the line `DROP INDEX "CustomerInteraction_one_event_key";`, because the Prisma schema can't express that index. It keeps a call to one event, so the line must never be released. Add `--create-only` to the command, delete the line from the new migration, and apply it with `yarn prisma:migrate:deploy`.

`yarn dev`, `yarn typecheck`, `yarn build`, and `yarn test` generate the Prisma client themselves. To regenerate it on its own, for example after a schema change:

```bash
yarn prisma:generate
```

Apply committed migrations in deployment environments:

```bash
yarn prisma:migrate:deploy
```

## Deployment Docs

- [Production deployment and maintenance handoff](docs/production-maintenance-handoff.md)
- [Cloud Run and e2-micro deployment context](docs/deploy-cloud-run-e2-micro.md)
- [Eventarc call-record ingestion](docs/call-record-eventarc.md)
- [Fetching call recordings from Plivo](docs/recording-fetch.md)
- [Finding stored files that nobody uses](docs/unused-files.md)
