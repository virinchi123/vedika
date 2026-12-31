# Fetching call recordings from Plivo

The server copies new call recordings from Plivo into the private file storage and makes their calls in Vedika. The app
never talks to Plivo.

## What starts a run

| Start | Range | Time limit |
|---|---|---|
| Cloud Scheduler, `POST /call-records/events/fetch-due` | the last 7 days | 240 seconds |
| Fetch Calls in the app, `POST /call-records/fetches` | the last 7 days | 20 seconds |
| [The command](#the-command) with `--confirm` | the days it is given | none |

The first two never go back further than the day in `PLIVO_FETCH_FROM`. The schedule is meant to be `0 8-20/2 * * *`
in the time zone `Asia/Kolkata`: every two hours from 8 am to 8 pm. The requests are described in the
[API reference](./api-reference.md).

All three use the same code. A run:

1. asks Plivo for the account's own phone numbers and, at the same time, for the recordings of the range, 20 to a page
   and, after the first page, four pages at a time. If one of the two can't be read, the other is ended and the run fails
2. skips the recordings that can't be a call in Vedika, and those that Vedika has already
3. fills in the length of calls that Vedika has without one. It never changes a length that is there
4. copies the others as a stream into the storage, newest first and two at a time
5. hands each file to the [importer](./call-records-firebase-sync-spec.md), which makes the call

Every step can run twice, or at the same time as another run: each call is there once, under Plivo's recording id. One
recording that fails doesn't end the run. The next run tries again what failed or wasn't done in time, as long as it is
in that run's range. Nothing is ever changed or deleted at Plivo.

The storage reports each new file through [Eventarc](./call-record-eventarc.md) too. It doesn't matter which import comes
first.

## How a recording becomes a call

- **Id:** Plivo's recording id.
- **Time:** Plivo's start time. It is written on the file as the label `recordedAt`, so every import gives the same time.
- **Length:** Plivo's length of the recording, in milliseconds. It is written on the file as the label `durationMs`. A
  recording without a usable length becomes a call all the same, with an unknown one.
- **Direction:** a call to one of the account's own numbers is incoming, and a call from one is outgoing.
- **Numbers:** only `91` and ten digits, with or without `+`.

| Skipped because of | Meaning |
|---|---|
| `invalid_id` | the id can't be part of a file name |
| `unsupported_format` | neither `mp3` nor `wav` |
| `no_start_time` | Plivo gave no usable start time |
| `not_an_indian_number` | one of the two isn't an Indian number of ten digits |
| `no_own_number` | neither of the two is one of the account's own numbers |
| `only_own_numbers` | both are the account's own numbers |

## Settings

| Variable | Holds |
|---|---|
| `PLIVO_AUTH_ID` | the id of the Plivo account |
| `PLIVO_AUTH_TOKEN` | its password. It comes from Secret Manager and belongs nowhere else |
| `PLIVO_FETCH_FROM` | the first day to fetch, `YYYY-MM-DD`, in India |
| `RECORDING_FETCH_AUDIENCE` | the full address of `fetch-due`, as the scheduler's identity token names it |
| `RECORDING_FETCH_SERVICE_ACCOUNT_EMAIL` | the service account of the schedule |

The server starts with all three `PLIVO_` settings or with none. Without them, both requests answer `503`. Without the
last two, only the scheduled one does.

The server's service account needs access to the one secret, and the
[rights to stored files](./production-maintenance-handoff.md#rights-to-stored-files).

## The command

```bash
node dist/commands/fetch-recordings.js --from YYYY-MM-DD [--to YYYY-MM-DD] [--confirm]
```

It is for looking at what Plivo has, and for calls that the regular runs don't reach. Both dates are days in India.
`--to` is included, and without it the range ends now. `PLIVO_FETCH_FROM` must be set but doesn't limit the range. The
command needs the settings of the server for the database and for Plivo, and with `--confirm` also its rights to stored
files.

**Without `--confirm`** it writes nothing and prints counts:

| Line | Counts |
|---|---|
| `Own numbers` | the account's phone numbers as Plivo lists them |
| `Recordings` | all recordings of the range |
| `Incoming`, `Outgoing` | those that can be a call in Vedika |
| `Skipped, …` | the others, with a line for each reason |
| `Format …` | all recordings, by format |
| `Already in Vedika` | those whose recording id is in Vedika |
| `Calls with more than one recording` | calls, not recordings. Each of their recordings would become a call of its own |
| `Between 59 and 61 seconds long` | recordings that may have been cut off after a minute |
| `Audio of the newest can be read` | `yes`, `no` or `none to try`. It reads the newest recording that isn't skipped and throws the bytes away |

**With `--confirm`** it fetches the whole range without a time limit, and fills in the missing lengths of its calls. It
can be stopped and started again at any time, and goes on with what is left. It ends with code 1 if a recording failed.
The reason is in the log.

A recording that came into Vedika another way has another id there. The command doesn't recognise it and would add the
call a second time, so choose only days whose recordings came from nowhere else.

## The log

| Line | Meaning |
|---|---|
| `[recording-fetch] finished` | a run ended, with the six values that the requests answer. `isListRead` is `false` when the time was up before the list was read, and `isComplete` when it was up before the run was done |
| `[recording-fetch] time was up while reading` | the run ended while it read the `numbers` or the `list`, so nothing was copied and `finished` has only zeros. There is a line for each that wasn't read |
| `[recording-fetch] recordings skipped` | a reason and how many |
| `[recording-fetch] recording failed` | the kind of error and its code, with a hash in place of the file. The code is a status, a system code such as `ECONNRESET` or a database code such as `P2028`, and otherwise `unclassified` |
| `[call-records] recording skipped` | the import skipped one, with its reason and the same hash. It counts as `skipped` too |
| `[call-records] import failed` | the import couldn't save the call. `recording failed` follows with the same hash and the error's code, unless the time was up by then |
| `[recording-fetch] provider request failed` | Plivo's status for the numbers, the list or, in the report, the audio. `null` means that there was no usable answer |

The two `[call-records]` lines also come from other imports, such as Eventarc's.

Phone numbers, file paths, Plivo's links and the texts of its errors are never logged.

If there is no `finished` line within a few minutes after a scheduled time, either the schedule didn't start the run or
the run failed before it could finish. Look for `provider request failed` at that time first, then check the schedule:
see [New calls stop arriving from Plivo](./production-maintenance-handoff.md#new-calls-stop-arriving-from-plivo).
