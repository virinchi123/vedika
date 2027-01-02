# Finding stored files that nobody uses

One command finds stored files that no event, payment or service package uses, and deletes them only with `--confirm`.
It is run by hand. Nothing starts it on a schedule.

## When to run it

- once a month, with the other [monthly maintenance](./production-maintenance-handoff.md#monthly)
- after the log had the line `[stored-files] storage request failed` with the operation `find` or `remove`. The change
  that someone saved stays saved then, and the file waits for this command. Wait a day after the last change, because
  newer files are left out

Look at the report first. Run it with `--confirm` only if its counts are about what you expect.

## What it finds

| Line | Files |
|---|---|
| `Removed documents that are still stored` | those whose record says that the document was removed. The ids of these records follow, one on each line |
| `Uploads that were never saved` | those in the folder of an event with the label `state` = `draft`, and those in `documents/service-packages/`, that have no record |

An upload whose deletion failed counts as a removed document in the next run, because by then it has a record.

It leaves these alone:

- every file that was uploaded, or whose document was brought back, less than a day ago
- a file whose record has a payment, also a payment that was removed, because it keeps its proof
- the files of service packages, call recordings and voice notes
- documents without a record and without the draft label. These are older documents, which the events still list
- the files of deleted events

## How to run it

```bash
node dist/commands/remove-unused-files.js [--confirm]
```

It needs the server's settings for the database and its
[rights to stored files](./production-maintenance-handoff.md#rights-to-stored-files). Set the values as in the
[release procedure](./production-maintenance-handoff.md#normal-release-procedure). `NEW_IMAGE` is the image of the
revision that has all traffic.

```bash
PROJECT_ID="<project-id>"
RUNTIME_ACCOUNT="<runtime-service-account-email>"

gcloud run jobs deploy vedika-remove-unused-files \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --image="$NEW_IMAGE" \
  --service-account="$RUNTIME_ACCOUNT" \
  --network=vedika-net \
  --subnet=vedika-run-us-central1 \
  --vpc-egress=private-ranges-only \
  --set-secrets="DATABASE_URL=vedika-runtime-database-url:${DB_SECRET_VERSION},JWT_SECRET=vedika-runtime-jwt-secret:${JWT_SECRET_VERSION}" \
  --command=node \
  --args=dist/commands/remove-unused-files.js \
  --tasks=1 \
  --max-retries=0 \
  --task-timeout=1h

gcloud run jobs execute vedika-remove-unused-files \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --wait
```

This only reports. To delete the files:

```bash
gcloud run jobs execute vedika-remove-unused-files \
  --project="$PROJECT_ID" \
  --region=us-central1 \
  --args=dist/commands/remove-unused-files.js,--confirm \
  --wait
```

It reads the version of each file and then its record again right before it deletes the file, and leaves one that someone
saved, brought back or uploaded again in the meantime. An upload gets a record first that says it was removed, so nothing
can be saved with its path afterwards.

`Deletions that failed` counts the files that the storage didn't delete. The command goes on with the others, and ends
with code 1. Run it again later: it can be stopped and started at any time, and goes on with what is left.

It prints counts and ids of records, never file paths.
