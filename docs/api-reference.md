# Vedika API Reference

Vedika exposes `86` JSON endpoints: `1` health check, `5` auth routes, `3` user administration routes, `4` service category routes, `2` service grade routes, `6` role assignment routes, `6` stored file routes, `58` protected business routes, and `1` route for Cloud Scheduler.

## Shared Conventions

- Base URL: the app defaults to `http://localhost:3000`, but the port is configurable.
- Content type: request and response bodies are JSON unless an endpoint returns `204 No Content`.
- Every answer, refusals included, has the header `Cache-Control: no-store`: it must not be stored.
- Error envelope:

```json
{
  "error": "Human-readable message"
}
```

- A refusal that the app has to tell apart from others also has a `code`, next to `error`. It is `SERVICES_INCOMPLETE`, `EVENT_CHANGED`, `SERVICE_CHANGED`, `PAYMENT_CHANGED`, `DOCUMENT_REMOVED`, `DOCUMENT_NOT_UPLOADED`, `PAYMENT_PROOF`, `PACKAGE_NOT_IN_CATEGORY`, `CALL_ALREADY_TAGGED`, `CALL_MISSED`, `CALL_TAGGED` or `REQUEST_ID_USED`.

- Protected endpoints require `Authorization: Bearer <accessToken>`.
- Missing or malformed bearer tokens return `401` with `Invalid or missing access token.`.
- Expired or invalid bearer tokens return `401` with `Invalid or expired access token.`.
- Every protected endpoint except `GET /auth/me` also checks the user's roles, which are read on each request:
  - Every `/users` and `/role-assignments` endpoint needs Admin.
  - On `/service-categories` and `/service-grades`, `GET` and `HEAD` need Admin, Manager or Viewer. Every other method needs Admin.
  - `GET /stored-files`, `POST /stored-files/details` and `POST /stored-files/links` need Admin, Manager or Viewer. The other `/stored-files` endpoints need Admin or Manager.
  - `GET /customer-interactions/{id}/event-suggestions` needs Admin or Manager, because it is part of tagging a call.
  - Elsewhere, `GET` and `HEAD` need Admin, Manager or Viewer. Every other method needs Admin or Manager.
  - Only an Admin can change the booking start and end of a saved event. See [PUT /event-bookings/{id}](#put-event-bookingsid).
  - Only an Admin can choose the colour of an event type. See [Event Types](#event-types).
  - Anyone else gets `403` with `You are not authorized to perform this action.`, before the request is validated or any record is looked up. Only a body that can't be read is rejected earlier, as described next.
- On every endpoint, a request body that can't be read is rejected before authentication and any other check:
  - `400` with `Request body must be valid JSON.`
  - `400` with `Request body could not be decompressed.` when it is corrupt or cut short
  - `400` with `Request body is incomplete.` when the connection closes before all of it arrives
  - `413` with `Request body is too large.` when it is over 100 KB, after decompression
  - `415` with `Request body must use a supported charset, such as UTF-8.`
  - `415` with `Request body must use a supported content encoding.` The supported ones are `gzip`, `deflate` and `br`.
- After the permission check, these return `400` on every endpoint they apply to:
  - `Request path must be correctly encoded.` when an id or role in the path has invalid percent-encoding, such as `%zz`
  - `body must be an object.` when the body is missing or is an array, except on the `/auth` endpoints, which report the missing field instead
  - A message naming the id, such as `serviceCategoryId is required.`, when an id in the path is blank, such as `%20`
  - A message naming the id, such as `paymentId must not contain control characters.`, when an id in the path, query or body contains one, such as `%00`
  - A message naming the field, such as `customerName must not contain control characters.`, when the text of an event, a service provider, a followup, a file or a voice note, or a text filter, contains one. Tabs and line breaks are allowed there.
- List endpoints sort by `createdAt` descending, then `id` descending, unless they say otherwise.
- Cursor pagination:
  - Query params: `limit?: integer`, `cursor?: string`
  - Default `limit`: `20`
  - Max `limit`: `100`, and `500` for `GET /event-bookings`, `GET /event-bookings/booked-services` and `GET /followups`. A higher number is cut to the maximum.
  - `cursor` is opaque and should be treated as an unreadable string
- Date and time formats:
  - Datetimes use ISO-8601 UTC strings such as `2026-04-20T10:00:00.000Z`
  - `fromDate` and `toDate` filters use `YYYY-MM-DD`. They are whole days in `Asia/Kolkata`, and both are included.
  - `defaultStartTime` responses use `HH:mm:ss`
  - `defaultStartTime` requests accept `HH:mm` or `HH:mm:ss`
- `PUT` endpoints are full replacements, except those that say they keep omitted fields:
  - `PUT /service-categories/{id}`, `PUT /customer-interactions/{id}`, `PUT /event-types/{id}`, `PUT /service-packages/{id}` and `PUT /service-providers/{id}` keep every omitted field
  - `PUT /event-bookings/{id}` keeps the event status when `eventStatusId` is omitted
  - `PUT /payments/{id}` keeps an omitted `amount`
- Blank optional strings are usually normalized to `null`.
- Omitted relationship arrays behave as empty arrays for:
  - `serviceProviderIds` on event-booking create, with or without a call
  - `eventBookingIds` on customer-interaction create
  - `serviceCategoryIds` on service-provider create
- `PUT /event-bookings/{id}` requires `serviceProviderIds`; send `[]` to clear all linked providers.

## Shared Shapes

### User

```json
{
  "id": "uuid",
  "name": null,
  "emailAddress": "person@example.com",
  "phoneNumber": null,
  "roles": [],
  "createdAt": "2026-04-12T10:00:00.000Z",
  "updatedAt": "2026-04-12T10:00:00.000Z"
}
```

- `name`, `emailAddress` and `phoneNumber` can be `null`.
- `roles` holds any of `ADMIN`, `MANAGER`, `VENDOR` and `VIEWER`, in that order, and is empty when the user has no role. `VENDOR` is present when the user has at least one vendor category.

### PageInfo

```json
{
  "limit": 20,
  "hasNextPage": false,
  "nextCursor": null
}
```

## Enums

- `EventBookingMode`: `PHONE_IN`, `WALK_IN`, `PHONE_OUT`. The mode of an event made from a call is that call's direction; missed and unknown calls count as `PHONE_IN`.
- `EventServiceMode`: `ALA_CARTE`, `PACKAGE_DRIVEN`
- `EventStatusType`: `PURSUIT`, `CONFIRMED`, `CLOSED`, `CANCELLED`, `CLOSED_LOST`
- `EventTypeColor`: `PINK`, `DARK_TEAL`, `LIGHT_BLUE`, `DARK_RED`, `OLIVE`, `STEEL_BLUE`, `ROYAL_BLUE`, `DARK_PURPLE`, `MAUVE`, `GREEN`, `ORANGE`, `VIOLET`
- `EventMatchWindow`: `ONE_WEEK`, `TWO_WEEKS`, `ONE_MONTH`, `THREE_MONTHS`, `SIX_MONTHS`, `ONE_YEAR`
- `CustomerInteractionType`: `WALK_IN`, `PHONE_IN`, `PHONE_OUT`, `MISSED_CALL`
- `FollowupType`: `BOOKING`, `SERVICE`
- `PaymentMode`: `CASH`, `BANK_TRANSFER`, `UPI`
- `PaymentKind`: `CUSTOMER`, `COMMISSION`, `UNSORTED`
- `CalendarEventType`: `event_booking`, `followup`

## Health

### GET /health

Returns a simple liveness payload with the current server timestamp.

- Auth: none
- Request: no path params, query params, or body
- Success `200`:

```json
{
  "status": "ok",
  "timestamp": "2026-04-12T10:00:00.000Z"
}
```

- Common errors: none expected during normal operation

## Auth

### POST /auth/login

Authenticates an existing user and creates a new session. The response includes both tokens, their epoch-millisecond expiry timestamps, and the public user record.

Send exactly one of `phoneNumber` and `emailAddress`. The phone number may include spaces, `+91` or a leading `0`.

- Auth: none
- Request body:

```json
{
  "phoneNumber": "9876543210",
  "password": "password123",
  "deviceName": "iPhone 16"
}
```

- Success `200`:

```json
{
  "accessToken": "jwt",
  "accessTokenExpiresAtMs": 1776593700000,
  "refreshToken": "opaque-refresh-token",
  "refreshTokenExpiresAtMs": 1779184800000,
  "user": {
    "id": "uuid",
    "name": null,
    "emailAddress": "person@example.com",
    "phoneNumber": "9876543210",
    "roles": [],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` with `Provide either phoneNumber or emailAddress.` when both or neither are sent
  - `400` with `Enter a valid 10-digit Indian mobile number.` when `phoneNumber` isn't one
  - `400` invalid email (including one longer than 254 characters), password, or string field types
  - `400` with `deviceName must not contain control characters.`
  - `401` with `Invalid sign-in details.` when the password is wrong or no such account exists
  - `429` too many requests from one network address, or 10 failed sign-ins in 15 minutes for one phone number or email address, even if the password is now right

### POST /auth/device-phone-whitelist

Says whether a phone number is whitelisted, which means that a user has it. The app calls it before sign-in, to decide whether to ask for a password. The number is neither stored nor logged.

The phone number may include spaces, `+91` or a leading `0`. Any other text, such as a foreign number, returns `false`.

- Auth: none
- Request body:

```json
{
  "phoneNumber": "+91 98765 43210"
}
```

- Success `200`:

```json
{
  "whitelisted": true
}
```

- Common errors:
  - `400` with `phoneNumber must be a string.` when it is missing or isn't text
  - `429` more than 10 requests in one minute from one network address. Sign-ins are counted separately.

### POST /auth/refresh

Rotates a refresh token in place and returns a new access token plus a new refresh token for the same session. The response includes epoch-millisecond expiry timestamps for both tokens.

A refresh can be repeated when its answer was lost: the same refresh token gives the same new refresh token, also when two requests run at once. This ends once the new refresh token is used, or the session ends.

- Auth: none
- Request body:

```json
{
  "refreshToken": "opaque-refresh-token",
  "deviceName": "Updated Device"
}
```

- Success `200`:

```json
{
  "accessToken": "jwt",
  "accessTokenExpiresAtMs": 1776594600000,
  "refreshToken": "new-opaque-refresh-token",
  "refreshTokenExpiresAtMs": 1779185700000,
  "user": {
    "id": "uuid",
    "name": null,
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "roles": [],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` missing or invalid `refreshToken` type
  - `400` with `deviceName must not contain control characters.`
  - `401` invalid refresh token, or one whose refresh can no longer be repeated
  - `429` too many authentication attempts

### POST /auth/logout

Revokes the session identified by the supplied refresh token, or by the one that it replaced. This route is idempotent and returns `204` even if the token does not match an active session.

- Auth: none
- Request body:

```json
{
  "refreshToken": "opaque-refresh-token"
}
```

- Success `204`: no response body
- Common errors:
  - `400` missing or invalid `refreshToken` type

### GET /auth/me

Returns the currently authenticated user derived from the bearer token. The response never exposes `sessionId`.

- Auth: bearer access token required
- Request: no query params or body
- Success `200`:

```json
{
  "user": {
    "id": "uuid",
    "name": null,
    "emailAddress": "person@example.com",
    "phoneNumber": null,
    "roles": [],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `401` missing, malformed, expired, or invalid bearer token

## Users

Only an Admin can use these endpoints. Creating and deleting a user each write an audit record with who did it, to whom and when.

### GET /users

Lists users, newest first, using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `search?: string` matches part of the name, in any case. Its digits also match part of the mobile number. Leading zeros are dropped first when there are more than 10 digits, then `91` when the text starts with `+91` or still has more than 10. When the text has only digits, spaces, `+`, `-`, `(` and `)`, one remaining digit is enough; any other text needs at least 3. The country code alone, `+91` or a half-typed `+9`, matches no numbers. Surrounding spaces are ignored, and a blank value is the same as none.
  - `role?: ADMIN | MANAGER | VENDOR | VIEWER | NONE` returns the people who hold that role, each once. `VENDOR` means at least one vendor category. `NONE` means no role and no vendor category.
  - `excludeRole?: ADMIN | MANAGER | VIEWER` leaves out the people who hold that role. It can't be combined with `role`.
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "users": [
    {
      "id": "uuid",
      "name": "Satish Rao",
      "emailAddress": null,
      "phoneNumber": "9876543210",
      "roles": ["MANAGER", "VENDOR"],
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ],
  "total": 1,
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- `total` counts everyone who matches `search`, `role` and `excludeRole`, on every page.
- Common errors:
  - `400` with `role must be ADMIN, MANAGER, VENDOR, VIEWER or NONE.`
  - `400` with `excludeRole must be ADMIN, MANAGER or VIEWER.`
  - `400` with `Use role or excludeRole, not both.`
  - `400` invalid `search`, `limit` or `cursor`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin

### POST /users

Creates a user without a role. They can sign in, but have no access until they get a role.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Satish Rao",
  "phoneNumber": "9876543210",
  "password": "example-pass-1"
}
```

- `phoneNumber` may include spaces, `+91` or a leading `0`. It is stored as 10 digits.
- Success `201`:

```json
{
  "user": {
    "id": "uuid",
    "name": "Satish Rao",
    "emailAddress": null,
    "phoneNumber": "9876543210",
    "roles": [],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` with `User name is required.` or `User name must be 120 characters or fewer.`
  - `400` with `User name must not contain control characters.`
  - `400` with `Enter a valid 10-digit Indian mobile number.`
  - `400` with `Password must be 8 to 128 characters and include a letter, a number and a special character.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `409` with `A user with this mobile number already exists.`

### DELETE /users/{id}

Permanently deletes a user with their sessions, roles and vendor assignments. Their tokens stop working and their number can be used again. Service categories and business records stay as they are.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `userId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `User not found.`
  - `409` with `You can't delete your own account.`

## Service Categories

An Admin, a Manager and a Viewer can read the categories, and only an Admin can change them. Every vendor assignment has a service category. Categories can't be deleted, only disabled.

`grades` holds the links between a category and its [service grades](#service-grades), oldest link first. The `id` of an item is the link's id, and `enabled` is the grade's switch in this category only. A link can't be deleted, only disabled or, while no service package uses it, given another grade.

### GET /service-categories

Lists enabled and disabled service categories, newest first, using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "serviceCategories": [
    {
      "id": "uuid",
      "name": "Lighting",
      "enabled": true,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "grades": [
        {
          "id": "uuid",
          "enabled": true,
          "serviceGrade": {
            "id": "uuid",
            "name": "A"
          }
        }
      ]
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /service-categories

Creates an enabled service category without grades.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Lighting"
}
```

- Success `201`:

```json
{
  "serviceCategory": {
    "id": "uuid",
    "name": "Lighting",
    "enabled": true,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "grades": []
  }
}
```

- Common errors:
  - `400` with `Service category name must be a string.`
  - `400` with `Service category name is required.` or `Service category name must be 80 characters or fewer.`
  - `400` with `Service category name must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `409` with `A service category with this name already exists.` Names that differ only in capitals, in how an accent is encoded, or in zero-width spaces count as the same.

### PUT /service-categories/{id}

Renames, enables or disables a service category. Send `name`, `enabled` or both; at least one is required. A field that is left out keeps its value, so two requests that change different fields both take effect. The category keeps its id, its grades and its vendor assignments.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Stage lighting",
  "enabled": false
}
```

- Success `200`:

```json
{
  "serviceCategory": {
    "id": "uuid",
    "name": "Stage lighting",
    "enabled": false,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "grades": []
  }
}
```

- Common errors:
  - `400` with `At least one of name or enabled must be provided.`
  - `400` invalid `name`, with the same messages as `POST /service-categories`
  - `400` with `enabled must be a boolean.`
  - `400` with `serviceCategoryId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `Service category not found.`
  - `409` with `A service category with this name already exists.` Changing only the capitals of its own name is allowed.

### PATCH /service-categories

Adds, renames, enables and disables service categories, and adds, changes, enables and disables their grades. Every change in the request is saved, or none is.

- Auth: bearer access token required
- Request body:

```json
{
  "add": [
    {
      "name": "Stage",
      "enabled": true,
      "grades": [
        {
          "serviceGradeId": "uuid",
          "enabled": true
        }
      ]
    }
  ],
  "update": [
    {
      "id": "uuid",
      "name": "Stage lighting",
      "enabled": false,
      "addGrades": [
        {
          "serviceGradeId": "uuid",
          "enabled": true
        }
      ],
      "updateGrades": [
        {
          "id": "uuid",
          "serviceGradeId": "uuid",
          "enabled": false
        }
      ]
    }
  ]
}
```

- `add` and `update` may each be empty or left out, but one of them needs an item. Each list in the request holds at most 100 items.
- In `add`, `grades` and `addGrades`, `enabled` is optional and defaults to `true`. `grades` is optional too.
- An item in `update` needs `name`, `enabled`, or an item in `addGrades` or `updateGrades`. A field that is left out keeps its value.
- The `id` of an item in `updateGrades` is the link's id, from the category's `grades`. Send `serviceGradeId`, `enabled` or both. The link keeps its id and its place, and the grade stays as it is in other categories.
- Names and grades are checked against the result of the whole request, so two categories can swap names, and two links of a category can swap grades.
- A link that a service package uses keeps its grade. It can still be disabled, which leaves the package as it is.
- Success `200`: every service category, without pagination, in the same shape as `GET /service-categories`, newest first. The first category in `add` becomes the newest. Added grades follow the ones that are there, in the order in which they were sent.

```json
{
  "serviceCategories": [
    {
      "id": "uuid",
      "name": "Stage",
      "enabled": true,
      "createdAt": "2026-04-12T10:05:00.000Z",
      "updatedAt": "2026-04-12T10:05:00.000Z",
      "grades": [
        {
          "id": "uuid",
          "enabled": true,
          "serviceGrade": {
            "id": "uuid",
            "name": "A"
          }
        }
      ]
    }
  ]
}
```

- Common errors:
  - `400` with `At least one change must be provided.` or `At most 100 changes can be saved at once.`
  - `400` with a message such as `add must be an array.`, `update[0] must be an object.` or `update[0].addGrades[0] must be an object.`
  - `400` invalid `name`, with the same messages as `POST /service-categories`
  - `400` with `enabled must be a boolean.`
  - `400` with `At least one of name, enabled, addGrades or updateGrades must be provided.`
  - `400` with `At least one of serviceGradeId or enabled must be provided.` for an item in `updateGrades`
  - `400` with `Each service category can be changed only once.` or `Each service grade can be changed only once.`
  - `400` with a message naming `serviceCategoryId`, `serviceCategoryGradeId` (the `id` in `updateGrades`) or `serviceGradeId` when that id is missing, blank or contains control characters
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `Service category not found.`
  - `404` with `Service grade not found.` when a grade or a link doesn't exist, or the link belongs to another category
  - `409` with `A service category with this name already exists.`
  - `409` with `This service grade is already in this service category.` Disabled grades count too.
  - `409` with a message such as `A service package uses A in Lighting. Disable that grade and add another.` when an item in `updateGrades` changes a grade that a package uses. It names the grade and category as they are saved. If there are several, it names the first in the request.

## Service Grades

A service grade can be used in many service categories. An Admin, a Manager and a Viewer can read the grades, and only an Admin can add one. Grades can't be renamed or deleted. They are enabled and disabled in each category, with `PATCH /service-categories`.

### GET /service-grades

Lists every service grade by name, ignoring capitals and without pagination.

- Auth: bearer access token required
- Success `200`:

```json
{
  "serviceGrades": [
    {
      "id": "uuid",
      "name": "A",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ]
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /service-grades

Creates a service grade. No category has it until it is added there.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "A"
}
```

- Success `201`:

```json
{
  "serviceGrade": {
    "id": "uuid",
    "name": "A",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` with `Service grade name must be a string.`
  - `400` with `Service grade name is required.` or `Service grade name must be 80 characters or fewer.`
  - `400` with `Service grade name must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `409` with `A service grade with this name already exists.` Names that differ only in capitals, in how an accent is encoded, or in zero-width spaces count as the same.

## Service Packages

A service package is what staff offer for one service category and one of its grades, with its prices and files. A category and grade can have one package. An Admin, a Manager and a Viewer can read packages, and an Admin and a Manager can change them. Packages can't be deleted, only disabled.

### GET /service-packages

Lists every service package, disabled ones included, newest first and without pagination.

- Auth: bearer access token required
- `serviceGrade.enabled` is the grade's switch in this category. `files` holds the oldest file first.
- Success `200`:

```json
{
  "servicePackages": [
    {
      "id": "uuid",
      "name": "Gold",
      "enabled": true,
      "vendorPrice": "100000.00",
      "customerPrice": "120000.00",
      "comments": "Two technicians included",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "serviceCategory": {
        "id": "uuid",
        "name": "Lighting",
        "enabled": true
      },
      "serviceGrade": {
        "id": "uuid",
        "name": "A",
        "enabled": true
      },
      "files": [
        {
          "id": "uuid",
          "gcsPath": "documents/service-packages/3f0c9a52.pdf",
          "extension": "pdf",
          "originalName": "Lighting offer.pdf",
          "sizeInBytes": 204800
        }
      ]
    }
  ]
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /service-packages

Creates a service package, which is enabled. The package and its files are saved together or not at all.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Gold",
  "serviceCategoryId": "uuid",
  "serviceGradeId": "uuid",
  "vendorPrice": "100000",
  "customerPrice": "120000.00",
  "comments": "Two technicians included",
  "addFiles": [
    {
      "gcsPath": "documents/service-packages/3f0c9a52.pdf",
      "originalName": "Lighting offer.pdf",
      "sizeInBytes": 204800
    }
  ]
}
```

- Prices are decimal strings.
- `comments` is optional, and may have line breaks and tabs.
- `addFiles` is optional. Upload the files first with `POST /stored-files/uploads`, as `documents/service-packages/<name>.<extension>`. The name has 1 to 64 letters, digits, hyphens or underscores. The extension is `pdf`, `jpg`, `jpeg`, `png`, `doc` or `docx`, in small letters.
- Success `201`: `servicePackage`, in the same shape as an item of `GET /service-packages`. The files keep the order in which they were sent.
- Common errors:
  - `400` with `Service package name must be a string.`
  - `400` with `Service package name is required.` or `Service package name must be 80 characters or fewer.`
  - `400` with `Service package name must not contain control characters.`
  - `400` with a message naming `serviceCategoryId` or `serviceGradeId` when that id is missing, blank or contains control characters
  - `400` with `vendorPrice must be from 0 to 99999999.99, with up to 2 decimal places.`, also when it is missing or isn't a string. `customerPrice` has the same message.
  - `400` with `comments must be a string.`, `comments must be 500 characters or fewer.` or `comments must not contain control characters.`
  - `400` with a message such as `addFiles must be an array.` or `addFiles[0] must be an object.`
  - `400` with `gcsPath is invalid.` when a path doesn't have the form above
  - `400` with `Attachments must be PDF, JPG, PNG, DOC or DOCX files.` when a path has another extension
  - `400` with `originalName must be a string.`, `originalName is required.` or `originalName must not contain control characters.`
  - `400` with `sizeInBytes must be a non-negative integer.`, `An attachment is empty.` or `Each attachment must be 10 MB or smaller.`
  - `400` with `A service package can have at most 10 attachments.`
  - `400` with `This service category is disabled. Choose another.` or `This service grade is disabled. Choose another.`
  - `400` with `This service grade isn't in this service category.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Service category not found.` or `Service grade not found.`
  - `409` with `A service package with this name already exists in this service category.` Disabled packages count too. Names that differ only in capitals, in how an accent is encoded, or in zero-width spaces count as the same.
  - `409` with `This service category and grade already have a service package.` Disabled packages count too.
  - `409` with `A file with that gcsPath already exists.`

### PUT /service-packages/{id}

Changes a package's details, and adds and removes files. Everything is saved together or not at all. A field that is left out keeps its value, so two requests that change different fields both take effect. The switch stays as it is.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body: the fields of `POST /service-packages`, all optional, and `removeFileIds`, an optional list of the ids of files to remove. Files that aren't listed stay as they are.
- The same request can be sent again: a path that the package already has is not added a second time, and an id in `removeFileIds` that no longer exists is ignored.
- The stored file of each removed file is deleted once the package is saved. The answer is `200` also when the storage fails then. An app that also sends `POST /stored-files/deletions` for it gets `204`, as for any file that is already gone.
- A package keeps a category or grade that has been disabled, until it moves to another. It can't move while an event uses it.
- Success `200`: `servicePackage`, in the same shape as an item of `GET /service-packages`. Added files follow the ones that are there.
- A name, category or grade that is sent is checked together with the ones that stay.
- Common errors: the same as for `POST /service-packages`, but none for a field that is left out, and apart from these:
  - `400` with `servicePackageId must not contain control characters.`
  - `400` with a message such as `removeFileIds must be an array.` or `removeFileIds[0] is required.`
  - `404` with `Service package not found.`
  - `404` with `Attachment not found.` when a file in `removeFileIds` isn't one of this package
  - `409`, not `400`, with `This service category is disabled. Choose another.` or `This service grade is disabled. Choose another.` when the package would move to a disabled one. A grade can stay the same and still be disabled in the new category.
  - `409` with `This package is used by an event. Add a new package instead.` when the package would move to another category or grade

### PATCH /service-packages/{id}

Enables or disables a service package, and changes nothing else. It works also while its category or grade is disabled.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "enabled": false
}
```

- Success `200`: `servicePackage`, in the same shape as an item of `GET /service-packages`
- Common errors:
  - `400` with `enabled must be a boolean.`
  - `400` with `servicePackageId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Service package not found.`

## Role Assignments

Only an Admin can use these endpoints. Admin, Manager and Viewer are staff roles. A Vendor always has a service category: someone holds the Vendor role while they have at least one vendor assignment, and has one for each category.

Each change is saved completely or not at all, together with an audit record for every role or category it adds or removes. It applies to the person's existing tokens from their next request.

### GET /role-assignments

Lists the people in every role. It isn't paginated.

- Auth: bearer access token required
- Request: no query params or body
- Success `200`:

```json
{
  "roles": [
    {
      "role": "ADMIN",
      "userCount": 1,
      "users": [
        {
          "id": "uuid",
          "name": "Asha Nair",
          "phoneNumber": "9876543210",
          "emailAddress": null
        }
      ]
    },
    {
      "role": "MANAGER",
      "userCount": 0,
      "users": []
    },
    {
      "role": "VENDOR",
      "userCount": 1,
      "assignments": [
        {
          "id": "uuid",
          "user": {
            "id": "uuid",
            "name": "Satish Rao",
            "phoneNumber": "9876543211",
            "emailAddress": null
          },
          "serviceCategory": {
            "id": "uuid",
            "name": "Lighting",
            "enabled": true
          }
        }
      ]
    },
    {
      "role": "VIEWER",
      "userCount": 0,
      "users": []
    }
  ]
}
```

- All four roles are always present, in this order.
- People are sorted by name, ignoring capitals. One person's vendor assignments are sorted by category name.
- `userCount` counts people, so a Vendor with two categories counts once.
- A category that was disabled after it was assigned is still listed, with `enabled: false`.
- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin

### POST /role-assignments/staff

Gives one staff role to 1 to 100 people. People who already hold it stay as they are, and a repeated id counts as one person.

- Auth: bearer access token required
- Request body:

```json
{
  "role": "MANAGER",
  "userIds": ["uuid"]
}
```

- `role` is `ADMIN`, `MANAGER` or `VIEWER`.
- Success `200`: every role assignment, as in `GET /role-assignments`
- Common errors:
  - `400` with `role must be ADMIN, MANAGER or VIEWER.`
  - `400` with `userIds must be an array.` or `Select between 1 and 100 users.`
  - `400` with `userId must be a string.`, `userId is required.` or `userId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `One of the selected users no longer exists.` Nobody is assigned.

### DELETE /role-assignments/staff/{role}/{userId}

Removes one staff role from one person. The account and its other roles stay. Admins can remove their own Admin role while another Admin remains.

- Auth: bearer access token required
- Path params:
  - `role: ADMIN | MANAGER | VIEWER`
  - `userId: string`
- Success `204`: no response body
- Common errors:
  - `400` with `role must be ADMIN, MANAGER or VIEWER.`
  - `400` with `userId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `Role assignment not found.` when the person doesn't hold the role
  - `409` with `At least one Admin is required.`

### POST /role-assignments/vendors

Assigns 1 to 100 pairs of a person and a service category. Pairs that already exist stay as they are, even if the category is disabled, and a repeated pair counts as one.

- Auth: bearer access token required
- Request body:

```json
{
  "assignments": [
    {
      "userId": "uuid",
      "serviceCategoryId": "uuid"
    }
  ]
}
```

- Success `200`: every role assignment, as in `GET /role-assignments`
- Common errors, none of which assigns anybody:
  - `400` with `Select a service category for every Vendor.`
  - `400` with `assignments must be an array.`, `Select between 1 and 100 Vendor assignments.` or `assignment must be an object.`
  - `400` with `userId must be a string.`, `userId is required.` or `userId must not contain control characters.`
  - `400` with `serviceCategoryId must be a string.` or `serviceCategoryId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `One of the selected users no longer exists.` or `Service category not found.`
  - `409` with `This service category is disabled. Choose another.`

### PATCH /role-assignments/vendors/{id}

Changes the service category of one vendor assignment, which keeps its id. Sending its current category changes nothing, even if that category is disabled.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "serviceCategoryId": "uuid"
}
```

- Success `200`: every role assignment, as in `GET /role-assignments`
- Common errors:
  - `400` with `Select a service category for every Vendor.`
  - `400` with `serviceCategoryId must be a string.` or `serviceCategoryId must not contain control characters.`
  - `400` with `vendorAssignmentId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `Role assignment not found.` or `Service category not found.`
  - `409` with `This service category is disabled. Choose another.`
  - `409` with `This user is already assigned to that service category.`

### DELETE /role-assignments/vendors/{id}

Removes one vendor assignment. Removing someone's last one removes their Vendor role. The account and its other roles stay.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `vendorAssignmentId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user isn't an Admin
  - `404` with `Role assignment not found.`

## Event Statuses

### GET /event-statuses

Lists enabled and disabled event statuses using cursor pagination. `nextTypes` holds the types to which an event with that status may move. `needsNextFollowup` says whether an event with that status needs a next followup:

| Type of the event's status | `nextTypes` | `needsNextFollowup` |
|---|---|---|
| `PURSUIT` | `CONFIRMED`, `CLOSED_LOST` | `true` |
| `CONFIRMED` | `CANCELLED`, `CLOSED` | `true` |
| `CLOSED` | none | `false` |
| `CANCELLED` | `CONFIRMED` | `false` |
| `CLOSED_LOST` | `PURSUIT` | `false` |

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "eventStatuses": [
    {
      "id": "uuid",
      "name": "Booked",
      "type": "CONFIRMED",
      "enabled": true,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "nextTypes": ["CANCELLED", "CLOSED"],
      "needsNextFollowup": true
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### PATCH /event-statuses

Adds, renames, enables and disables event statuses. Every change in the request is saved, or none is. An event status can't be deleted, and its type can't change.

- Auth: bearer access token required
- Request body:

```json
{
  "add": [
    {
      "type": "PURSUIT",
      "name": "Follow-up",
      "enabled": true
    }
  ],
  "update": [
    {
      "id": "uuid",
      "name": "Date booked",
      "enabled": false
    }
  ]
}
```

- `add` and `update` may each be empty or left out, but one of them needs an item. Together they hold at most 100.
- In `add`, `enabled` is optional and defaults to `true`.
- In `update`, send `name`, `enabled` or both. A field that is left out keeps its value.
- Names are checked against the result of the whole request, so two statuses can swap names.
- Success `200`: every event status, without pagination, sorted by type in the order of `EventStatusType`, then oldest first. Added statuses keep the order in which they were sent.

```json
{
  "eventStatuses": [
    {
      "id": "uuid",
      "name": "Follow-up",
      "type": "PURSUIT",
      "enabled": true,
      "createdAt": "2026-04-12T10:05:00.000Z",
      "updatedAt": "2026-04-12T10:05:00.000Z",
      "nextTypes": ["CONFIRMED", "CLOSED_LOST"],
      "needsNextFollowup": true
    },
    {
      "id": "uuid",
      "name": "Date booked",
      "type": "CONFIRMED",
      "enabled": false,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:05:00.000Z",
      "nextTypes": ["CANCELLED", "CLOSED"],
      "needsNextFollowup": true
    }
  ]
}
```

- Common errors:
  - `400` with `At least one change must be provided.` or `At most 100 changes can be saved at once.`
  - `400` with `add must be an array.` or `add[0] must be an object.`, and the same for `update`
  - `400` with `type must be one of PURSUIT, CONFIRMED, CLOSED, CANCELLED, CLOSED_LOST.`
  - `400` with `Event status name must be a string.`
  - `400` with `Event status name is required.` or `Event status name must be 80 characters or fewer.`
  - `400` with `Event status name must not contain control characters.`
  - `400` with `enabled must be a boolean.`
  - `400` with `At least one of name or enabled must be provided.`
  - `400` with `An event status can't change its type.` when an item in `update` has a `type`
  - `400` with `Each event status can be changed only once.`
  - `400` with a message naming `eventStatusId` when an `id` in `update` is missing, blank or contains control characters
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Event status not found.`
  - `409` with a message such as `"Booked" already exists under Confirmed.` Names are unique within a type, counting disabled statuses. Names that differ only in capitals, in how an accent is encoded, or in zero-width spaces count as the same.
  - `409` with `Keep at least one Pursuit status enabled, so new events can be created.`

## Event Base Types

An event base type holds the default start time and length of the events whose types belong to it. Base types can't be deleted or renamed, only disabled. Disabling one leaves its event types and their events unchanged.

### GET /event-base-types

Lists every base type, enabled or disabled, oldest first and without pagination.

- Auth: bearer access token required
- Success `200`:

```json
{
  "eventBaseTypes": [
    {
      "id": "uuid",
      "name": "Marriage",
      "enabled": true,
      "defaultStartTime": "08:00:00",
      "defaultDurationInMinutes": 240,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ]
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /event-base-types

Creates an enabled base type. Every field is required.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Housewarming",
  "defaultStartTime": "06:30:00",
  "defaultDurationInMinutes": 90
}
```

- Success `201`:

```json
{
  "eventBaseType": {
    "id": "uuid",
    "name": "Housewarming",
    "enabled": true,
    "defaultStartTime": "06:30:00",
    "defaultDurationInMinutes": 90,
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` with `Event base type name must be a string.`
  - `400` with `Event base type name is required.` or `Event base type name must be 80 characters or fewer.`
  - `400` with `Event base type name must not contain control characters.`
  - `400` with `defaultStartTime must be a string.`, `defaultStartTime is required.` or `defaultStartTime must be a valid time of day in HH:mm or HH:mm:ss format.`
  - `400` with `defaultDurationInMinutes must be a whole number from 1 to 59940.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `409` with `An Event Base Type with this name already exists. Please enter a different name.` Disabled base types count too. Names that differ only in capitals, in outer spaces, in how an accent is encoded, or in zero-width spaces count as the same.

### PATCH /event-base-types

Changes the start times and lengths of base types, and enables or disables them. Every change in the request is saved, or none is.

- Auth: bearer access token required
- Request body:

```json
{
  "update": [
    {
      "id": "uuid",
      "defaultStartTime": "18:30:00",
      "defaultDurationInMinutes": 180,
      "enabled": false
    }
  ]
}
```

- `update` holds 1 to 100 items. Each needs `defaultStartTime`, `defaultDurationInMinutes` or `enabled`. A field that is left out keeps its value.
- Success `200`: every base type, in the same shape and order as `GET /event-base-types`.
- Common errors:
  - `400` with `At least one change must be provided.` or `At most 100 changes can be saved at once.`
  - `400` with `update must be an array.` or `update[0] must be an object.`
  - `400` with `An event base type can't be renamed.` when an item has a `name`
  - `400` with `At least one of defaultStartTime, defaultDurationInMinutes or enabled must be provided.`
  - `400` invalid `defaultStartTime` or `defaultDurationInMinutes`, with the same messages as `POST /event-base-types`
  - `400` with `enabled must be a boolean.`
  - `400` with `Each event base type can be changed only once.`
  - `400` with a message naming `eventBaseTypeId` when an `id` is missing, blank or contains control characters
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Event base type not found.`

## Event Types

Each event type belongs to an event base type, which holds its default start time and length. Event types can't be deleted, only disabled, so existing events keep theirs. `position` is the place in the list, counted from 1, without gaps or repeats.

`color` is an `EventTypeColor` and never `null`. Only an Admin can choose it, and several event types can have the same one. An event type that nobody chose a colour for has the one that the fewest event types had, and of those the first in the order of `EventTypeColor`. It keeps that colour until an Admin changes it.

### GET /event-types

Lists every event type, enabled or disabled, in the order that staff chose and without pagination.

- Auth: bearer access token required
- Success `200`:

```json
{
  "eventTypes": [
    {
      "id": "uuid",
      "name": "Hindu Marriage",
      "enabled": true,
      "color": "PINK",
      "position": 1,
      "eventBaseType": {
        "id": "uuid",
        "name": "Marriage",
        "enabled": true,
        "defaultStartTime": "08:00:00",
        "defaultDurationInMinutes": 240,
        "createdAt": "2026-04-12T10:00:00.000Z",
        "updatedAt": "2026-04-12T10:00:00.000Z"
      },
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ]
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /event-types

Creates an enabled event type at the end of the list. `name` and `eventBaseTypeId` are required. `color` can be left out, and then the event type gets the colour that the fewest event types have, counting disabled ones. Only an Admin can send a `color`.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Conference",
  "eventBaseTypeId": "uuid",
  "color": "OLIVE"
}
```

- Success `201`:

```json
{
  "eventType": {
    "id": "uuid",
    "name": "Conference",
    "enabled": true,
    "color": "OLIVE",
    "position": 2,
    "eventBaseType": {
      "id": "uuid",
      "name": "Corporate Event",
      "enabled": true,
      "defaultStartTime": "08:00:00",
      "defaultDurationInMinutes": 240,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    },
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` with `Event type name must be a string.`
  - `400` with `Event type name is required.` or `Event type name must be 80 characters or fewer.`
  - `400` with `Event type name must not contain control characters.`
  - `400` with `eventBaseTypeId is required.`, `eventBaseTypeId must be a string.` or `eventBaseTypeId must not contain control characters.`
  - `400` with `color must be one of PINK, DARK_TEAL, LIGHT_BLUE, DARK_RED, OLIVE, STEEL_BLUE, ROYAL_BLUE, DARK_PURPLE, MAUVE, GREEN, ORANGE, VIOLET.`, also for `null`
  - `400` with `This event base type is disabled. Choose another.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action, or with `Only an Admin can choose the colour of an event type.`
  - `404` with `Event base type not found.`
  - `409` with `An Event Type with this name already exists. Please enter a different name.` Names are unique across all base types, counting disabled event types. Names that differ only in capitals, in outer spaces, in how an accent is encoded, or in zero-width spaces count as the same.

### PATCH /event-types

Puts event types in a new order, and enables or disables them. Every change in the request is saved, or none is.

- Auth: bearer access token required
- Request body:

```json
{
  "order": ["uuid", "uuid"],
  "update": [
    { "id": "uuid", "enabled": false }
  ]
}
```

- `order` and `update` may each be empty or left out, but one of them needs an item.
- `order` holds ids in their new order. Event types that aren't listed follow after these, in their present order.
- Disabling an event type keeps its place.
- Success `200`: every event type, in the same shape and order as `GET /event-types`.
- Common errors:
  - `400` with `At least one change must be provided.`
  - `400` with `order must be an array.` or `update must be an array.`
  - `400` with a message naming `order[0]` when an id in `order` isn't a string, is blank or contains control characters
  - `400` with `update[0] must be an object.`
  - `400` with a message naming `eventTypeId` when an `id` in `update` is missing, blank or contains control characters
  - `400` with `enabled must be a boolean.`
  - `400` with `Each event type can be changed only once.` when an id appears twice in the same list
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Event type not found.`

### PUT /event-types/{id}

Changes the name, the base type and the colour of an event type. A field that is left out keeps its value, so two requests that change different fields both take effect. Its place in the list, and whether it is enabled, stay the same.

Only an Admin can change the colour. Anyone who can change event types can send the colour that the event type already has.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Workshop",
  "eventBaseTypeId": "uuid",
  "color": "ORANGE"
}
```

- Success `200`:

```json
{
  "eventType": {
    "id": "uuid",
    "name": "Workshop",
    "enabled": true,
    "color": "ORANGE",
    "position": 2,
    "eventBaseType": {
      "id": "uuid",
      "name": "Corporate Event",
      "enabled": true,
      "defaultStartTime": "08:00:00",
      "defaultDurationInMinutes": 240,
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    },
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z"
  }
}
```

- Common errors:
  - `400` with `Event type name must be a string.`
  - `400` with `Event type name is required.` or `Event type name must be 80 characters or fewer.`
  - `400` with `Event type name must not contain control characters.`
  - `400` with `eventBaseTypeId is required.`, `eventBaseTypeId must be a string.` or `eventBaseTypeId must not contain control characters.`
  - `400` with `color must be one of PINK, DARK_TEAL, LIGHT_BLUE, DARK_RED, OLIVE, STEEL_BLUE, ROYAL_BLUE, DARK_PURPLE, MAUVE, GREEN, ORANGE, VIOLET.`, also for `null`
  - `400` with `eventTypeId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action, or with `Only an Admin can choose the colour of an event type.`
  - `404` with `Event type not found.` or `Event base type not found.`
  - `409` with `An Event Type with this name already exists. Please enter a different name.` Names are unique across all base types, counting disabled event types. Names that differ only in capitals, in outer spaces, in how an accent is encoded, or in zero-width spaces count as the same.
  - `409` with `This event base type is disabled. Choose another.` when the event type would move to a disabled base type. It can keep the one it has.

## Event Match Window

How long before or after a call a completed event may start and still be suggested for that call. There is one value for everyone, `THREE_MONTHS` at first.

### GET /event-match-window

- Auth: bearer access token required
- Success `200`:

```json
{
  "eventMatchWindow": {
    "window": "THREE_MONTHS",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### PUT /event-match-window

Changes the window for everyone. The last change wins.

- Auth: bearer access token required
- Request body:

```json
{
  "window": "SIX_MONTHS"
}
```

- Success `200`: the window after the change, in the same shape as `GET /event-match-window`.
- Common errors:
  - `400` with `window must be one of ONE_WEEK, TWO_WEEKS, ONE_MONTH, THREE_MONTHS, SIX_MONTHS, ONE_YEAR.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

## Service Providers

`serviceCategoryIds` holds the [service categories](#service-categories) that a provider works in, sorted ascending by id. A provider keeps a category that is disabled later, but can't be given a disabled one. The categories don't limit the events that a provider can be linked to.

### GET /service-providers

Lists service providers using cursor pagination.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "serviceProviders": [
    {
      "id": "uuid",
      "name": "Acme Services",
      "phoneNumber": "+91 98765 43210",
      "email": "contact@acme.com",
      "commissionRate": 22.5,
      "serviceCategoryIds": ["uuid"],
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /service-providers

Creates a service provider. Email addresses are normalized to lowercase, blank optional strings become `null`, and `commissionRate` accepts any numeric percentage from `0` to `100` inclusive. Omitted `serviceCategoryIds` becomes an empty array, and duplicate ids are deduplicated.

- Auth: bearer access token required
- Request body:

```json
{
  "name": "Acme Services",
  "phoneNumber": "+91 98765 43210",
  "email": "contact@acme.com",
  "commissionRate": 12.5,
  "serviceCategoryIds": ["uuid"]
}
```

- Success `201`:

```json
{
  "serviceProvider": {
    "id": "uuid",
    "name": "Acme Services",
    "phoneNumber": "+91 98765 43210",
    "email": "contact@acme.com",
    "commissionRate": 12.5,
    "serviceCategoryIds": ["uuid"],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid `name`, `phoneNumber`, `email`, or `commissionRate`
  - `400` with `serviceCategoryIds must be an array.`, or with a message naming `serviceCategoryIds[0]`, for example, when that id is invalid
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Service category not found.`
  - `409` duplicate `name` or `email`
  - `409` with a message such as `The service category Lighting is disabled. Choose another.`

### PUT /service-providers/{id}

Changes a service provider. A field that is left out keeps its value, so two requests that change different fields both take effect. `phoneNumber` and `email` are cleared with `null` or a blank string. `serviceCategoryIds` replaces all categories of the provider.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "name": "Updated Services",
  "phoneNumber": null,
  "email": "new@example.com",
  "commissionRate": 17.5,
  "serviceCategoryIds": ["uuid"]
}
```

- Success `200`:

```json
{
  "serviceProvider": {
    "id": "uuid",
    "name": "Updated Services",
    "phoneNumber": null,
    "email": "new@example.com",
    "commissionRate": 17.5,
    "serviceCategoryIds": ["uuid"],
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z"
  }
}
```

- Common errors:
  - `400` invalid `name`, `phoneNumber`, `email`, or `commissionRate`. `name` and `commissionRate` can't be `null`.
  - `400` with `serviceCategoryIds must be an array.`, or with a message naming `serviceCategoryIds[0]`, for example, when that id is invalid
  - `400` with `serviceProviderId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` service provider not found
  - `404` with `Service category not found.`
  - `409` duplicate `name` or `email`
  - `409` with a message such as `The service category Lighting is disabled. Choose another.` when the provider doesn't have that category yet

### DELETE /service-providers/{id}

Deletes a service provider by id. The request is rejected if any `Service` rows still reference the provider. Its categories go with it.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `serviceProviderId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` service provider not found
  - `409` `Cannot delete service provider while services reference it.`

## Files

### POST /files

Creates a file directly linked to an event booking. This is the only file-create flow that requires `eventBookingId`. Existing file usage in call records, payments, and voice notes is unchanged. The files of a service package are saved with the package.

The same request can be sent again: a path that is already registered for the same event answers `200` with the file that is there, and changes nothing in it, also when `extension` or `originalName` is different.

A document that was removed from this event with [PATCH /event-bookings/{id}](#patch-event-bookingsid) comes back when its path is registered again. So does one that was deleted with `POST /stored-files/deletions`. It keeps its `id`, takes the new `originalName`, is listed again and can be the proof of a payment. For that the file must be stored, so upload it again first. It gets the label `restoredAt`, and a deletion that still belongs to the removal then leaves it alone.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "documents/uuid/pdfs/booking-notes.pdf",
  "extension": "pdf",
  "originalName": "booking-notes.pdf",
  "eventBookingId": "uuid"
}
```

- `gcsPath` must lie in the folder of the event in the body: it starts with `documents/{eventBookingId}/`. A voice note is saved with its interaction, so its path isn't taken here.
- Success `201`:

```json
{
  "file": {
    "id": "uuid",
    "gcsPath": "documents/uuid/pdfs/booking-notes.pdf",
    "extension": "pdf",
    "originalName": "booking-notes.pdf",
    "eventBookingId": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z"
  }
}
```

- Success `200`: the path was already registered for this event, or its document was removed and is back. `file` is the existing one, in the same shape.
- Common errors:
  - `400` invalid or missing `gcsPath`, `extension`, or `eventBookingId`
  - `400` with `This file isn't a document of this event.` for a path outside the event's folder, and for a voice note
  - `400` with `This file can't be changed.` for a call recording
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced event booking not found
  - `404` with `This file isn't stored any more. Upload it again.` when the document was removed and its file is gone
  - `409` with `A file with that gcsPath already exists.` when the path belongs to another event, a service package or no event, or is the file of a call recording or a voice note
  - `502` with `File storage could not be reached.`, only for a document that was removed

## Stored Files

The recordings, documents and voice notes themselves, which are reached by their path in the file storage. An Admin, a Manager and a Viewer can read them. An Admin and a Manager can also upload, bind and delete them, except call recordings.

A path starts with `call-recordings/incoming/`, `call-recordings/outgoing/`, `documents/` or `walk-ins/`. It has at most 1,024 bytes, no control characters, and no part that is empty, `.` or `..`. A path always travels in the request body, so reading or deleting one file is a `POST` too.

`contentType` is `null` when the storage doesn't know it. `labels` holds the texts that were stored with the file, such as `originalName`. In `GET /stored-files`, `originalName` is the name in the file's record if it has one, which [PATCH /event-bookings/{id}](#patch-event-bookingsid) can change. `POST /stored-files/details` always gives the name of the upload.

### GET /stored-files

Lists the files of an event, sorted by `createdAt` descending and without pagination. An event without files has an empty list. A file whose label `state` is `draft` is listed once its event was saved with it, and a document that was removed from its event isn't listed.

- Auth: bearer access token required
- Query params:
  - `eventBookingId: string` — 1 to 128 letters, digits, `_` or `-`
  - `kind: documents | voice-notes` — `documents` are the files under `documents/{eventBookingId}/`, except voice notes. `voice-notes` are the files under `walk-ins/{eventBookingId}/` and `documents/{eventBookingId}/voice-notes/`.
- Success `200`:

```json
{
  "files": [
    {
      "gcsPath": "documents/uuid/pdfs/menu.pdf",
      "sizeInBytes": 48213,
      "contentType": "application/pdf",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "labels": {
        "originalName": "Menu.pdf"
      }
    }
  ]
}
```

- Common errors:
  - `400` with `eventBookingId is invalid.` or `kind must be documents or voice-notes.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `502` with `File storage could not be reached.`

### POST /stored-files/details

Describes one file.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "documents/uuid/pdfs/menu.pdf"
}
```

- Success `200`, where `file` is `null` when the file isn't there:

```json
{
  "file": {
    "gcsPath": "documents/uuid/pdfs/menu.pdf",
    "sizeInBytes": 48213,
    "contentType": "application/pdf",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "labels": {
      "originalName": "Menu.pdf"
    }
  }
}
```

- Common errors:
  - `400` with `gcsPath is invalid.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `502` with `File storage could not be reached.`

### POST /stored-files/links

Creates a link that opens one file, without a bearer token, for 10 minutes.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "documents/uuid/pdfs/menu.pdf"
}
```

- Success `200`, where `link` is `null` when the file isn't there:

```json
{
  "link": {
    "url": "https://storage.googleapis.com/...",
    "expiresAt": "2026-04-12T10:10:00.000Z"
  }
}
```

- Common errors:
  - `400` with `gcsPath is invalid.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `502` with `File storage could not be reached.`

### POST /stored-files/uploads

Creates a link that stores one file for 15 minutes. Send the whole file to `url` with `PUT` and exactly the returned `headers`, without a bearer token. The file replaces the one that is at the path now, so an upload can be tried again, but not one that is stored there, or whose labels change, after this answer. Storage then answers `412`.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "documents/uuid/pdfs/menu.pdf",
  "sizeInBytes": 48213,
  "labels": {
    "eventBookingId": "uuid",
    "originalName": "Menu.pdf",
    "documentKind": "document"
  }
}
```

- `gcsPath` is one of these, where `{id}` and `{key}` are 1 to 128 letters, digits, `_` or `-`, and `{ext}` is 1 to 15 small letters or digits:
  - `documents/{id}/{folder}/{key}.{ext}`, where `{folder}` is `pdfs`, `images`, `files`, `service-invoices`, `payment-proofs` or `voice-notes`
  - `walk-ins/{id}/{key}.{ext}`
  - the path of a service package file, as in `POST /service-packages`
- `sizeInBytes` is the exact size, from 1 byte to 100 MB. A service package file has at most 10 MB.
- `labels` can have `eventBookingId`, `originalName`, `documentKind`, `serviceId`, `serviceProviderId`, `interactionType`, `operationId`, `ownerUserId`, `source` and `state`. Each is a text of at most 500 characters and is stored exactly as sent. As base64 of their JSON text they have at most 6,000 bytes together. `eventBookingId` must be the event in `gcsPath`, and is left out for a service package file. `state` can only be `draft`, for a document that is uploaded before its event is saved with it.
- The extension decides the content type. One that isn't known gets `application/octet-stream`.
- Success `201`:

```json
{
  "upload": {
    "url": "https://storage.googleapis.com/...",
    "headers": {
      "content-type": "application/pdf",
      "cache-control": "private, no-store",
      "x-goog-content-length-range": "48213,48213",
      "x-goog-if-generation-match": "0",
      "x-goog-meta-vedika": "eyJldmVudEJvb2tpbmdJZCI6..."
    },
    "expiresAt": "2026-04-12T10:15:00.000Z"
  }
}
```

- When a file is at the path now, `x-goog-if-generation-match` has its generation, and `headers` also has `x-goog-if-metageneration-match`.
- Common errors:
  - `400` with `gcsPath is invalid.`, or with `This file can't be changed.` for a call recording
  - `400` with `sizeInBytes must be a non-negative integer.`, `The file is empty.` or `The file is too large.`
  - `400` for a service package file, with `Attachments must be PDF, JPG, PNG, DOC or DOCX files.`, `An attachment is empty.` or `Each attachment must be 10 MB or smaller.`
  - `400` with `labels must be an object.`, `labels has an unknown name.`, `labels are too long.`, `state must be draft.` or `eventBookingId must be the event in gcsPath.`
  - `400` with the name of the label and `must be a string.` or `must be 500 characters or fewer.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `409` with `The voice note belongs to another recording.` when the file at the path already has the label `interactionId` or `voiceNoteId`
  - `502` with `File storage could not be reached.`

### POST /stored-files/voice-note-bindings

Marks a stored voice note as the one of its interaction. It adds the labels `interactionId` and `voiceNoteId` and keeps the others. The same request can be sent again.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "walk-ins/uuid/operation-id.m4a",
  "eventBookingId": "uuid",
  "operationId": "operation-id",
  "interactionId": "uuid",
  "voiceNoteId": "uuid"
}
```

- `gcsPath` is `walk-ins/{eventBookingId}/{operationId}.{ext}` or `documents/{eventBookingId}/voice-notes/{operationId}.{ext}`. The file must have the same `eventBookingId` and `operationId` as labels, and `documentKind` must be `voice-note`.
- Success `200`:

```json
{
  "file": {
    "gcsPath": "walk-ins/uuid/operation-id.m4a",
    "sizeInBytes": 48213,
    "contentType": "audio/mp4",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "labels": {
      "eventBookingId": "uuid",
      "documentKind": "voice-note",
      "operationId": "operation-id",
      "interactionId": "uuid",
      "voiceNoteId": "uuid"
    }
  }
}
```

- Common errors:
  - `400` with `gcsPath is invalid.`, or with `This file can't be changed.` for a call recording
  - `400` missing or invalid `eventBookingId`, `operationId`, `interactionId` or `voiceNoteId`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `409` with `The voice note belongs to another recording.` when it has another binding, isn't the voice note of this operation, isn't there, or kept changing while it was bound
  - `502` with `File storage could not be reached.`

### POST /stored-files/deletions

Deletes one file.

- Auth: bearer access token required
- Request body:

```json
{
  "gcsPath": "documents/uuid/pdfs/menu.pdf",
  "onlyIfUnsaved": true
}
```

- `onlyIfUnsaved` is optional and is for cleaning up uploads that were never saved. With `true` the file is deleted only when its path has no file record. A path gets one when it is registered with `POST /files` or saved with an event, an interaction or a service package, and a document that was removed from its event keeps it. Older documents can be listed without a record, so send the field only for uploads of your own.
- Without `onlyIfUnsaved`, or with `false`, a file of a service package and the voice note of an interaction can't be deleted while they are in use. Save the change that lets go of it first. A document of an event can be deleted. It then counts as removed, so it isn't listed and can't become the proof of a payment, also when the storage fails. The same request can be sent again. A document that is registered again with `POST /files` before its file is deleted stays.
- The proof of a payment that wasn't removed is kept with its record, and the answer is `204`. So an app that replaces a proof registers the new file and then deletes the old one without an error, and both are listed.
- A path that was deleted with `onlyIfUnsaved` counts as removed, so a later request can't save it: `PATCH /event-bookings/{id}` answers `409` with the code `DOCUMENT_REMOVED`. Upload the file again with another path.
- When the storage fails with `onlyIfUnsaved`, the path can already count as removed. The same request then answers `204` and leaves the file, which isn't listed.
- Success `204`: no response body, also when the file was already gone, or was kept: as the proof of a payment, because of `onlyIfUnsaved`, or because it was registered or uploaded again in the meantime
- Common errors:
  - `400` with `gcsPath is invalid.`, or with `This file can't be changed.` for a call recording
  - `400` with `onlyIfUnsaved must be a boolean.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `409` with `This file is an attachment of a service package, so it can't be deleted.` or `This file is the voice note of an interaction, so it can't be deleted.`
  - `502` with `File storage could not be reached.`

## Call Records

### GET /call-records

Lists imported call records using stable `occurredAt DESC, id DESC` cursor pagination. If `phoneNumber` is supplied, the API normalizes it to a canonical Indian 10-digit form and returns records whose `callerNumber` or `receiverNumber` matches. Optional `fromDate` and `toDate` filter `occurredAt` as inclusive `Asia/Kolkata` calendar dates. `customerInteractionId` and `gcsPath` are `null` when no corresponding customer interaction or recording file is associated with the call.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `phoneNumber?: string`
  - `fromDate?: YYYY-MM-DD` — inclusive occurred-at date in `Asia/Kolkata`
  - `toDate?: YYYY-MM-DD` — inclusive occurred-at date in `Asia/Kolkata`
- Success `200`:

```json
{
  "callRecords": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "occurredAt": "2026-04-12T10:00:00.000Z",
      "callerNumber": "9876543210",
      "receiverNumber": "9123456780",
      "fileId": "uuid",
      "customerInteractionId": "uuid",
      "gcsPath": "call-recordings/incoming/2026/04/12/recording.mp3"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `phoneNumber`, or date filter; `fromDate` must not be later than `toDate`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### GET /call-records/{id}

Returns a call record by id. `customerInteractionId` and `gcsPath` are `null` when no corresponding customer interaction or recording file is associated with the call.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "callRecord": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "occurredAt": "2026-04-12T10:00:00.000Z",
    "callerNumber": "9876543210",
    "receiverNumber": "9123456780",
    "fileId": "uuid",
    "customerInteractionId": "uuid",
    "gcsPath": "call-recordings/incoming/2026/04/12/recording.mp3"
  }
}
```

- Common errors:
  - `400` with `callRecordId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` call record not found

### POST /call-records/sync

Synchronously imports Firebase call-recording metadata from the configured bucket's incoming and outgoing recording folders. The backend lists object metadata only; it does not download audio. For every newly imported recording, it atomically creates the file, a linked unignored `PHONE_IN` or `PHONE_OUT` customer interaction matching its folder with the same `occurredAt`, and the call record. `occurredAt` is the time in the recording's `recordedAt` label, or the time it was stored if it has no such label; a recording whose label can't be read is skipped. The label `durationMs` gives the length of the recording; without a usable one the length isn't known. `fromDate` is compared with this time. It is inclusive at midnight in `Asia/Kolkata`, cannot be in the future, and cannot be more than one calendar year ago. The response contains aggregate counts only; per-object failures are logged and counted as skipped.

- Auth: bearer access token required
- Request body:

```json
{
  "fromDate": "2026-07-01"
}
```

- Success `200`:

```json
{
  "scanned": 42,
  "created": 12,
  "alreadyImported": 28,
  "skipped": 2
}
```

- Common errors:
  - `400` invalid, future, or over-one-year-old `fromDate`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `502` Firebase Storage listing or metadata failure
  - `500` unexpected persistence failure

### POST /call-records/fetches

Copies the recordings of the last 7 days that aren't in Vedika yet from Plivo into the private file storage, and makes their calls as `POST /call-records/sync` does. Calls of these days that are in Vedika without the length of their recording get it. It never goes back further than the first day set on the server. It stops after 20 seconds. What isn't done by then, or failed, comes with the next run. Runs can overlap: each call is there once.

- Auth: bearer access token required
- Request: no body
- Success `200`:

```json
{
  "fetch": {
    "created": 3,
    "alreadyImported": 40,
    "skipped": 2,
    "failed": 0,
    "isListRead": true,
    "isComplete": true
  }
}
```

- `created` counts the new calls in Vedika, and `alreadyImported` those that were there before.
- `skipped` counts recordings that can't be a call in Vedika, such as calls with foreign numbers.
- `failed` counts recordings that the next run tries again. They don't end the run.
- `isListRead` tells whether Plivo's list of recordings was read before the time was up. When it is `false`, all counts are 0 and `isComplete` is `false`.
- `isComplete` is `false` when the time was up first.
- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `502` with `Plivo could not be reached.` when its phone numbers or its list of recordings can't be read
  - `503` with `Fetching from Plivo isn't set up.` when the server has no settings for it
  - `500` unexpected persistence failure

### POST /call-records/events/fetch-due

Does the same as `POST /call-records/fetches`, but stops after 240 seconds. Cloud Scheduler calls it.

- Auth: `Authorization: Bearer <identity token>`, with the token that Google issues to the service account of Cloud Scheduler. A user's access token returns `401`.
- Request: no body
- Success `200`: as for `POST /call-records/fetches`
- Common errors:
  - `401` missing or invalid identity token
  - `502` with `Plivo could not be reached.` when its phone numbers or its list of recordings can't be read
  - `503` with `Fetching from Plivo isn't set up.` when the server has no settings for it, or none for the identity of Cloud Scheduler
  - `500` unexpected persistence failure

## Calendar Events

### GET /calendar-events

Lists merged calendar events for a bounded date range: followups by their `dueDate` and event bookings by their `muhurat`. Followups that are done are left out unless `includeDone` is `true`.

- Auth: bearer access token required
- Query params:
  - `fromDate: string` required, `YYYY-MM-DD`
  - `toDate: string` required, `YYYY-MM-DD`
  - `includeDone?: boolean`
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "events": [
    {
      "date": "2026-04-11T09:30:00.000Z",
      "type": "event_booking",
      "objectId": "uuid"
    },
    {
      "date": "2026-04-12T10:00:00.000Z",
      "type": "followup",
      "objectId": "uuid"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` missing or invalid `fromDate` / `toDate`, `fromDate > toDate`, or invalid `includeDone`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

## Payments

### GET /payments

Lists payments using cursor pagination. Removed payments are left out.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `serviceId?: string`
  - `eventBookingId?: string`, for the payments of all services of that event. With `serviceId` too, both must hold.
- `kind` says whether the customer paid (`CUSTOMER`) or a commission was paid (`COMMISSION`). It is `UNSORTED` for an older payment that nobody has marked as either yet.
- `paymentProofFile` is the path and name of the proof file, or `null` when the payment has no proof. `originalName` is `null` when the file was stored without a name. Every answer that contains a payment has this field.
- Success `200`:

```json
{
  "payments": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "mode": "UPI",
      "amount": "1200.00",
      "date": "2026-04-12",
      "serviceId": "uuid",
      "paymentProofFileId": "uuid",
      "paymentProofFile": {
        "gcsPath": "documents/uuid/payment-proofs/receipt.jpg",
        "originalName": "receipt.jpg"
      },
      "kind": "CUSTOMER"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /payments

Creates a payment linked to a service, and adds its amount to one of that service's totals: `customerPaidAmount` for a `CUSTOMER` payment, `commissionPaidAmount` for a `COMMISSION`. An empty total counts as 0. Both are saved together or not at all.

- Auth: bearer access token required
- `kind` is `CUSTOMER` or `COMMISSION`.
- `requestId` is an id that the caller chooses for this payment: 8 to 100 letters, digits or hyphens. Send the same one when trying again. If it has already been used, for any service, the answer is `201` with the payment that is stored, and nothing changes. If that payment was removed, the answer is `409`.
- `amount` is at most `99999999.99`.
- `paymentProofFileId` is optional. A file of a service package can't be a proof, and a document that was removed from its event can't either.
- Request body:

```json
{
  "mode": "BANK_TRANSFER",
  "amount": "1200.50",
  "date": "2026-04-12",
  "serviceId": "uuid",
  "paymentProofFileId": "uuid",
  "kind": "CUSTOMER",
  "requestId": "3f0c9a52-6f0e-4d0b-9d1c-2b7f5a1e8c44"
}
```

- Success `201`:

```json
{
  "payment": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "BANK_TRANSFER",
    "amount": "1200.50",
    "date": "2026-04-12",
    "serviceId": "uuid",
    "paymentProofFileId": "uuid",
    "paymentProofFile": {
      "gcsPath": "documents/uuid/payment-proofs/receipt.jpg",
      "originalName": "receipt.jpg"
    },
    "kind": "CUSTOMER"
  }
}
```

- Common errors:
  - `400` with `Update the app to record payments.` when `kind` or `requestId` is missing
  - `400` with `kind must be one of CUSTOMER, COMMISSION.`
  - `400` with `requestId must be 8 to 100 letters, digits or hyphens.`
  - `400` with `The amount is too large.` when the amount or the new total would be over `99999999.99`
  - `400` invalid mode, amount, date, or payload shape
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced service or file not found, or the file belongs to a service package or was removed
  - `409` with `This payment was removed.` when `requestId` belongs to a removed payment

### GET /payments/{id}

Returns a payment by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Common errors:
  - `400` with `paymentId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` payment not found, or removed

### PUT /payments/{id}

Replaces a payment's details. A new amount changes the matching total on its service by the difference. Both are saved together or not at all.

- Auth: bearer access token required
- Path params:
  - `id: string`
- `amount` may be left out, and then stays as it is.
- `serviceId` must be the service that the payment already belongs to. The kind can't change either: `kind` and `requestId` are ignored.
- The date, mode and proof of an `UNSORTED` payment can change, but not its amount.
- `baseUpdatedAt` is optional. It is the payment's `updatedAt` when it was read. When the payment has changed since, nothing is saved. Every save changes `updatedAt`.
- Request body:

```json
{
  "baseUpdatedAt": "2026-04-12T10:00:00.000Z",
  "mode": "CASH",
  "amount": "950.25",
  "date": "2026-04-15",
  "serviceId": "uuid",
  "paymentProofFileId": null
}
```

- Common errors:
  - `400` invalid mode, amount, date, `baseUpdatedAt`, or payload shape
  - `400` with `A payment can't move to another service.`
  - `400` with `The amount is too large.` when the amount or the new total would be over `99999999.99`
  - `400` with `paymentId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` payment, service, or file not found, the file belongs to a service package or was removed, or the payment was removed
  - `409` with the code `PAYMENT_CHANGED` and `Someone else has changed this payment. Check it and save again.`
  - `409` with `This older payment isn't marked as customer or commission yet, so its amount can't change.`
  - `409` with `This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.`

### DELETE /payments/{id}

Removes a payment that was recorded by mistake, and takes its amount off the matching total on its service. Both are saved together or not at all. The payment and its proof file stay in the database, but no endpoint returns the payment any more. It can't be brought back. An `UNSORTED` payment can't be removed.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `paymentId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` payment not found, or already removed
  - `409` with `This older payment isn't marked as customer or commission yet, so it can't be removed.`
  - `409` with `This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.`

## Services

### GET /services/{id}

Returns a service record by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "service": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "serviceProviderId": "uuid",
    "eventBookingId": "uuid",
    "contractedAmount": "12000.00",
    "customerPaidAmount": "11800.00",
    "grossCommission": "1200.00",
    "deduction": "50.00",
    "commissionPaidAmount": "1150.00"
  }
}
```

- Common errors:
  - `400` with `serviceId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` service not found

### PATCH /services/{id}

Updates one or more editable financial fields on a service. Only `contractedAmount`, `grossCommission`,
and `deduction` are accepted; omitted fields are left unchanged. `customerPaidAmount` and `commissionPaidAmount`
can't be sent: the server changes them when a payment is saved or removed.

`was` is optional. It has, for each amount that is being updated, the value that was loaded before, or `null` when it was
empty. An empty amount and an amount of 0 aren't the same. When the stored amount is neither this value nor the new one,
someone else has changed it since, and nothing is saved. So the same request can be sent again when its answer was lost.
Leave out `was`, or an amount in it, when the loaded value isn't known: that amount is then replaced without a comparison.
Payments never cause this refusal.

When an amount changes, the event's `updatedAt` changes too.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "contractedAmount": "14000.00",
  "grossCommission": "1000.50",
  "was": {
    "contractedAmount": "12000.00",
    "grossCommission": null
  }
}
```

- Success `200`:

```json
{
  "service": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "serviceProviderId": "uuid",
    "eventBookingId": "uuid",
    "contractedAmount": "14000.00",
    "customerPaidAmount": "11800.00",
    "grossCommission": "1000.50",
    "deduction": "50.00",
    "commissionPaidAmount": "1150.00"
  }
}
```

- Common errors:
  - `400` with `Only contractedAmount, grossCommission, and deduction can be updated. The server works out what was paid.`
  - `400` with `At least one of contractedAmount, grossCommission, or deduction must be provided.`
  - `400` invalid decimal strings or negative amounts
  - `400` with a message such as `contractedAmount must be at most 99999999.99.`
  - `400` with `was can only have amounts that are also being updated.`
  - `400` with `serviceId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` service not found
  - `409` with the code `SERVICE_CHANGED` and `Someone else has changed these amounts. Check them and save again.`

## Event Bookings

### GET /event-bookings

Lists event bookings using cursor pagination. Filters can be combined. `fromDate` and `toDate` find every event booking whose time includes a part of these days, by the same rule as `day` in [POST /event-bookings/search](#post-event-bookingssearch).

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `name?: string` case-insensitive customer name substring
  - `phoneNumber?: string` exact match against `phoneNumber1`, `phoneNumber2`, or `phoneNumber3`
  - `fromDate?: YYYY-MM-DD`
  - `toDate?: YYYY-MM-DD`
- Success `200`:

```json
{
  "eventBookings": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "mode": "PHONE_IN",
      "bookingStatusId": "uuid",
      "eventStatusId": "uuid",
      "eventTypeId": "uuid",
      "bookingStart": "2026-04-20T10:00:00.000Z",
      "bookingEnd": "2026-04-20T12:00:00.000Z",
      "muhurat": "2026-04-20T09:30:00.000Z",
      "customerName": "Priya Sharma",
      "phoneNumber1": "9876543210",
      "phoneNumber2": null,
      "phoneNumber3": null,
      "referredBy": "Cousin"
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `fromDate`, `toDate`, or reversed date range
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### POST /event-bookings/search

Finds event bookings by a day or by the customer's name, for tagging a call. It is a `POST` so that names don't stand in request logs, and it changes nothing.

- Auth: bearer access token of an Admin or a Manager required
- Request body, in which every field can be omitted:

```json
{
  "name": "lakshmi",
  "page": 1
}
```

- `day` is a day in `Asia/Kolkata`, as `YYYY-MM-DD`. It finds every event booking whose time includes a part of that day. One that ends at midnight isn't found on the day that starts then. One whose end isn't after its start is found on its start day. The one that starts first is first.
- `name` finds whole, partial and misspelt customer names of up to 60 characters. Every word must match a word of the customer's name, in any order. Other spellings of the same sound, such as `Laxmi` and `Lakshmi`, count as equal, and so do names with and without a space. The best match is first, then the newest. A part from the middle of a name needs 3 letters. Fewer are found only where a word begins, such as `kv` in `K V Rao`. A word can have one fault from 4 letters on, and two from 8.
- Without `day` and `name`, all event bookings are returned, the newest first.
- `page` starts at `1`, which is also the default.
- Success `200`:

```json
{
  "eventCards": [
    {
      "id": "uuid",
      "eventType": {
        "id": "uuid",
        "name": "Wedding"
      },
      "customerName": "Lakshmi Devi",
      "eventStatus": {
        "id": "uuid",
        "name": "Booked",
        "type": "CONFIRMED"
      },
      "bookingStart": "2026-04-20T10:00:00.000Z",
      "callCount": 2
    }
  ],
  "page": 1,
  "pageSize": 20,
  "total": 1
}
```

- `eventCards` have the shape of [GET /customer-interactions/{id}/event-suggestions](#get-customer-interactionsidevent-suggestions). `total` counts the matches on all pages. A page past the last one has no `eventCards`.
- Common errors:
  - `400` both `day` and `name`, a `day` that doesn't exist, a `name` that is too long or has no letter or digit, or a `page` that isn't a whole number from 1
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### GET /event-bookings/booked-services

Lists the booked events with their linked providers and the amounts of each service, using cursor pagination. An event is booked while its status has the type `CONFIRMED` or `CLOSED`, also when that status is disabled. The one with the latest `bookingStart` is first, and those with the same start are sorted by `id` descending.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
- Success `200`:

```json
{
  "eventBookings": [
    {
      "id": "uuid",
      "customerName": "Priya Sharma",
      "eventTypeId": "uuid",
      "eventStatusId": "uuid",
      "bookingStart": "2026-04-20T10:00:00.000Z",
      "bookingEnd": "2026-04-20T12:00:00.000Z",
      "serviceProviderIds": [
        "uuid"
      ],
      "services": [
        {
          "id": "uuid",
          "serviceProviderId": "uuid",
          "contractedAmount": "12000.00",
          "customerPaidAmount": "11800.00",
          "grossCommission": "1200.00",
          "deduction": "50.00",
          "commissionPaidAmount": "1150.00"
        }
      ]
    }
  ],
  "nextCursor": null
}
```

- `services` has the same fields and number format as in [GET /event-bookings/{id}](#get-event-bookingsid). An amount that isn't set is `null`.
- `nextCursor` is the `cursor` of the next page, and `null` on the last one. This list has no `pageInfo`.
- Common errors:
  - `400` invalid `limit` or `cursor`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### GET /event-bookings/{id}

Returns one event booking by id, including linked `serviceProviderIds`, backing `services`, its `nextFollowup` and its `serviceConfiguration`: the service categories that apply to the event, by name, and how they are offered.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "PHONE_IN",
    "bookingStatusId": "uuid",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": "2026-04-20T09:30:00.000Z",
    "customerName": "Priya Sharma",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": "Cousin",
    "serviceProviderIds": [
      "uuid"
    ],
    "services": [
      {
        "id": "uuid",
        "serviceProviderId": "uuid",
        "contractedAmount": "12000.00",
        "customerPaidAmount": "11800.00",
        "grossCommission": "1200.00",
        "deduction": "50.00",
        "commissionPaidAmount": "1150.00"
      }
    ],
    "serviceConfiguration": {
      "mode": "PACKAGE_DRIVEN",
      "categories": [
        {
          "serviceCategory": {
            "id": "uuid",
            "name": "Lighting",
            "enabled": true
          },
          "servicePackage": {
            "id": "uuid",
            "name": "Gold",
            "enabled": true,
            "serviceGrade": {
              "id": "uuid",
              "name": "A"
            }
          }
        }
      ]
    },
    "nextFollowup": {
      "id": "uuid",
      "number": 2,
      "dueDate": "2026-04-24",
      "ruleDate": "2026-04-23",
      "ruleDays": 3,
      "isSuggested": false
    }
  }
}
```

- `mode` is `null` until one is chosen. `servicePackage` is `null` when none is chosen, and always in the mode `ALA_CARTE`.
- `nextFollowup` is the earliest open followup of the event. Without one it is a suggestion that isn't stored, with the `id` `null` and `isSuggested` `true`: the day after the event was created, or two clear days after the last followup that is done, but never a day in the past. `ruleDate` is the day that this rule gives for the followup, also when that is in the past or another day was chosen. `ruleDays` is how many days the rule counts to get there: `1` from the day the event was created, or `3` from the last followup that is done. `number` counts the followups of the event, from 1. Days are counted in Asia/Kolkata.
- Common errors:
  - `400` with `eventBookingId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` event booking not found

### POST /event-bookings

Creates an event booking. `serviceProviderIds` can be supplied; each selected provider is linked to the booking and synced to a backing `Service` row. The response currently does not echo provider ids back. The event status must be enabled and have the type `PURSUIT`, and the event type must be enabled. The first followup is created with the event. It is due on the next day, counted in Asia/Kolkata.

- Auth: bearer access token required
- Request body:

```json
{
  "mode": "PHONE_IN",
  "bookingStatusId": "uuid",
  "eventStatusId": "uuid",
  "eventTypeId": "uuid",
  "bookingStart": "2026-04-20T10:00:00.000Z",
  "bookingEnd": "2026-04-20T12:00:00.000Z",
  "muhurat": "2026-04-20T09:30:00.000Z",
  "customerName": "Priya Sharma",
  "phoneNumber1": "9876543210",
  "phoneNumber2": null,
  "phoneNumber3": null,
  "referredBy": "Cousin",
  "serviceProviderIds": [
    "uuid"
  ]
}
```

- Success `201`:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "PHONE_IN",
    "bookingStatusId": "uuid",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": "2026-04-20T09:30:00.000Z",
    "customerName": "Priya Sharma",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": "Cousin"
  }
}
```

- Common errors:
  - `400` invalid enum values, invalid datetime strings, or missing required fields
  - `400` with `The booking end must be after the start.`
  - `400` with `New events must start with a Pursuit status.`
  - `400` with `This event status is disabled. Choose another.`
  - `400` with `This event type is disabled. Choose another.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced booking status, event status, event type, or service provider not found

### PUT /event-bookings/{id}

Replaces an event booking. This is a full update, except that the event keeps its status when `eventStatusId` is omitted. `serviceProviderIds` is required, and sending an empty array clears all linked providers. The final provider selection is also synced to backing `Service` rows: retained providers keep existing service rows, removed providers lose them, and newly added providers get new ones.

A provider that has payments on this event, or a paid total above 0, can't be taken off it, whatever the `kind` of the payments. Payments that were removed don't count: they are deleted together with the `Service` row.

An event can change only to an enabled event status whose type is in the `nextTypes` of its current one (see [GET /event-statuses](#get-event-statuses)), and only to an enabled event type. Sending the status or the event type that the event already has isn't a change: it is always accepted, and the other fields can still be changed. When a change is refused, nothing in the request is saved.

The event keeps its `serviceConfiguration`. A change to a status of the type `CONFIRMED` needs complete services, with the providers of this request: at least one service category and a service mode, and for `PACKAGE_DRIVEN` a package for each category, or for `ALA_CARTE` at least one provider. An event that already has such a status and complete services can't lose them. One without complete services can still be changed.

Only an Admin can change `bookingStart` and `bookingEnd`. Anyone who can change events can send the times that the event already has. A changed start or end must leave the end after the start.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "mode": "WALK_IN",
  "bookingStatusId": "uuid",
  "eventStatusId": "uuid",
  "eventTypeId": "uuid",
  "bookingStart": "2026-04-20T10:00:00.000Z",
  "bookingEnd": "2026-04-20T12:00:00.000Z",
  "muhurat": null,
  "customerName": "Ananya Rao",
  "phoneNumber1": "9876543210",
  "phoneNumber2": null,
  "phoneNumber3": null,
  "referredBy": null,
  "serviceProviderIds": [
    "uuid"
  ]
}
```

- Success `200`:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "mode": "WALK_IN",
    "bookingStatusId": "uuid",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": null,
    "customerName": "Ananya Rao",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": null
  }
}
```

- Common errors:
  - `400` invalid enum values, invalid datetime strings, missing required fields, or missing `serviceProviderIds`
  - `400` with `eventBookingId must not contain control characters.`
  - `400` with `The booking end must be after the start.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action, or with `Only an Admin can change the booking start and end.`
  - `404` event booking not found, or referenced related records not found
  - `409` with a message such as `An event can't move from Pursuit to Closed.`
  - `409` with `This event is closed, so its status can't change.`
  - `409` with `This event status is disabled. Choose another.`
  - `409` with `This event type is disabled. Choose another.`
  - `409` with the code `SERVICES_INCOMPLETE` when the services are incomplete, and the first of these that applies: `Choose at least one service category before booking this event.`, `Choose a service mode before booking this event.`, `Choose a package for Lighting before booking this event.` (the category's name) or `Choose at least one vendor before booking this event.`
  - `409` with a message such as `Annapurna Caterers, Star Lights can't be taken off this event, because payments are recorded for them.` when providers with payments or a paid total above 0 are missing from `serviceProviderIds`. It names all of them, in alphabetical order.

### PATCH /event-bookings/{id}

Saves all changes of an event at once: either all of them or none. What is left out stays as it is.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body, of which only `baseUpdatedAt` is required:

```json
{
  "baseUpdatedAt": "2026-04-12T10:00:00.000Z",
  "details": {
    "mode": "PHONE_IN",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": null,
    "customerName": "Priya Sharma",
    "phoneNumber1": "9876543210",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": "Cousin"
  },
  "nextFollowupDate": "2026-04-24",
  "serviceProviderIds": ["uuid"],
  "serviceConfiguration": {
    "mode": "PACKAGE_DRIVEN",
    "categories": [
      {
        "serviceCategoryId": "uuid",
        "servicePackageId": "uuid"
      }
    ]
  },
  "documents": {
    "add": [
      {
        "gcsPath": "documents/uuid/pdfs/menu.pdf",
        "originalName": "Menu.pdf"
      }
    ],
    "rename": [
      {
        "gcsPath": "documents/uuid/images/stage.jpg",
        "originalName": "Stage from the front.jpg"
      }
    ],
    "removePaths": ["documents/uuid/pdfs/old-menu.pdf"]
  }
}
```

- `baseUpdatedAt` is the event's `updatedAt` when the changes were begun. When the event has changed since, nothing is saved. Every save changes `updatedAt`, so the same request can't be saved twice.
- `details` can have any of these fields. `muhurat`, `phoneNumber2`, `phoneNumber3` and `referredBy` are cleared with `null`. The rules for the event status, the event type, the booking start and end, and complete services are those of [PUT /event-bookings/{id}](#put-event-bookingsid), and count for the event as this request leaves it.
- `nextFollowupDate` is the day of the next followup, as `YYYY-MM-DD`. Without it, an event whose status has the type `PURSUIT` or `CONFIRMED` gets the followup that `GET` suggests, unless one is open.
- `serviceProviderIds` replaces all linked providers, with the rules of `PUT /event-bookings/{id}`.
- `serviceConfiguration` replaces the service mode, which can be `null`, and all categories. A package can only be chosen in the mode `PACKAGE_DRIVEN`. Disabled categories and packages can only be kept.
- `documents` adds files that were uploaded with `POST /stored-files/uploads`, renames documents of the event, and removes others. Every path must be under `documents/{id}/`, at most `100` in each list. A removed document isn't listed any more, and its file is deleted, unless it was uploaded or registered again in the meantime. Documents to add must be PDF, JPG, JPEG, PNG, WEBP, HEIC, HEIF, DOC, DOCX, XLS or XLSX files.
- `documents.rename` gives documents a new `originalName`, which [GET /stored-files](#get-stored-files) then lists. The rules for the name are those of `documents.add`, and it must have the same file extension as the present name, in capitals or not. Without an `originalName`, the present name is the last part of `gcsPath`. A path can be renamed only once in a request, and not removed in the same one. A document that the event doesn't have any more is skipped, as it is in `removePaths`.
- Success `200`: the event booking, in the same shape as the `GET /event-bookings/{id}` response
- Common errors:
  - `400` invalid values, dates or payload shape
  - `400` with `The booking end must be after the start.`
  - `400` with `Each service category can be changed only once.` or `Packages can only be chosen in Package Driven mode.`
  - `400` with the code `PACKAGE_NOT_IN_CATEGORY` and `This service package isn't in this service category.`
  - `400` with the code `DOCUMENT_NOT_UPLOADED` and a message such as `Menu.pdf hasn't been uploaded. Add it again.`, when a document to add isn't stored
  - `400` with `Each document can be changed only once.`, when a path is in `rename` twice, or also in `removePaths`
  - `400` with a message such as `The new name of Menu.pdf must keep its file extension.`
  - `400` with `This file isn't a document of this event.` or `Vendor invoices and voice notes can't be changed here.`
  - `400` with the code `PAYMENT_PROOF` and `This file is the proof of a payment, so it can't be changed here.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action, or with `Only an Admin can change the booking start and end.`
  - `404` event booking not found, or referenced related records not found
  - `409` with the code `EVENT_CHANGED` and `Someone else has changed this event. Check it and save again.`
  - `409` with the messages of `PUT /event-bookings/{id}` for the status, the event type, the services and providers with payments
  - `409` with a message such as `The service category Lighting is disabled. Choose another.`
  - `409` with a message such as `The package Gold for Lighting is disabled. Choose another.` or `The grade of the package Gold for Lighting is disabled. Choose another package.`
  - `409` with the code `DOCUMENT_REMOVED` and a message such as `Menu.pdf was removed from this event. Add it again.`, which needs a new upload with another path
  - `502` with `File storage could not be reached.`

### PATCH /event-bookings/{id}/status

Changes only the event status. The event's other fields, linked providers, `Service` rows and payments stay as they are. The status rules are those of [PUT /event-bookings/{id}](#put-event-bookingsid).

When no followup is open, an event whose status then has the type `PURSUIT` or `CONFIRMED` gets the followup that `GET /event-bookings/{id}` suggests. `PUT /event-bookings/{id}` creates none.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "eventStatusId": "uuid"
}
```

- Success `200`: the event booking, in the same shape as the `PUT` response
- Common errors:
  - `400` missing, `null` or blank `eventStatusId`
  - `400` with `eventBookingId must not contain control characters.` or the same message for `eventStatusId`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Event booking not found.` or `Event status not found.`
  - `409` with a message such as `An event can't move from Pursuit to Closed.`
  - `409` with `This event is closed, so its status can't change.`
  - `409` with `This event status is disabled. Choose another.`
  - `409` with the code `SERVICES_INCOMPLETE` and the messages of `PUT /event-bookings/{id}` when the event's services are incomplete

### DELETE /event-bookings/{id}

Deletes an event booking by id. Linked `Service` rows and followups are deleted automatically.

An event with payments, or with a paid total above 0 on one of its services, can't be deleted. Payments that were removed don't count: they are deleted together with the `Service` row.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `eventBookingId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` event booking not found
  - `409` with `An event with payments can't be deleted.`

## Customer Interactions

A customer interaction belongs to one event booking at most:

- Some from before this rule have several. They keep them until they are taken off, and a request can send all or some of them back. None can be added.
- A new event booking is refused with `409` and the code `CALL_ALREADY_TAGGED` when the interaction has one already, and with the code `CALL_MISSED` when it is a missed call. A missed call keeps an event booking that it has already.
- An interaction with an event booking can't be ignored: `409` with the code `CALL_TAGGED`. Linking an ignored one clears `ignoredOn`, and so does taking off its last event booking.
- Linking and taking off leave the event booking's `updatedAt` as it is, so changes of a page that was loaded before are still accepted.

### GET /customer-interactions

Lists customer interactions using cursor pagination. You can filter by linked booking, ignored state, or only-unlinked records. Every customer-interaction response includes `gcsPath`, which is the GCS path of the audio file attached to its linked call record, or `null` when no such file is present. `recordingDurationMs` is the length of that recording in milliseconds, or `null` when it isn't known. It also includes `voiceNoteGcsPath`, which is the GCS path of its voice note, or `null` when it has none. `callerNumber` and `receiverNumber` are the numbers of the linked call record, or `null` when there is none.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `state?: "untagged" | "tagged" | "ignored"`
  - `fromDate?: string`
  - `toDate?: string`
  - `eventBookingId?: string`
  - `ignored?: boolean`
  - `unlinkedOnly?: boolean`
- Success `200`:

```json
{
  "customerInteractions": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "interactionType": "PHONE_IN",
      "occurredAt": "2026-04-19T11:15:00.000Z",
      "ignoredOn": null,
      "callerNumber": "9000000001",
      "receiverNumber": "9000000002",
      "gcsPath": null,
      "recordingDurationMs": null,
      "voiceNoteGcsPath": null,
      "voiceNoteId": null,
      "eventBookingIds": [
        "uuid"
      ]
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- `fromDate` and `toDate` filter `occurredAt` as inclusive `Asia/Kolkata` calendar dates.
- `state` gives one of the three lists of calls, without walk-ins. Every call is in exactly one of them:
  - `tagged` has the calls with an event booking, also when `ignoredOn` is set.
  - `ignored` has the calls without one that are ignored.
  - `untagged` has all others.
- With `state=tagged`, each call also has `events`, sorted by `bookingStart`, then `id`:

```json
"events": [
  {
    "id": "uuid",
    "customerName": "Priya Sharma",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "eventStatus": {
      "id": "uuid",
      "name": "Booked",
      "type": "CONFIRMED"
    }
  }
]
```

- Common errors:
  - `400` invalid `limit`, `cursor`, `fromDate`, `toDate`, `ignored`, `unlinkedOnly`, or invalid combination of `eventBookingId` with `unlinkedOnly`
  - `400` with `state must be one of untagged, tagged, ignored.`
  - `400` with `state cannot be used together with ignored, unlinkedOnly or eventBookingId.`, also when one of those is `false`
  - `400` with `fromDate must be less than or equal to toDate.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced `eventBookingId` not found

### GET /customer-interactions/counts

Counts the calls that [GET /customer-interactions](#get-customer-interactions) lists for each `state`.

- Auth: bearer access token required
- Query params, both inclusive `Asia/Kolkata` calendar dates:
  - `fromDate: string`
  - `toDate: string`
- Success `200`:

```json
{
  "counts": {
    "untagged": 12,
    "tagged": 8,
    "ignored": 3
  }
}
```

- `untagged` counts all untagged calls, whatever their day. `tagged` and `ignored` count only the calls of the requested days.
- Common errors:
  - `400` missing or invalid `fromDate` or `toDate`
  - `400` with `fromDate must be less than or equal to toDate.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### GET /customer-interactions/{id}

Returns one customer interaction by id. `gcsPath` is the GCS path of the audio file attached to the linked call record, or `null` when no such file is present. `recordingDurationMs` is the length of that recording in milliseconds, or `null` when it isn't known. `voiceNoteGcsPath` is the GCS path of the voice note, or `null` when there is none.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "interactionType": "MISSED_CALL",
    "occurredAt": "2026-04-22T08:00:00.000Z",
    "ignoredOn": null,
    "callerNumber": "9000000001",
    "receiverNumber": "9000000002",
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": "walk-ins/uuid/operation-id.m4a",
    "voiceNoteId": "uuid",
    "eventBookingIds": [
      "uuid"
    ]
  }
}
```

- Common errors:
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found

### GET /customer-interactions/{id}/event-suggestions

Returns the event bookings that a call may belong to: those that it is linked to, and those that have the other person's number in any of their three phone numbers, however it was typed.

- Auth: bearer access token of an Admin or a Manager required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "otherNumber": "9000000001",
  "eventCards": [
    {
      "id": "uuid",
      "eventType": {
        "id": "uuid",
        "name": "Wedding"
      },
      "customerName": "Priya Sharma",
      "eventStatus": {
        "id": "uuid",
        "name": "Booked",
        "type": "CONFIRMED"
      },
      "bookingStart": "2026-04-20T10:00:00.000Z",
      "callCount": 2
    }
  ],
  "hasMore": false
}
```

- `otherNumber` is the receiver of a `PHONE_OUT` call, and the caller of any other. It is `null` when the call has no call record. Then only the linked event bookings are returned.
- An event booking can have any status. One of the type `CLOSED` is only suggested when it starts within the [Event Match Window](#event-match-window) before or after the call. The window is counted in days in `Asia/Kolkata`, with its first and last day included.
- Linked event bookings come first, also when neither the number nor the window fits. Then the one that starts nearest to the call is first, whether it is before or after it.
- At most `100` are returned. `hasMore` says whether there are others.
- `callCount` is the number of calls linked to the event booking, without its walk-ins.
- Common errors:
  - `400` with `Only a call has suggestions.` for a `WALK_IN`
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found

### POST /customer-interactions

Creates a customer interaction, with at most one event booking. Omitted `eventBookingIds` becomes an empty array, duplicate ids are deduplicated, and `voiceNote` is optional for `WALK_IN` interactions only.

- Auth: bearer access token required
- Request body:

```json
{
  "interactionType": "PHONE_IN",
  "occurredAt": "2026-04-19T11:15:00.000Z",
  "eventBookingIds": [
    "uuid"
  ]
}
```

- Success `201`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignoredOn": null,
    "callerNumber": null,
    "receiverNumber": null,
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": null,
    "voiceNoteId": null,
    "eventBookingIds": [
      "uuid"
    ]
  }
}
```

- Common errors:
  - `400` invalid `interactionType`, invalid `occurredAt`, invalid `voiceNote`, or non-array `eventBookingIds`
  - `400` with `A call can belong to one event only.` when more than one event booking is new
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced event booking not found
  - `409` with the code `CALL_MISSED` and `A missed call can't be tagged.`

### PUT /customer-interactions/{id}

Changes a customer interaction. A field that is left out keeps its value, so two requests that change different fields both take effect. This route replaces the full `eventBookingIds` set instead of appending to it. Whether the interaction is a missed call, or a walk-in, counts as this request leaves it. `voiceNote` is only allowed for `WALK_IN`, omitting or sending `null` preserves the existing voice note, and `clearVoiceNote: true` removes it.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "interactionType": "PHONE_IN",
  "occurredAt": "2026-04-21T09:00:00.000Z",
  "eventBookingIds": [
    "uuid"
  ]
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-21T09:00:00.000Z",
    "ignoredOn": null,
    "callerNumber": "9000000001",
    "receiverNumber": "9000000002",
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": null,
    "voiceNoteId": null,
    "eventBookingIds": [
      "uuid"
    ]
  }
}
```

- Common errors:
  - `400` invalid `interactionType`, invalid `occurredAt`, invalid `voiceNote`, invalid `clearVoiceNote`, or non-array `eventBookingIds`
  - `400` with `A call can belong to one event only.` when more than one event booking is new
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found, or referenced event booking not found
  - `409` with the code `CALL_ALREADY_TAGGED` and `This call is already tagged to an event. Untag it first.`
  - `409` with the code `CALL_MISSED` and `A missed call can't be tagged.`

### DELETE /customer-interactions/{id}

Deletes a customer interaction by id, with the record of its voice note. One that a followup or a call record belongs to can't be deleted.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found
  - `409` with `An interaction with a follow-up can't be deleted.` or `An interaction with a call record can't be deleted.`

### POST /customer-interactions/{id}/event

Creates an event booking with its first followup, and links the call to it. All of it is saved together or not at all. An ignored call isn't ignored any more after that.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body: `requestId` and the fields of [POST /event-bookings](#post-event-bookings) without `mode`

```json
{
  "requestId": "3f0c9a52-6f0e-4d0b-9d1c-2b7f5a1e8c44",
  "eventStatusId": "uuid",
  "eventTypeId": "uuid",
  "bookingStart": "2026-04-20T10:00:00.000Z",
  "bookingEnd": "2026-04-20T12:00:00.000Z",
  "muhurat": "2026-04-20T10:30:00.000Z",
  "customerName": "Priya Sharma",
  "phoneNumber1": "9000000001",
  "phoneNumber2": null,
  "phoneNumber3": null,
  "referredBy": null,
  "serviceProviderIds": []
}
```

- `requestId` is a UUID that the caller chooses for this event booking. Send the same one when trying again. If it has already been used for this call, the answer is `200` with the event booking that is stored, and nothing changes: a call that was unlinked since stays unlinked.
- The mode of the event booking is `PHONE_OUT` for a `PHONE_OUT` call and `PHONE_IN` for a `PHONE_IN` call. A `mode` in the body is ignored.
- `muhurat` is required here, and `bookingEnd` must be after `bookingStart`.
- Success `201`, or `200` for a request that was sent before:

```json
{
  "eventBooking": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "mode": "PHONE_IN",
    "eventStatusId": "uuid",
    "eventTypeId": "uuid",
    "bookingStart": "2026-04-20T10:00:00.000Z",
    "bookingEnd": "2026-04-20T12:00:00.000Z",
    "muhurat": "2026-04-20T10:30:00.000Z",
    "customerName": "Priya Sharma",
    "phoneNumber1": "9000000001",
    "phoneNumber2": null,
    "phoneNumber3": null,
    "referredBy": null
  },
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-12T09:55:00.000Z",
    "ignoredOn": null,
    "callerNumber": "9000000001",
    "receiverNumber": "9000000002",
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": null,
    "voiceNoteId": null,
    "eventBookingIds": [
      "uuid"
    ]
  }
}
```

- `customerInteraction` is the call as `GET /customer-interactions/{id}` returns it. Its `eventBookingIds` show whether it is linked to this event booking now.
- Common errors:
  - `400` with `requestId must be a UUID.`
  - `400` with `Only a call can be tagged here.` for a `WALK_IN`
  - `400` with `Choose the muhurat date and time.`
  - `400` with `The booking end must be after the start.`
  - `400` with the messages of `POST /event-bookings` for the event status, the event type and the other fields
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Customer interaction not found.`, `Event status not found.`, `Event type not found.` or `Service provider not found.`
  - `409` with the code `CALL_ALREADY_TAGGED` and `This call is already tagged to an event. Untag it first.`
  - `409` with the code `CALL_MISSED` and `A missed call can't be tagged.`
  - `409` with the code `REQUEST_ID_USED` and `This request was already used for another call.`

### PATCH /customer-interactions/{id}/event-bookings

Replaces the event bookings associated with an existing interaction. The supplied ids are the complete link set; send an empty array to remove all event-booking links. Repeated ids are deduplicated.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "eventBookingIds": [
    "uuid"
  ]
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignoredOn": null,
    "callerNumber": "9000000001",
    "receiverNumber": "9000000002",
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": null,
    "voiceNoteId": null,
    "eventBookingIds": [
      "uuid"
    ]
  }
}
```

- Common errors:
  - `400` missing, invalid, or non-array `eventBookingIds`
  - `400` with `A call can belong to one event only.` when more than one event booking is new
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found, or referenced event booking not found
  - `409` with the code `CALL_ALREADY_TAGGED` and `This call is already tagged to an event. Untag it first.`
  - `409` with the code `CALL_MISSED` and `A missed call can't be tagged.`

### PUT /customer-interactions/{id}/event-bookings/{eventBookingId}

Links an interaction to one event booking. The same event booking again is a success too.

- Auth: bearer access token required
- Path params:
  - `id: string`
  - `eventBookingId: string`
- Request body: none
- Success `200`: the customer interaction, in the same shape as the `GET /customer-interactions/{id}` response
- Common errors:
  - `400` with `customerInteractionId must not contain control characters.` or `eventBookingId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Customer interaction not found.` or `Event booking not found.`
  - `409` with the code `CALL_ALREADY_TAGGED` and `This call is already tagged to an event. Untag it first.`
  - `409` with the code `CALL_MISSED` and `A missed call can't be tagged.`

### DELETE /customer-interactions/{id}/event-bookings/{eventBookingId}

Removes the link between an interaction and one event booking. An interaction that has no other link isn't ignored either after that, and is listed with `unlinkedOnly=true` again.

- Auth: bearer access token required
- Path params:
  - `id: string`
  - `eventBookingId: string`
- Success `204`: no response body, also when there is no such link
- Common errors:
  - `400` with `customerInteractionId must not contain control characters.` or `eventBookingId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found

### PATCH /customer-interactions/{id}/ignore

Updates the ignored state on a customer interaction. Sending `true` records the current
server timestamp in Asia/Kolkata; sending `false` clears it.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body:

```json
{
  "ignored": true
}
```

- Success `200`:

```json
{
  "customerInteraction": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:05:00.000Z",
    "interactionType": "PHONE_IN",
    "occurredAt": "2026-04-19T11:15:00.000Z",
    "ignoredOn": "2026-04-19T16:45:00.000+05:30",
    "callerNumber": "9000000001",
    "receiverNumber": "9000000002",
    "gcsPath": null,
    "recordingDurationMs": null,
    "voiceNoteGcsPath": null,
    "voiceNoteId": null,
    "eventBookingIds": []
  }
}
```

- Common errors:
  - `400` missing or non-boolean `ignored`
  - `400` with `customerInteractionId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` customer interaction not found
  - `409` with the code `CALL_TAGGED` and `This call is tagged to an event. Untag it before you ignore it.`, when `ignored` is `true`

## Followups

### GET /followups

Lists followups using cursor pagination. Filters support exact-match values only. Followups that are done are left out unless `includeDone` is `true`.

- Auth: bearer access token required
- Query params:
  - `limit?: integer`
  - `cursor?: string`
  - `dueDate?: ISO-8601 datetime`
  - `type?: BOOKING | SERVICE`
  - `eventBookingId?: string`
  - `serviceProviderId?: string`
  - `includeDone?: boolean`
- Success `200`:

```json
{
  "followups": [
    {
      "id": "uuid",
      "createdAt": "2026-04-12T10:00:00.000Z",
      "updatedAt": "2026-04-12T10:00:00.000Z",
      "dueDate": "2026-04-24T10:00:00.000Z",
      "type": "BOOKING",
      "description": "Call customer with update",
      "eventBookingId": "uuid",
      "serviceProviderId": null,
      "customerInteractionId": null,
      "number": 1,
      "completedAt": null,
      "eventBooking": {
        "id": "uuid",
        "customerName": "Priya Sharma",
        "bookingStart": "2026-05-20T10:00:00.000Z",
        "phoneNumber1": "9876543210",
        "eventStatusId": "uuid"
      },
      "lastCompletedAt": null
    }
  ],
  "pageInfo": {
    "limit": 20,
    "hasNextPage": false,
    "nextCursor": null
  }
}
```

- Only this list has `eventBooking` and `lastCompletedAt`. Both are `null` for a followup without an event.
- `lastCompletedAt` is when the event was last followed up: the latest `completedAt` of its `BOOKING` followups. It is `null` when none of them is done or has that time.
- Common errors:
  - `400` invalid `limit`, `cursor`, `dueDate`, `type`, or `includeDone`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action

### GET /followups/{id}

Returns one followup by id.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `200`:

```json
{
  "followup": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "dueDate": "2026-04-24T10:00:00.000Z",
    "type": "BOOKING",
    "description": "Call customer with update",
    "eventBookingId": "uuid",
    "serviceProviderId": null,
    "customerInteractionId": null,
    "number": 1,
    "completedAt": null
  }
}
```

- `number` counts the followups of an event, from 1. It is `null` for followups of a service provider, and for open ones from before there were numbers.
- `completedAt` is `null` while the followup is open.
- Common errors:
  - `400` with `followupId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` followup not found

### POST /followups

Creates a followup. `BOOKING` followups require `eventBookingId`; `SERVICE` followups require `serviceProviderId`. `customerInteractionId` is optional for both. A followup of an event gets the number that follows the last one that is done, so one that is added beside an open one has the same number. The event's `updatedAt` changes too.

- Auth: bearer access token required
- Request body for `BOOKING`:

```json
{
  "dueDate": "2026-04-24T10:00:00.000Z",
  "type": "BOOKING",
  "description": "Call customer with update",
  "eventBookingId": "uuid",
  "customerInteractionId": "uuid"
}
```

- Request body for `SERVICE`:

```json
{
  "dueDate": "2026-04-24T10:00:00.000Z",
  "type": "SERVICE",
  "description": null,
  "serviceProviderId": "uuid",
  "customerInteractionId": null
}
```

- Success `201`:

```json
{
  "followup": {
    "id": "uuid",
    "createdAt": "2026-04-12T10:00:00.000Z",
    "updatedAt": "2026-04-12T10:00:00.000Z",
    "dueDate": "2026-04-24T10:00:00.000Z",
    "type": "BOOKING",
    "description": "Call customer with update",
    "eventBookingId": "uuid",
    "serviceProviderId": null,
    "customerInteractionId": "uuid",
    "number": 1,
    "completedAt": null
  }
}
```

- Common errors:
  - `400` invalid `dueDate`, invalid `type`, or invalid conditional field combinations
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` referenced event booking, service provider, or customer interaction not found

### POST /followups/{id}/done

Marks a followup of an event done, and changes the event's status when `eventStatusId` is given, with the rules of [PATCH /event-bookings/{id}/status](#patch-event-bookingsidstatus). When a change is refused, nothing is saved.

If the event then has a status of the type `PURSUIT` or `CONFIRMED` and no other open followup, the next one is created with the suggested date: two clear days after the date of this one, or today if that has passed.

A followup that is already done isn't changed again. The answer is then the event as it is, or `409` when `eventStatusId` isn't the status that the event has.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Request body, which can be omitted together with `eventStatusId` when the event keeps its status:

```json
{
  "eventStatusId": "uuid"
}
```

- Success `200`: the event booking, in the same shape as the answer of [GET /event-bookings/{id}](#get-event-bookingsid)
- Common errors:
  - `400` `null` or blank `eventStatusId`
  - `400` with `Only a follow-up of an event can be marked done.`
  - `400` with `followupId must not contain control characters.` or the same message for `eventStatusId`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` with `Followup not found.`, `Event booking not found.` or `Event status not found.`
  - `409` with `Someone else has already followed up on this event.`
  - `409` with the messages of `PATCH /event-bookings/{id}/status`

### DELETE /followups/{id}

Deletes a followup by id, unless it is done. For a followup of an event, the event's `updatedAt` changes too.

- Auth: bearer access token required
- Path params:
  - `id: string`
- Success `204`: no response body
- Common errors:
  - `400` with `followupId must not contain control characters.`
  - `401` missing or invalid bearer token
  - `403` the user's roles don't allow this action
  - `404` followup not found, or it is done
