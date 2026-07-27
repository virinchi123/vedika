# Eventarc call-record ingestion

New call recordings are imported as soon as Cloud Storage emits an
`google.cloud.storage.object.v1.finalized` event. This replaces the expensive
historical prefix scan for normal operation. `POST /call-records/sync` remains
the reconciliation and backfill route.

For release verification, incident response, IAM boundaries, and ongoing
maintenance, start with
[production-maintenance-handoff.md](./production-maintenance-handoff.md).

## Application configuration

The Cloud Run service must receive these environment variables:

```text
CALL_RECORD_EVENTARC_AUDIENCE=https://vedika-xrqo2njjla-uc.a.run.app/call-records/events/storage-finalized
CALL_RECORD_EVENTARC_SERVICE_ACCOUNT_EMAIL=eventarc-call-records@vedika-494214.iam.gserviceaccount.com
```

The endpoint is `POST /call-records/events/storage-finalized`. It expects a
CloudEvents Storage finalized event and verifies that the Google-issued OIDC
token has the configured full endpoint URL as its audience and the configured
service-account email. This application verification is required because the
same service is publicly reachable by the mobile API and cannot use Cloud Run
IAM as route-level access control.

Events for a different bucket or paths outside `call-recordings/incoming/` and
`call-recordings/outgoing/` are acknowledged without importing anything.

## Create the trigger

This deployment targets the active Cloud Run service in `us-central1`. The
Firebase Storage bucket is in `asia-south1`, so the Eventarc trigger must be
created there and point across regions to the active service. All resources
must remain in the same Google Cloud project.

```bash
PROJECT_ID="vedika-494214"
EVENTARC_REGION="asia-south1"
CLOUD_RUN_REGION="us-central1"
SERVICE="vedika"
TRIGGER_SERVICE_ACCOUNT="eventarc-call-records@${PROJECT_ID}.iam.gserviceaccount.com"
TRIGGER_NAME="call-record-storage-finalized"

gcloud services enable eventarc.googleapis.com pubsub.googleapis.com \
  --project="$PROJECT_ID"

gcloud iam service-accounts create eventarc-call-records --project="$PROJECT_ID"

gcloud run services add-iam-policy-binding "$SERVICE" \
  --project="$PROJECT_ID" \
  --region="$CLOUD_RUN_REGION" \
  --member="serviceAccount:${TRIGGER_SERVICE_ACCOUNT}" \
  --role="roles/run.invoker"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${TRIGGER_SERVICE_ACCOUNT}" \
  --role="roles/eventarc.eventReceiver"

# This call also ensures that Cloud Storage's project service account exists.
STORAGE_SERVICE_ACCOUNT="$(gcloud storage service-agent --project="$PROJECT_ID")"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${STORAGE_SERVICE_ACCOUNT}" \
  --role="roles/pubsub.publisher"

gcloud eventarc triggers create "$TRIGGER_NAME" \
  --project="$PROJECT_ID" \
  --location="$EVENTARC_REGION" \
  --destination-run-service="$SERVICE" \
  --destination-run-region="$CLOUD_RUN_REGION" \
  --destination-run-path="/call-records/events/storage-finalized" \
  --event-filters="type=google.cloud.storage.object.v1.finalized" \
  --event-filters="bucket=vedika-494214.firebasestorage.app" \
  --service-account="$TRIGGER_SERVICE_ACCOUNT"

# The generated transport topic now exists. Preserve publisher access on only
# that topic, then remove the temporary project-wide provisioning grant.
TRANSPORT_TOPIC="$(gcloud eventarc triggers describe "$TRIGGER_NAME" \
  --project="$PROJECT_ID" \
  --location="$EVENTARC_REGION" \
  --format='value(transport.pubsub.topic)')"
TRANSPORT_TOPIC_NAME="${TRANSPORT_TOPIC##*/}"

gcloud pubsub topics add-iam-policy-binding "$TRANSPORT_TOPIC_NAME" \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${STORAGE_SERVICE_ACCOUNT}" \
  --role="roles/pubsub.publisher"

gcloud projects remove-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${STORAGE_SERVICE_ACCOUNT}" \
  --role="roles/pubsub.publisher"
```

Before creating the trigger, deploy the service with the two application
variables above. The configured audience is the active Cloud Run service URL
including `/call-records/events/storage-finalized`.

The Cloud Storage service account must have `roles/pubsub.publisher` before a
direct Cloud Storage trigger can be provisioned, but it must not retain that
role across the whole project. The command sequence above narrows it to the
generated transport topic immediately after provisioning. On projects where
the account has not been used before, request its Storage API resource once
before adding the temporary project binding:

```bash
TOKEN="$(gcloud auth print-access-token)"
curl --fail --silent --show-error \
  --header "Authorization: Bearer ${TOKEN}" \
  "https://storage.googleapis.com/storage/v1/projects/${PROJECT_ID}/serviceAccount"
```

## Rollout

1. Deploy the application and configure the two Eventarc environment variables.
2. Create the trigger and upload one valid test recording.
3. Confirm the service logs show `[call-records/eventarc] finalized object processed`.
4. Run one manual date-range sync to backfill recordings that predate the
   trigger. It is safe to overlap because both paths are idempotent.

Cloud Storage and Eventarc can redeliver events. The importer handles this by
returning `alreadyImported` for the same call ID and object path. Invalid paths
are acknowledged, but database/import failures return a 5xx response so
Eventarc can retry them.
