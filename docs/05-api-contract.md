# 05 — API Contract (field-api)

The machine-readable contract is **`docs/openapi.yaml`** (OpenAPI 3.1). This file explains conventions and gives worked examples. If the two disagree, `openapi.yaml` wins and this file must be fixed in the same PR.

## 1. Conventions

| Topic | Rule |
|---|---|
| Base URL | `https://api.<domain>/api/v1` |
| Versioning | URL major version. Additive changes (new optional fields, new endpoints, new enum values announced in CHANGELOG) allowed in v1. Removing/renaming fields or changing meaning → `/api/v2`. Clients must ignore unknown fields. |
| Auth | `Authorization: Bearer <accessToken>`; the staff app's native location service uses `Authorization: Tracking <token>` on `POST /location/points` and (1.58.0) `POST /location/state` only (1.49.0, §3.9n). Admin refresh token in `HttpOnly; Secure; SameSite=Strict` cookie `fos_rt` (path `/api/v1/auth`); app refresh token in body. |
| Client headers | `X-Client: staff-app/1.4.2 (android 10; Redmi 9A)` or `admin-web/1.2.0`; `X-Device-Id` (app); `Accept-Language: bn|en`; `X-Request-Id` optional (echoed). |
| Version gate | A request with `X-Client: staff-app/<version>` below `minAppVersion` → `426 UPGRADE_REQUIRED` on every call except `/meta/*`, `/system/health` and `/storage/*`. |
| Content | JSON UTF-8; request bodies > 1 KB may be gzip (`Content-Encoding: gzip`), required for `/location/points`. Body limit 1 MB (512 KB on `/location/points`; a gzip body may unpack to at most 5 MB) → `413 PAYLOAD_TOO_LARGE`. An empty body with `Content-Type: application/json` counts as no body. |
| IDs | Server ids: 24-hex ObjectId strings. Client-created entity ids: `clientId` UUIDv7. |
| Money | `amountPoisha` integers. |
| Time | ISO 8601 UTC (`2026-11-15T05:12:44Z`); business dates `YYYY-MM-DD` (Dhaka). |
| Pagination | Cursor: `?limit=25&cursor=<opaque>` → `{ "items": [...], "nextCursor": "…" | null }`. Max limit 100 unless the endpoint says otherwise. Total counts only via `?includeTotal=true` on admin lists (capped). Exception since 1.46.0: `GET /customers` takes `limit` ≤ 1000 and `offset` (§3.9i), and its `total` is exact. A cursor is opaque: send back exactly what the server gave. |
| Paging headers (bare-array lists) | 1.102.0: lists whose body is a bare array keep that body and page by headers. `GET /assignments` (default and max `limit` 2000), `GET /devices` and `GET /handovers` (500 each) take `limit` and `cursor`; a page that is not the last carries `X-Truncated: true` and `X-Next-Cursor: <cursor>`, sent back as `?cursor=`. No headers = last page. Order is newest first (`effectiveFrom`, `updatedAt`, `createdAt`, then id). |
| Bad cursor or id | 1.102.0: a cursor the server cannot read (tampered, truncated, from another list) or an id that is not a valid ObjectId → `400 VALIDATION_FAILED` with `details.fields[].path` (e.g. `cursor`), never 500. `410 CURSOR_EXPIRED` is only for the sync change feed (`/sync/pull`). |
| Sorting | `?sort=-daysOverdue,name` whitelisted per endpoint. |
| Filtering | Query params, comma lists for multi-value (`status=overdue,due_today`). |
| Idempotency | `Idempotency-Key` header (UUID) **required** on `POST /collections`, `POST /cash/deposits`, `POST /collections/{id}/resolve`; implicit via `clientId`/`mutationId` inside `/sync/push`. Replays return the original status and body plus header `Idempotent-Replayed: true`. |
| Concurrency | Mutable admin resources return `ETag: W/"<version>"`; updates require `If-Match` → `412 PRECONDITION_FAILED` on mismatch. |
| Conditional GET | 1.61.0: read-mostly lists (`GET /users/directory`; more in later versions) send a weak `ETag` over their content and `Cache-Control: private, no-cache`; send it back in `If-None-Match` → `304` with no body when nothing changed. |
| Errors | RFC 9457 `application/problem+json` with `code` (see §4). Unknown path → `404 NOT_FOUND`. |
| Response headers | Every answer has `X-Request-Id`, `X-Server-Time` and `Server-Timing: app;dur=<ms>`. CORS exposes `X-Request-Id`, `X-Server-Time`, `Retry-After`, `ETag`, `Server-Timing` and `X-Total-Count` to admin-web. |
| Rate limits | `429 RATE_LIMITED` with `Retry-After`. Counted per signed-in user, else per IP. Default 100/min, counted per instance. Routes with their own limit are counted across instances in MongoDB: `POST /auth/login` and `POST /auth/refresh` 60/min (`RATE_LIMIT_AUTH_PER_MIN`), `POST /auth/password/change` 10/min, `POST /location/points` 240/min (`RATE_LIMIT_INGEST_PER_MIN`), `GET /geocode/reverse` 30/min, `POST /erp/webhook` 600/min. |
| Feature flags | Disabled module → `403 FEATURE_DISABLED`. |
| Localization | Server-produced texts (notification bodies, error `title`) follow `Accept-Language`. |

## 2. Endpoint index

| Method & path | Permission | FR |
|---|---|---|
| `POST /auth/login` | public | FR-AUTH-001 |
| `POST /auth/refresh` | refresh token | FR-AUTH-002 |
| `POST /auth/logout` | auth | FR-AUTH-008 |
| `POST /auth/password/change` | auth | FR-AUTH-003 |
| `GET /auth/me` | auth | FR-RBAC-006 |
| `GET /auth/sessions` · `DELETE /auth/sessions/{id}` | auth (own) / `device.manage` | FR-AUTH-008 |
| `GET /meta/app-config` | public | FR-AUTH-009 |
| `GET /users` · `POST /users` · `GET/PATCH /users/{id}` | `user.view` / `user.manage` | FR-USER-001 |
| `POST /users/{id}/reset-password` · `POST /users/{id}/deactivate` · `POST /users/{id}/activate` | `user.manage` | FR-AUTH-004, FR-USER-002 |
| `GET /users/{id}/device-health` (1.57.0: the phone as it last reported) | `attendance.view` or `user.manage` | FR-ATT-016 |
| `GET /devices` · `POST /devices/{id}/unbind` · `POST /devices/{id}/approve` | `device.manage` | FR-AUTH-007 |
| `POST /devices/push-token` | auth | FR-NOT-001 |
| `GET /rbac/permissions` | `rbac.view` | FR-RBAC-002 |
| `GET /rbac/users/{userId}/effective` | `rbac.view` | FR-RBAC-004 |
| `PUT /rbac/overrides/branch/{branchId}` | `rbac.manage` | FR-RBAC-003 |
| `PUT /rbac/overrides/user/{userId}` | `rbac.manage` | FR-RBAC-003 |
| `GET /branches` | `branch.view` | FR-BR-001 |
| `GET /settings` · `PATCH /settings` | `settings.manage` (read subset: auth) | FR-SET-001 |
| `GET /feature-flags` · `PUT /feature-flags/{key}` | `flag.manage` | FR-FLAG-001 |
| `GET/POST /calendar/holidays` · `DELETE /calendar/holidays/{id}` (1.12.0) · `GET/POST/PATCH /shifts` | `settings.manage` (both GETs: any signed-in user) | FR-SET-002/003 |
| `GET /attendance/me/shift` (own shift or the branch default, 1.12.0) | `attendance.record` | FR-SET-003 |
| `GET /customers` | `customer.view` | FR-CUS-001/002 |
| `GET /customers/map` | `customer.view` | FR-CUS-005 |
| `GET /customers/{id}` | `customer.view` | FR-CUS-003 |
| `GET /customers/{id}/timeline` | `customer.view` | FR-CUS-007 |
| `POST /customers/{id}/refresh` | `customer.view` | FR-ERP-003 |
| `POST /customers/{id}/location-proposals` | `customer.location.propose` (applies at once if the caller also holds `customer.location.approve` for the branch, 1.39.0) | FR-CUS-008, FR-CUS-020 |
| `GET /location-proposals` · `POST /location-proposals/{id}/decision` | `customer.location.approve` | FR-CUS-008 |
| `GET /attendance/events` (raw events of a staff member's day, with photo ids; 1.57.0: why location / photo is missing) | `attendance.view` | FR-ATT-001/004/016 |
| `GET /location-proposals/mine` (own proposals and their status; also sync entity `location_proposal`) | `customer.location.propose` | FR-CUS-008 |
| `POST /customers/{id}/location` (manager sets the pin on the map, 1.11.0) | `customer.location.approve` | FR-CUS-011 |
| `DELETE /customers/{id}/location` (manager deletes the pin, 1.17.0; answer `{removed, location}`) | `customer.location.approve` | FR-CUS-014 |
| `POST /customers/{id}/secondary-address` (staff add once, 1.65.0) · `POST /customers/{id}/secondary-address/requests` (change / remove request with reason) — also sync mutation `customer_secondary_address` | `customer.address.request` | FR-CUS-025 |
| `GET /customers/address-requests` · `POST /customers/address-requests/{id}/approve` · `POST /customers/address-requests/{id}/reject` (1.65.0) | `customer.address.approve` | FR-CUS-025 |
| `PUT /customers/{id}/secondary-address` · `DELETE /customers/{id}/secondary-address?reason=` (office, applied at once, 1.65.0) | `customer.address.manage` | FR-CUS-025 |
| `GET /customers/{id}/secondary-address/history` (1.65.0) | `customer.view` | FR-CUS-025 |
| `POST /system/erp-sync` ("Sync from ERP", 1.17.0; answer `{customers, branches, partial, durationMs, finishedAt}`, since 1.44.0 also `skipped` and `failedBranches`; which customers are pulled: setting `erp.customerScope` = `all` (default) \| `receivables`; call again while `partial`; 429 `SYNC_RUNNING`, 503 `ERP_UNAVAILABLE`) | `erp.sync` | FR-ERP-007 |
| `GET /cowork/colleagues` · `POST /cowork/requests` · `GET /cowork/sessions/mine` · `POST /cowork/sessions/{id}/respond` · `POST /cowork/sessions/{id}/leave` | `cowork.use` | FR-CW-001/002 |
| `GET /cowork/sessions` · `GET /cowork/sessions/{id}` | `cowork.view` | FR-CW-004 |
| `POST /cowork/sessions/{id}/end` `{ reason }` (1.34.0) | `cowork.manage` | FR-CW-006 |
| `GET /tasks/mine` · `POST /tasks/{id}/resolve-request` (also sync mutation `task_resolve_request`, sync entity `task`) | `task.work` | FR-TASK-002 |
| `GET /tasks` · `GET /tasks/{id}` | `task.view` | FR-TASK-004 |
| `POST /tasks` · `PATCH /tasks/{id}` · `POST /tasks/{id}/verify` · `POST /tasks/{id}/reject` · `POST /tasks/{id}/cancel` | `task.manage` | FR-TASK-001/003 |
| `PUT /customers/{id}/tag` | `tag.set` | FR-TAG-003 |
| `GET /customers/{id}/tag-history` | `tag.view` | FR-TAG-006 |
| `GET /tags/review-queue` · `POST /tags/review-queue/{eventId}/decision` | `tag.approve` | FR-TAG-005/007 |
| `POST /collections` | `collection.record` | FR-COL-001/004 |
| `GET /collections` · `GET /collections/{id}` | `collection.view` | FR-COL-010 |
| `POST /collections/{id}/void` | `collection.void` | FR-COL-009 |
| `POST /collections/{id}/withdraw` | `collection.withdraw` | FR-COL-016 |
| `PATCH /collections/{id}` | `collection.edit` | FR-COL-016 |
| `POST /collections/{id}/resolve` | `collection.resolve` | FR-COL-007 |
| `GET /collections/conflicts` | `collection.resolve` | FR-COL-006 |
| `POST /receipts/blocks` | `collection.record` | FR-COL-002 |
| `GET /cash/me` · `GET /cash/positions` | `cash.view` | FR-CASH-001/005 |
| `POST /cash/deposits` · `GET /cash/deposits` | `cash.deposit.record` / `cash.view` | FR-CASH-003 |
| `POST /cash/deposits/{id}/verify` · `/reject` | `cash.deposit.verify` | FR-CASH-004 |
| `POST /cash/deposits/{id}/delete` | `cash.deposit.delete` | FR-CASH-009 |
| `POST /cash/closings` | `cash.deposit.record` | FR-CASH-006 |
| `GET/POST /areas` · `PATCH /areas/{id}` | `assignment.view` / `assignment.manage` | FR-ASG-001 |
| `GET /assignments` · `POST /assignments` · `POST /assignments/bulk` · `DELETE /assignments/{id}` | `assignment.view` / `assignment.manage` | FR-ASG-002..004 |
| `POST /handovers` · `GET /handovers` · `GET /handovers/{id}` | `handover.create` / auth (party) | FR-HO-001/004 |
| `POST /handovers/{id}/accept` · `/reject` · `/cancel` | receiver / creator | FR-HO-002 |
| `POST /visits` · `PATCH /visits/{id}/checkout` · `GET /visits` | `visit.record` / `visit.view` | FR-VIS-001, FR-VIS-007 |
| `POST /media/upload-url` · `POST /media/{id}/confirm` · `GET /media/{id}/url` | auth + entity permission | FR-MED-001/002 |
| `GET /media/purge/preview` · `POST /media/purge` (photos of previous months, 1.37.0) | `media.delete` | FR-MED-003 |
| `POST /attendance/photos/delete` (one staff member's attendance photos of a day, 1.37.0) | `media.delete` | FR-MED-004 |
| `GET/POST /places` · `GET/PATCH/DELETE /places/{id}` · `POST /places/{id}/move-request` · `GET /places/move-requests` · `POST /places/{id}/move-request/decision` (map places, 1.38.0) | `place.view` / `place.create` (own places) / `place.manage` | FR-PLC-001..006 |
| `GET/POST /customers/{id}/notes` | `note.view` / `note.create` | FR-NOTE-001 |
| `GET /promises` · `POST /promises` · `POST /promises/{id}/cancel` | `promise.view` / `promise.create` | FR-PRM-001 |
| `POST /attendance/events` · `GET /attendance/me/today` | `attendance.record` | FR-ATT-001 |
| `GET /attendance/days` · `GET /attendance/summary` · `POST /attendance/corrections` | `attendance.view` / `attendance.manage` | FR-ATT-004/006 |
| `PUT /attendance/days/{userId}/{date}/override` · `GET /attendance/days/{userId}/{date}/override` (admin day override and its history, 1.60.0) | `attendance.override` | FR-ATT-017 |
| `POST /leave-requests` · `GET /leave-requests` · `POST /leave-requests/{id}/decision` · `POST /leave-requests/{id}/cancel` (own pending, 1.12.0) | `leave.request` / `attendance.manage` | FR-ATT-008 |
| `POST /location/points` · `POST /location/heartbeat` | auth (staff on duty); points also with `Authorization: Tracking <token>` (1.49.0) | FR-LOC-001..004/010, FR-LOC-013 |
| `POST /location/state` | auth (staff on duty, `attendance.record`); also `Authorization: Tracking <token>` (1.58.0) | FR-LOC-014 |
| `GET /tracking/status` · `GET /tracking/gaps` | `location.view` or `attendance.view`; branch scope, gaps out of scope 404 (1.58.0) | FR-LOC-015/016 |
| `POST /location/tracking-token` (staff app session with a device; 1.49.0, ADR-067) | `attendance.record` | FR-LOC-013 |
| `GET /location/latest` | `location.view` | FR-LOC-006 |
| `GET /location/history` · `GET /location/stops` | `location.history.view` | FR-LOC-007/008 |
| `GET /sync/pull` · `POST /sync/push` · `GET /sync/bootstrap` | auth (scope) | FR-SYNC-* |
| `GET /notifications` · `POST /notifications/{id}/read` · `POST /notifications/read-all` | auth | FR-NOT-003 |
| `POST /broadcasts` · `GET /broadcasts` · `POST /broadcasts/{id}/ack` · `GET /broadcasts/{id}/recipients` (1.12.0) | `notification.broadcast` / auth | FR-NOT-005 |
| `GET /inbox` · `POST /inbox/{id}/resolve` · `POST /inbox/{id}/snooze` | `inbox.view` | FR-INB-001 |
| `GET /dashboard/overview` | `report.view` | FR-DSH-001 |
| `GET /search` | auth (scoped) | FR-SRCH-001 |
| `GET /reports/staff-performance` · `GET /reports/branch-trends` · `GET /reports/reconciliation` | `report.view` | FR-REP-001/002, FR-COL-014 |
| `GET /reports/data-quality` · `GET /reports/data-quality/items` | `report.view` | FR-CUS-009 |
| `GET /reports/leaderboard` | `report.view`; field staff only when `reports.leaderboardVisibleToStaff` is on for their branch (own branch only) | FR-REP-005, OD-15 |
| `GET /reports/me/performance` | self (own figures only) | FR-REP-005 |
| `GET /targets` · `GET /targets/users/{id}/history` | `target.view` | FR-COL-015 |
| `PUT /targets/users/{id}` · `POST /targets/users/{id}/clear` · `PUT /targets/branches/{id}` | `target.manage` | FR-COL-015 |
| `GET /targets/me` | self | FR-COL-015 |
| `POST /reports/exports` · `GET /reports/exports/{id}` | `report.export` | FR-REP-004 |
| `GET /audit` | `audit.view` | FR-AUD-003 |
| `GET /audit/catalog` (labels and groups of every action, 1.61.0) | `audit.view` | FR-AUD-005 |
| `GET /settings/catalog` (readable settings, 1.61.0) | auth (settings.manage: all; else the app subset) | FR-SET-004 |
| `GET /users/directory` (names + branch codes, ETag/304, 1.61.0) | `user.view` | FR-USER-004 |
| `GET /reports/broken-promises` (by customer or staff, ETag/304, 1.62.0) | `report.view` | FR-PRM-008 |
| `GET /customers/{id}/promise-history` (who made, owner, who collected, ERP employee, months; 1.64.0) | `promise.view` (customer scope → 404) | FR-PRM-009 |
| `GET /reports/staff-activity` · `GET /reports/staff-activity/items` (1.62.0) | `report.view` | FR-REP-012 |
| `GET /hr/performance` (team ERP month, ETag/304, 1.62.0) | `target.view` | FR-HR-012 |
| `PUT /hr/targets` (≤ 200 ERP targets in one request, 1.62.0) | `target.manage` | FR-HR-012 |
| `GET /attendance/overrides` (override changes FOS + ERP, ETag/304, 1.63.0) | `attendance.view` | FR-ATT-018 |
| `GET /admin/summary` (admin hub counts, ETag/304, 1.63.0) | `report.view` | FR-DSH-004 |
| `GET /system/health` · `GET /system/erp-status` · `GET /system/sync-health` | public (health) / `settings.manage` | FR-ERP-004, FR-SYNC-005 |
| `GET /system/jobs` (scheduler tick, each job's state, outbox per type; 1.88.0) | `settings.manage` | FR-SYS-001 |
| `GET /maps/config?client=web\|app` (the map to draw, fallback, offline rules; 1.95.0, `offline` extended 1.101.0) | auth (any signed-in user) | FR-SET-005 |
| `POST /maps/test-key` (1.95.0) | `settings.manage` | FR-SET-005 |
| `GET /geocode/reverse` (Barikoi address suggestion at a pin, 30/min; 1.97.0) | `customer.location.propose` | FR-SET-006 |
| `GET /reports/money-day` (1.90.0) | `report.view` | FR-REP-013 |
| `GET /reports/stuck-items` (1.91.0) | `report.view` | FR-REP-014 |
| `GET /staff/{id}/day` (one person's day in time order; 1.101.0) | `location.history.view` (out of scope 404) | FR-LOC-020 |
| `GET /hr/payroll?month&branchId` (everyone's payslips in scope; 1.99.0) | `payroll.view` | FR-HR-013 |
| `GET /users/{id}/payslips` (1.59.0) | `payroll.view` | FR-HR-004 |
| `GET /hr/users/{id}/attendance` · `GET /hr/settings` · `GET/PUT /hr/users/{id}/rules` (1.59.0) | `attendance.view` / `attendance.manage` | FR-HR-002 |
| `GET /hr/me/off-day-plans` · `PUT /hr/me/off-day-plans/{date}` (1.59.0) | `attendance.record` | FR-HR-003 |
| `GET /hr/users/{id}/performance` · `PUT /hr/users/{id}/target` (1.59.0) | `target.view` / `target.manage` | FR-HR-005 |
| `GET /broadcasts/{id}` (1.93.0) | auth (scope as `GET /broadcasts`, else 404) | FR-NOT-005 |
| `GET /visits/{id}` · `GET /promises/{id}` (list-row shape since 1.92.0) | `visit.view` / `promise.view` | — |
| `GET /cash/deposits/{id}/collections` (1.30.0) | `cash.view` | FR-CASH-008 |
| `POST /customers/{id}/phones` (1.23.0) · `PATCH/DELETE /customers/{id}/phones/{number}` | `customer.phone.manage` / `customer.phone.change` | FR-CUS-016 |
| `PATCH /notes/{id}` (15-minute edit window) · `GET/POST /customers/{id}/contact-attempts` | `note.create` / `note.view` | FR-NOTE-001, FR-M-014 |
| `GET /prospects/{id}` · `PATCH /prospects/{id}` · `POST /prospects/{id}/convert` · `POST /prospects/{id}/reopen` (1.45.0) | `prospect.view` or `prospect.create` / `prospect.manage` | FR-PRO-001 |
| `GET /requests/{id}` · `POST /requests/{id}/comment` · `/forward` · `/assign` · `/resolve` · `/reopen` · `/close` (1.48.0, §3.9l) | `request.view` or `request.create`; forward/assign `request.manage` or `request.important.manage`; resolve/reopen/close: either of those or `request.create` | FR-REQ-001..006 |
| `GET /feature-flags/effective` | `flag.manage` | FR-FLAG-001 |
| `PUT /branches/{id}/location` (branch map point, 1.13.0) | `settings.manage` | FR-BR-002 |
| `GET /system/erp-employees` (ERP employee picker, 1.13.0) | `user.manage` | FR-ERP-006 |
| `PATCH /shifts/{id}` | `settings.manage` | FR-SET-003 |

Routes of the Ashar Alo module are under `/api/v1/mf/*` (§3.10) and are not listed here. The full list with request and response shapes is `docs/openapi.yaml`.

## 3. Worked examples

### 3.1 Login (app)
```http
POST /api/v1/auth/login
X-Client: staff-app/1.0.0 (android 10; Redmi 9A)
X-Device-Id: 0193a5e2-0000-7000-8000-00000000a001

{ "phone": "01712345678", "password": "••••••••", "client": "app" }
```
```json
200 OK
{ "accessToken": "eyJhbGciOiJFZERTQSJ9…", "accessTokenExpiresAt": "2026-11-15T03:15:00Z",
  "refreshToken": "rt_7Zq…", "refreshTokenExpiresAt": "2026-12-15T03:00:00Z",
  "user": { "id": "6734a1…", "name": { "bn": "রাকিব হাসান", "en": "Rakib Hasan" }, "role": "field_staff",
            "branchIds": ["6731aa…"], "employeeCode": "FS014", "mustChangePassword": false, "locale": "bn" },
  "permissions": ["branch.view","customer.view","customer.location.propose","tag.view","tag.set","collection.record","collection.view","cash.view","cash.deposit.record","assignment.view","visit.record","visit.view","note.create","note.view","promise.create","promise.view","attendance.record"],
  "flags": { "module.collections": true, "module.location": false },
  "serverTime": "2026-11-15T03:00:00Z" }
```
Errors: `401 INVALID_CREDENTIALS`, `423 ACCOUNT_LOCKED`, `403 DEVICE_NOT_APPROVED` (FR-AUTH-007), `426 UPGRADE_REQUIRED`. Bodies since 1.47.0 (ADR-064):
```json
423 Locked   Retry-After: 840
{ "type": "https://errors.howlader.app/account-locked", "title": "Account temporarily locked", "status": 423,
  "code": "ACCOUNT_LOCKED", "requestId": "0193…",
  "details": { "until": "2026-11-24T04:15:00.000Z", "retryAfterSec": 840, "scope": "account" } }

403 Forbidden
{ "type": "https://errors.howlader.app/device-not-approved", "title": "Device waiting for manager approval", "status": 403,
  "code": "DEVICE_NOT_APPROVED", "requestId": "0193…",
  "details": { "pendingDeviceId": "6742b0…", "deviceId": "a1b2c3d4e5f60718", "status": "pending_approval", "maxActiveDevices": 1 } }
```
`scope: account` = 5 wrong passwords for this phone/username in 15 min. `scope: ip` = too many failures from this network (`auth.ipLockFailures`, default 50) and this device/browser never had a session of the user; a known device still logs in.

### 3.2 Customer list (staff, due today, nearest first)
`GET /api/v1/customers?filter=due_today,overdue&assignedTo=me&near=22.7101,90.3705&sort=distance&limit=25`
```json
{ "items": [
  { "id": "6740…", "erpCustomerId": "C-100245", "code": "BRL01-100245",
    "name": { "bn": "মোঃ করিম উদ্দিন", "en": "Md Karim Uddin" }, "phone": "+8801811223344",
    "address": "Vill: Charkawa, Barishal Sadar",
    "location": { "lat": 22.7105, "lng": 90.3702, "status": "ok", "source": "erp" }, "distanceM": 48,
    "totalOutstandingPoisha": 850000, "nextDueDate": null, "daysOverdue": 36,
    "badges": ["overdue", "bad_suggested"], "tag": { "state": "none" },
    "openPromise": null, "lastVisitAt": "2026-11-10T06:01:00Z", "pendingFieldPoisha": 0,
    "erpFetchedAt": "2026-11-15T00:55:00Z" } ],
  "nextCursor": "eyJkIjo0OH0" }
```

### 3.3 Record a collection (online path)
```http
POST /api/v1/collections
Idempotency-Key: 0193a5e2-7c1f-7a3b-9e2d-4f6a8b1c2d3e

{ "clientId": "0193a5e2-7c1f-7a3b-9e2d-4f6a8b1c2d3e", "customerId": "6740…", "erpPlanId": "P-55021",
  "amountPoisha": 500000, "method": "bkash", "transactionRef": "AB12CD34EF",
  "receiptNo": "BRL01-FS014-261115-0007", "recordedAt": "2026-11-15T05:12:44Z", "deviceTime": "2026-11-15T05:12:40Z",
  "geo": { "lat": 22.7101, "lng": 90.3705, "accuracyM": 12, "mock": false },
  "visitClientId": "0193a5e1-…", "note": "রবিবারে বাকি দিবে" }
```
```json
201 Created
{ "id": "6750…", "clientId": "0193a5e2-…", "status": "received", "receiptNo": "BRL01-FS014-261115-0007",
  "flags": [], "cashOnHand": { "onHandPoisha": 3150000, "limitPoisha": 5000000, "state": "ok" } }
```
Replay with same key/payload → `200` same body, `Idempotent-Replayed: true`. Same key, different body → `409 IDEMPOTENCY_MISMATCH`.

### 3.4 Sync push (offline batch)
```json
POST /api/v1/sync/push
{ "deviceId": "0193a5e2-0000-7000-8000-00000000a001", "lastPullCursor": "s_88213",
  "mutations": [
    { "mutationId": "0193a5e1-aaaa-7000-8000-000000000001", "entity": "visit", "op": "create",
      "payload": { "clientId": "0193a5e1-…", "customerId": "6740…", "checkInAt": "2026-11-15T05:10:02Z", "outcome": "partial_paid",
                   "geo": { "lat": 22.7101, "lng": 90.3705, "accuracyM": 12, "mock": false }, "deviceTime": "2026-11-15T05:10:00Z" } },
    { "mutationId": "0193a5e2-7c1f-7a3b-9e2d-4f6a8b1c2d3e", "entity": "collection", "op": "create", "payload": { "…": "as 3.3" } },
    { "mutationId": "0193a5e3-…", "entity": "promise", "op": "create",
      "payload": { "clientId": "0193a5e3-…", "customerId": "6740…", "erpPlanId": "P-55021", "promisedDate": "2026-11-17", "promisedAmountPoisha": 350000 } } ] }
```
```json
200 OK
{ "serverTime": "2026-11-15T05:20:01Z",
  "results": [
    { "mutationId": "0193a5e1-aaaa-…", "result": "applied", "entityId": "6751…" },
    { "mutationId": "0193a5e2-7c1f-…", "result": "applied", "entityId": "6750…", "status": "received" },
    { "mutationId": "0193a5e3-…", "result": "applied", "entityId": "6752…", "supersededPromiseId": null } ] }
```
`result` values: `applied`, `replayed`, `conflict` (with `conflict.code`), `rejected` (with problem `code`; app shows message, keeps record in "Problems").

### 3.5 Sync pull
`GET /api/v1/sync/pull?cursor=s_88213&limit=500`
```json
{ "changes": [
    { "seq": 88214, "entity": "customer", "op": "upsert", "data": { "id": "6740…", "…": "same shape as list item + plans + recent notes" } },
    { "seq": 88215, "entity": "collection", "op": "upsert", "data": { "clientId": "0193a5e2-…", "status": "posted", "erpReceiptNo": "R-78010" } },
    { "seq": 88219, "entity": "customer", "op": "delete", "id": "6741…", "reason": "unassigned" } ],
  "nextCursor": "s_88219", "hasMore": false,
  "permissions": { "version": 12, "keys": ["…"] }, "flags": { "module.location": true },
  "settings": { "cash.limitMode": "warn", "location.sampling": { "fastSec": 15, "slowSec": 45, "stillSec": 180 } },
  "cash": { "onHandPoisha": 3150000, "limitPoisha": 5000000 },
  "target": { "businessDate": "2026-11-15", "amountPoisha": 2000000, "visits": 12, "source": "branch", "workingDay": true },
  "serverTime": "2026-11-15T05:20:03Z" }
```
Returned invoices (1.50.0, FR-CUS-023): a `customer` item's `plans` is the complete list FOS shows and never holds an invoice returned in the ERP; `returnedPlanIds` names those invoices so a device that stored one earlier deletes it (with its schedule and any local invoice view), e.g. `"plans": [{ "erpPlanId": "40012", "status": "completed", … }, { "erpPlanId": "40013", "status": "active", … }], "returnedPlanIds": ["40011"]`. The customer itself is never deleted for this. `GET /customers/{id}` carries the same field.

Returned invoices shown, never counted (1.53.0, FR-CUS-024, ADR-071): the `customer` item (and `GET /customers/{id}`) also carries `returnedPlans` (same ids as `returnedPlanIds`), the marker fields and `Payment.returned`:
```json
{ "id": "674a…", "invoiceCount": { "total": 2, "open": 1 }, "totalOutstandingPoisha": 400000,
  "returnedInvoiceCount": 1, "onlyReturned": false,
  "activity": { "month": "2026-11", "paidPoisha": 150000, "paidBy": [ { "name": "Office Clerk", "source": "erp_referrer", "amountPoisha": 100000, "lastDate": "2026-11-10", "pending": false }, … ], … },
  "plans": [ { "erpPlanId": "40012", "status": "completed", … }, { "erpPlanId": "40013", "status": "active", … } ],
  "returnedPlanIds": ["40011"],
  "returnedPlans": [ { "erpPlanId": "40011", "invoiceNo": "S-40011", "status": "closed", "invoiceStatus": "returned",
      "returned": true, "collectable": false, "schedule": [],
      "payments": [ { "erpPaymentId": "70011", "date": "2026-11-05", "amountPoisha": 200000, "erpPlanId": "40011", "returned": true, … } ] } ],
  "payments": [ { "erpPaymentId": "70011", "erpPlanId": "40011", "returned": true, … }, { "erpPaymentId": "70013", "erpPlanId": "40013", … } ] }
```
A customer whose invoices were all returned: `"invoiceCount": { "total": 0, "open": 0 }, "returnedInvoiceCount": 1, "onlyReturned": true, "plans": []`. The same two marker fields are on `GET /customers` rows, `GET /customers/map` pins and customer hits of `GET /search`; `q=S-40011` finds the customer by its returned invoice number.

Client rule (1.53.0): replace the customer's stored plans with `plans` (counted) and its stored returned plans with `returnedPlans` (kept flagged `returned`), delete any other stored plan of the customer, and never count a returned plan or a payment with `returned: true` in any total, badge, KPI or "paid" mark (the server's numbers already leave them out; show them, do not add them). A client may keep honouring `returnedPlanIds` (deleting those ids from the counted plans) but must not delete the returned plans it just stored from `returnedPlans`. Show `onlyReturned` customers in lists with a "returned product customer" marker and do not open them from a row, pin or search hit. Older servers omit the new fields: treat `returnedPlans` as `[]`, `returnedInvoiceCount` as 0, `onlyReturned` as false.

Tag reason on phones (FR-TAG-010, ADR-070; no contract change): after the deploy of migration `customers/20261126-0002-refeed-tagged-customers` every tagged customer in a device's scope arrives once more as an ordinary `customer` upsert on `GET /sync/pull` (same payload as always, incl. `tag.reasonCode`). No `410`, no bootstrap, the outbox is not involved.

`410 CURSOR_EXPIRED` → client calls `GET /sync/bootstrap` (full scope snapshot, paged). Sent for a cursor ahead of the feed, older than the 30-day window, or below a resync floor: the server raises one when it widens what devices may hold (1.20.1: branch-wide customers, ADR-038), so devices that took their snapshot under the old rule reload once.

### 3.6 Resolve a conflict (manager)
```json
POST /api/v1/collections/6750…/resolve
Idempotency-Key: 5d2c…
{ "action": "post_to_plan", "erpPlanId": "P-60110", "reason": "Customer's older plan already settled in office; apply to new fan plan" }
```
→ `200 { "id": "6750…", "status": "posting", "resolution": { "action": "post_to_plan", "by": "6734b2…", "at": "…" } }`

### 3.7 Tag a customer
```json
PUT /api/v1/customers/6740…/tag
If-Match: W/"7"
{ "state": "tagged", "severity": "bad", "reasonCode": "plan_ended_unpaid", "reason": "Plan ended 10 Oct, three visits refused" }
```
→ `200 { "tag": { "state": "tagged", "severity": "bad", "setBy": "…", "setAt": "…" }, "eventId": "…" }` (or `state: "pending"` if approval mode).

### 3.8 Location batch
```http
POST /api/v1/location/points
Content-Encoding: gzip
{ "deviceId": "…", "points": [ { "t": "2026-11-15T05:01:10Z", "lat": 22.71012, "lng": 90.37051, "acc": 9.5, "spd": 7.2, "hdg": 181, "alt": 4, "act": "in_vehicle", "bat": 0.64, "chg": false, "mock": false } ] }
```
→ `200 { "accepted": 118, "rejected": [ { "index": 7, "reason": "LOW_ACCURACY" } ], "nextSampling": { "fastSec": 15, "slowSec": 45, "stillSec": 180 } }`

### 3.9 Daily target and leaderboard
```http
PUT /api/v1/targets/users/6740aa…
{ "amountPoisha": 2500000, "visits": 15, "effectiveFrom": "2026-12-01", "reason": "Larger area from December" }
```
→ `200` the staff row as it applies on 2026-12-01 (`source: "personal"`). An `effectiveFrom` before today → `422 BUSINESS_RULE` with `details.rule = TARGET_IN_PAST` (past days keep their target). `POST /targets/users/{id}/clear` hands the person back to the branch default from a date.

`GET /api/v1/reports/leaderboard?period=month&date=2026-11&metric=target_achievement`
```json
{ "branchId": null, "period": "month", "date": "2026-11", "metric": "target_achievement", "minPresentDays": 1,
  "items": [ { "rank": 1, "userId": "6740aa…", "name": "Rakib Hasan", "employeeCode": "FS014", "value": 1.08, "collectedPoisha": 21600000,
               "visitCredit": 118, "promisesKept": 9, "amountAchievement": 1.08, "presentDays": 12, "eligible": true, "me": false } ],
  "me": null }
```
Achievement values are fractions with two decimals (1.08 = 108 %) against the target up to today.

### 3.10 Map pins (1.11.0)
A manager drops the pin on the map:
```http
POST /api/v1/customers/6731…/location
{ "clientId": "01936f0e-…", "lat": 22.73012, "lng": 90.38011, "note": "From the shop sign board" }
```
→ `201 { "id": "6741…", "status": "approved", "location": { "lat": 22.73012, "lng": 90.38011, "status": "overridden", "source": "overlay" } }`; the same `clientId` again → `200` with the same body.

A field staff member picks the pin on the map (the phone was 180 m away):
```http
POST /api/v1/customers/6731…/location-proposals
{ "clientId": "01936f0f-…", "method": "map", "geo": { "lat": 22.7112, "lng": 90.3712, "accuracyM": 0 },
  "deviceGeo": { "lat": 22.7128, "lng": 90.3712, "accuracyM": 14 }, "note": "Blue gate behind the mosque" }
```
→ `201 { "id": "6742…", "status": "approved" }` when the customer had no usable pin and `customers.staffPinApproval` is `when_missing` (default); otherwise `"status": "pending"` until a manager decides. The same body goes through `/sync/push` as mutation `location_proposal` (+ `customerId`).

1.39.0 (FR-CUS-020, ADR-052): the same call by a super admin or branch manager (anyone holding `customer.location.approve` for the customer's branch) moves the pin at once, even when the customer already had one:
→ `201 { "id": "6743…", "status": "approved", "direct": true }`. Field staff get `"direct": false`. On `/sync/pull` the `location_proposal` item carries `status: approved`, `direct: true` and `decider` = the caller.

### 3.9b Paid this month (1.29.0, FR-CUS-019)
Customers of one branch who have not paid anything this Dhaka month, longest overdue first, with the count:
```http
GET /api/v1/customers?branchId=6730…&paidThisMonth=no&sort=-daysOverdue&includeTotal=true
```
→ a normal `CustomerPage`; every row's `activity.paidPoisha` and `activity.pendingPoisha` are 0. `paidThisMonth=yes` gives the others (an ERP payment dated this month, or a field collection of this month not yet in the ERP). Works on `/customers/map` too; any other value is a 400.

### 3.9b2 Who did this month's work (1.44.0, FR-CUS-021)
Every customer row, detail and sync `customer` item carries the names behind `activity`:
```json
"activity": {
  "month": "2026-11", "visitCount": 2, "visitedToday": true, "lastVisitAt": "2026-11-15T04:00:00.000Z",
  "paidPoisha": 65000, "lastPaidDate": "2026-11-12", "pendingPoisha": 50000,
  "promisesMade": 2, "promisesKept": 0, "promisesBroken": 0,
  "visitedBy": [ { "userId": "6702…", "name": "Sumon Mia", "count": 1, "lastAt": "2026-11-15T04:00:00.000Z" },
                 { "userId": "6701…", "name": "Rakib Hasan", "count": 1, "lastAt": "2026-11-15T03:30:00.000Z" } ],
  "paidBy": [ { "name": "Rakib Hasan", "source": "staff", "userId": "6701…", "amountPoisha": 50000, "lastDate": "2026-11-15", "pending": true },
              { "name": "Office Clerk", "source": "erp_referrer", "amountPoisha": 20000, "lastDate": "2026-11-12", "pending": false },
              { "name": "Rakib Hasan", "source": "staff", "userId": "6701…", "amountPoisha": 30000, "lastDate": "2026-11-10", "pending": false },
              { "name": "Unlinked Collector", "source": "collector_name", "amountPoisha": 10000, "lastDate": "2026-11-08", "pending": false },
              { "name": "", "source": "unknown", "amountPoisha": 5000, "lastDate": "2026-11-02", "pending": false } ],
  "promisedBy": [ { "userId": "6703…", "name": "Manager A", "count": 1, "lastAt": "2026-11-15T05:00:00.000Z" },
                  { "userId": "6701…", "name": "Rakib Hasan", "count": 1, "lastAt": "2026-11-15T03:31:00.000Z" } ],
  "lastVisitByName": "Sumon Mia", "lastPaidByName": "Rakib Hasan"
}
```
`paidBy` entries with `pending: false` add up to `paidPoisha`, those with `pending: true` to `pendingPoisha`; never add the two. The home list says "promised by" from `openPromise.createdByName` (filled on list rows since 1.44.0). The row also has `lastVisitByName` (who made the visit at `lastVisitAt`), and each `payments[]` item has `referrerName` (the ERP referrer employee, null without one).

### 3.9c Deposit detail and the promise behind a cash line (1.30.0, FR-CASH-008)
```http
GET /api/v1/cash/deposits/6745…/collections
```
→ `{ "deposit": { "id": "6745…", "amountPoisha": 600000, "status": "pending", "userName": "Rakib Hasan", … }, "coveredPoisha": 600000, "unmatchedPoisha": 0,
  "items": [ { "collectionId": "6740…", "receiptNo": "BRL01-FS014-261115-0002", "businessDate": "2026-11-15", "customer": { "id": "6731…", "code": "100246", "name": { … } }, "erpPlanId": "9921", "amountPoisha": 500000, "inHandPoisha": 0, "coveredPoisha": 500000, "status": "posted",
                 "promise": { "id": "6744…", "promisedDate": "2026-11-15", "promisedAmountPoisha": 500000, "status": "kept", "onTime": true } },
               { "…": "the next collection, covered in part", "amountPoisha": 350000, "coveredPoisha": 100000, "promise": null } ], "generatedAt": "…" }`
The same `promise` field is on every line of `GET /cash/me/collections` and `/cash/positions/{id}/collections`.

### 3.9d Who did it, for the whole branch (1.31.0, FR-ACT-002, ADR-046)
Staff read every visit, promise, collection and pin of their branch, each with the person who did it. Writes stay with the owner.
```http
GET /api/v1/visits?customerId=6731…          (field_staff of the same branch)
```
→ `{ "items": [ { "id": "6746…", "userId": "6720…", "userName": "Rakib Hasan", "outcome": "promised", … } ] }`
- `Visit.userName`, `Promise.ownerName` (the customer's assignee), `Promise.createdBy` + `createdByName` (who made it), `Collection.collector {id,name}` (unchanged), `OwnLocationProposal.proposer {id,name}` / `decider {id,name}|null` / `direct`.
- Sync: visit, promise, collection and location_proposal changes now reach every device of the branch (`fanoutBranchId`); each loader still applies the caller's scope, so another branch gets a tombstone. `GET /sync/bootstrap` brings the branch's last 60 Dhaka days (promises: open ones too; collections now have a snapshot; location_proposal: pending and the last 60 days, at most 500).
- Devices that synced before 1.31.0 get `410 CURSOR_EXPIRED` once (resync floor `branch-wide-activity`) and take a fresh snapshot; the outbox is kept.
- Changing a colleague's record (visit checkout, promise cancel, collection void/resolve) answers `404`.

### 3.9d Call the manager about a collection problem (1.105.0, FR-COL-019)
A staff member opens a conflict card and taps "call manager". The branch comes from the token.
```
GET /api/v1/collections/contacts
→ 200 { "branchId": "6742…", "items": [ { "userId": "6743…", "name": { "bn": "…", "en": "Manager A" }, "phone": "+8801700000002", "tier": "branch" } ] }
```
`tier: area` appears only when the branch has no manager of its own. The phone is shown by default (owner decision 2026-12-14, OD-45). When the owner switches `collections.shareManagerPhone` off (org-wide or per branch) `phone` is null: show the name and offer an in-app request instead of a call.

### 3.9e Withdraw or correct a cash collection, delete a deposit (1.32.0, FR-COL-016, FR-CASH-009)
```http
POST  /api/v1/collections/6750…/withdraw     { "reason": "wrong customer" }      (collection.withdraw, own cash only)
PATCH /api/v1/collections/6750…              { "amountPoisha": 350000, "note": "corrected" }   (collection.edit)
POST  /api/v1/cash/deposits/6751…/delete     { "reason": "entered twice by mistake" }          (cash.deposit.delete)
```
- Withdraw → `200` the collection with `status: "voided"` and `voided {by, at, reason}`; a repeat by the same person answers the same. Edit → `200` the collection; the same values again change nothing.
- `409 INVALID_STATE` `details.reason`: `NOT_CASH`, `COVERED_BY_DEPOSIT` (a pending or verified deposit covers it), `NOT_EDITABLE` (edit: not `received`, or the ERP already got an attempt), `ALREADY_POSTED_OR_CLOSED`, `USE_RESOLVE` (status `conflict`), `POSTING_IN_PROGRESS`, `STATUS_CHANGED`. A deposit that is already `rejected` or `deleted` → `NOT_DELETABLE`. Another staff member's collection is `404`.
- Deposit `status` gains `deleted` with `deletedBy`, `deletedAt`, `deleteReason`; it counts in no total and covers no collection. The depositor gets a notification of type `cash.deposit.deleted`; a collection voided by the office (not by its collector) notifies the collector with type `collection.voided`.
- Offline: sync mutation entities `collection_withdraw` `{ collectionId | clientId, reason? }` and `collection_edit` `{ collectionId | clientId, amountPoisha?, note?, payerName? }` (send after the collection; `clientId` resolves the collector's own collection).

### 3.9f Photos in Cloudinary; deleting photos (1.37.0, FR-MED-002..004, ADR-050)
```http
GET  /api/v1/media/purge/preview                     (media.delete; default before = this Dhaka month)
→ 200 { "before": "2026-12", "cutoff": "2026-11-30T18:00:00.000Z", "today": "2026-12-06", "kinds": ["selfie","visit_photo","location_proof"],
        "includeMoneyProofs": false, "months": [{ "month": "2026-10", "count": 412, "bytes": 98304000 }, { "month": "2026-11", "count": 388, "bytes": 91750400 }],
        "total": { "count": 800, "bytes": 190054400 }, "suggest": true }
POST /api/v1/media/purge { "before": "2026-12", "confirmText": "DELETE 2026-12" }
→ 200 { "deleted": 200, "bytes": 47513600, "remaining": 600 }     … repeat until "remaining": 0
POST /api/v1/attendance/photos/delete { "userId": "6740…", "date": "2026-11-21", "reason": "privacy request" }
→ 200 { "deleted": 2, "events": [{ "id": "…", "type": "work_in", "selfieMediaId": null, "selfieDeleted": { "at": "2026-11-22T06:10:00Z", "by": "6739…", "byName": "Owner" }, … }] }
```
- A wrong `confirmText` → `422 BUSINESS_RULE` `details.rule = CONFIRM_TEXT_MISMATCH` (`details.expected` names the text); a month after the current one → `422` `NOT_A_PAST_MONTH`. Deposit slips and refund proofs only with `includeMoneyProofs: true`.
- `GET /media/{id}/url` of a deleted photo → `404 NOT_FOUND` `details { reason: "MEDIA_DELETED", deletedAt, deletedByName }`; `POST /media/upload-url` with the same file → `409 INVALID_STATE` `MEDIA_DELETED`.
- With Cloudinary configured, `GET /media/{id}/url` of a copied photo returns `https://api.cloudinary.com/v1_1/<cloud>/image/download?public_id=…&format=jpg&type=authenticated&timestamp=…&expires_at=…&api_key=…&signature=…` (5 minutes). Before the copy, the link points at the server's store as before.

### 3.9g Map places (1.38.0, FR-PLC-001..006, ADR-051; all branches since 1.42.0, ADR-054)
```http
POST /api/v1/places   (place.create)
{ "clientId": "2f0c…", "name": "Karim Store", "icon": "shop", "note": "Blue gate, next to the tea stall", "location": { "lat": 22.7012, "lng": 90.3711 } }
→ 201 { "id": "6752…", "clientId": "2f0c…", "branchId": "6731…", "name": "Karim Store", "icon": "shop", "note": "Blue gate, next to the tea stall",
        "location": { "lat": 22.7012, "lng": 90.3711 }, "status": "active", "version": 1, "pendingMove": null, "lastMoveDecision": null,
        "createdBy": { "id": "6740…", "name": "Rakib Hasan" }, "updatedBy": { "id": "6740…", "name": "Rakib Hasan" },
        "createdAt": "2026-11-22T04:00:00.000Z", "updatedAt": "2026-11-22T04:00:00.000Z", "deletedAt": null, "deleteReason": null,
        "events": [{ "type": "created", "by": { "id": "6740…", "name": "Rakib Hasan" }, "at": "2026-11-22T04:00:00.000Z", "note": null, "from": null, "to": { "lat": 22.7012, "lng": 90.3711 } }] }
GET   /api/v1/places?bbox=90.36,22.69,90.38,22.71&q=karim&icon=shop            (place.view; every branch's places since 1.42.0; `branchId` only narrows)
PATCH /api/v1/places/6752…   If-Match: W/"1"   { "name": "Karim General Store" }  (creator, or place.manage; `location` only with place.manage)
POST  /api/v1/places/6752…/move-request   { "clientId": "91ab…", "location": { "lat": 22.7022, "lng": 90.3711 }, "reason": "The shop is across the road" }
→ 201 { …, "location": { "lat": 22.7012, "lng": 90.3711 }, "pendingMove": { "location": { "lat": 22.7022, "lng": 90.3711 }, "requestedBy": { "id": "6741…", "name": "Sumon Mia" },
        "requestedAt": "…", "reason": "The shop is across the road", "distanceM": 111 } }
GET   /api/v1/places/move-requests          (place.manage) → { "items": [ Place, … ] } oldest request first
POST  /api/v1/places/6752…/move-request/decision { "decision": "reject", "reason": "The gate is on this side" }   (place.manage)
DELETE /api/v1/places/6752…?reason=Shop%20closed%20down                                                        (place.manage)
```
- A repeat of the same `clientId` (create or move request) answers `200` with the place as it is; a field staff member editing someone else's place or sending `location` → `403 FORBIDDEN` `details { permission: "place.manage", reason: NOT_OWNER | MOVE_NEEDS_MANAGE }`.
- `409 INVALID_STATE` `details.reason`: `MOVE_PENDING` (another open request), `NO_PENDING_MOVE`, `PLACE_DELETED` (office only; staff get 404), `PLACE_CHANGED` (lost a race, read again). `412` stale `If-Match`. `422 BUSINESS_RULE`: `OUTSIDE_BANGLADESH`, `MOVE_TOO_SHORT` (< 5 m), `REASON_REQUIRED` (reject under 5 characters).
- Offline: sync mutations `place` (PlaceCreate), `place_edit` `{ placeId | placeClientId, name?, icon?, note?, location? }` (`location` since 1.43.0: a direct move, place.manage only, same rules as PATCH; otherwise the item is rejected `FORBIDDEN` `MOVE_NEEDS_MANAGE`), `place_move_request` `{ placeId | placeClientId, clientId, location, reason? }`; results carry `entityId` (the server id) and `version`. Sync entity `place` goes to every device of every branch (1.42.0); a deleted place arrives as `op: delete`, `reason: deleted`.
- Notifications: `place.move_request` (to everyone with `place.manage` in any branch since 1.42.0, `data.placeId`), `place.move_decided` (to the requester, `data { placeId, decision }`). Inbox item type `place.move_request`, link `/places/move-requests`, shown to every `place.manage` holder in any branch (1.42.0).
- 1.42.0 (ADR-054): a place needs no branch. `branchId` in the create body is ignored (no more `PLACE_INVALID_BRANCH`); `Place.branchId` is the adder's first branch for information (`''` when none). Office actions with `place.manage` work on any branch's place; staff edit rules are unchanged.

### 3.9h Dashboard, follow-ups, possible customers, attendance exemption (1.45.0, FR-DSH-002, FR-PRM-006, FR-PRO-001, FR-ATT-014)
```http
GET /api/v1/dashboard/overview?branchId=6731…&from=2026-11-01&to=2026-11-23   (report.view)
→ 200 { …fields of 1.44.0…, "range": { "from": "2026-11-01", "to": "2026-11-23", "days": 23 },
        "collections": { "today": { "amountPoisha": 220000, "count": 3, "link": { "path": "/collections", "query": { "branchId": "6731…", "from": "2026-11-23", "to": "2026-11-23" } } },
                         "byMethod": [ { "method": "cash", "amountPoisha": 1800000, "count": 41, "link": { "path": "/collections", "query": { "branchId": "6731…", "from": "2026-11-01", "to": "2026-11-23", "method": "cash" } } } ], … },
        "promiseStats": { "brokenWithoutFollowUp": { "count": 4, "link": { "path": "/promises", "query": { "branchId": "6731…", "from": "2026-11-01", "to": "2026-11-23", "brokenWithoutFollowUp": "true" } } }, "keptRate": 0.62, … },
        "attendanceToday": { "present": { "count": 12, "link": { "path": "/attendance/days", "query": { "from": "2026-11-23", "to": "2026-11-23" } } }, … }, … }

POST /api/v1/promises   (promise.create; also sync mutation `promise`)
{ "clientId": "0193…", "customerId": "6750…", "promisedDate": "2026-11-27", "promisedAmountPoisha": 150000, "followUpOf": "6761…" }
→ 201 { "id": "6770…", "followUpOf": "6761…", "followUpId": null, "attempt": 2, "chainRootId": "6761…", "status": "open", … }
→ 422 { "code": "BUSINESS_RULE", "details": { "rule": "PROMISE_FOLLOW_UP_INVALID", "reason": "NOT_BROKEN", "followUpOf": "6761…" } }
GET  /api/v1/promises?brokenWithoutFollowUp=true&from=2026-11-01&to=2026-11-23
GET  /api/v1/promises?from=2026-11-23&to=2026-11-30&createdBy=6740…          (next 7 days, made by one person)

POST /api/v1/prospects   (prospect.create; also sync mutation `prospect`)
{ "clientId": "0193…", "name": "Jamal Uddin", "phones": [ { "number": "01712345678" } ], "address": "Near the ghat", "location": { "lat": 22.70, "lng": 90.37, "accuracyM": 12 } }
→ 201 { "id": "6780…", "status": "new", "phones": [ { "number": "+8801712345678", "label": null } ], "createdBy": { "id": "6740…", "name": "Rakib Hasan" }, "history": [ { "status": "new", … } ], "version": 1, … }
PATCH /api/v1/prospects/6780…            { "status": "contacted", "reason": "Called, will visit the shop" }   (prospect.manage)
POST  /api/v1/prospects/6780…/convert    { "erpCustomerCode": "BRL01-100245" }                                  (prospect.manage)
POST  /api/v1/prospects/6780…/reopen     { "reason": "Bought once, wants a second item" }                       (prospect.manage)
GET   /api/v1/prospects?status=new&from=2026-11-01&to=2026-11-23&q=jamal
```
- `link` opens the list behind a number: `GET /api/v1{path}?{query}`. A few lists lack an exact filter (collections take one status; attendance days have no status filter); the link then opens the nearest list.
- `attendanceRequired` (login, refresh, `/auth/me`, sync bootstrap/pull): false → the app hides attendance. Super admins hold `attendance.exempt`.
- `GET /inbox` and `GET /activity` take `from` / `to` (inclusive Dhaka dates). Visit rows carry `businessDate` and `checkInLocalTime` ("HH:mm").
- `POST /media/upload-url`: `capturedAt` without `Z`/offset is read as Asia/Dhaka time.

### 3.9i Customer list pages of up to 1000 and page jumps (1.46.0, FR-CUS-022)
```http
GET /api/v1/customers?limit=1000&offset=2000&sort=name&includeTotal=true      (customer.view; page 3 of 1000)
→ 200 { "items": [ …1000 CustomerListItem… ], "nextCursor": "eyJvIjozMDAwfQ", "total": 4312, "invoiceTotals": { … } }
GET /api/v1/customers?limit=500&offset=1500&filter=overdue&branchId=6731…     (page 4 of 500, any filter)
GET /api/v1/customers?limit=100&offset=99999                                 → 200 { "items": [], "nextCursor": null }
GET /api/v1/customers?limit=1001  |  ?offset=-1  |  ?offset=1.5              → 400 VALIDATION_FAILED
```
- `offset` is 0-based (page N of size L = `offset=(N-1)*L`) and wins over `cursor`; without it the cursor works as before. `nextCursor` is still returned, so "next page" keeps working for existing clients. Default `limit` stays 50.
- Every sort ends with `_id`, so pages never overlap or skip a row while the data does not change (rows that change between two calls can move, as with any offset pager). `sort=distance` pages only the nearest 2000 in the radius.
- `total` (with `includeTotal=true`) is the exact number of matches; it was capped at 10,000 before.

### 3.9j Device approvals (1.47.0, FR-AUTH-007, ADR-064)
```
GET  /api/v1/devices?userId=6734a1…   → [ { "id": "6742b0…", "deviceId": "a1b2…", "model": "Redmi 9A", "androidVersion": "android 10",
                                           "status": "pending_approval", "likelyReinstall": true, … },
                                         { "id": "6731ff…", "status": "active", "likelyReinstall": false, … } ]
POST /api/v1/devices/6742b0…/approve  → 200 { "id": "6742b0…", "status": "active" }   (old active phone unbound, its sessions end)
POST /api/v1/devices/6742b0…/approve  → 200 { "id": "6742b0…", "status": "active" }   (again: nothing changes)
```
Who is bound (1.51.0, ADR-069): on `client: app`, every role **except** the roles in setting `devices.multiDeviceRoles` (default `["super_admin"]`); a role added later is bound without editing the setting. `client: web` is never bound. `devices.bindRoles` is deprecated (still listed by `GET /settings`, no longer read).
```
PATCH /api/v1/settings { "changes": { "devices.multiDeviceRoles": ["super_admin"] }, "reason": "…" }   (array of role names; unknown role → 400)
POST  /api/v1/auth/login  (branch manager, 2nd phone)  → 403 { "code": "DEVICE_NOT_APPROVED", "details": { "pendingDeviceId": "…", "status": "pending_approval", "maxActiveDevices": 1 } }
POST  /api/v1/auth/logout (super admin, phone 1)       → 204   (phone 1's session and tracking token end; phone 2 keeps both)
```
A user who already had more active devices than `devices.maxPerUser` (rows made by the push-token registration while their role was not bound) keeps the phone they log in with; the others are unbound, their sessions end, and their next login is a pending device (audit `device.unbound`, reason `device_limit`).
- `likelyReinstall` is false unless the setting `devices.reinstallHintIdleDays` is above 0: then it is true for a pending device with the same model and Android version as the user's only active device, when that device was not seen for that many days. Only a hint; the admin still approves.

### 3.9k Area manager (1.48.0, FR-USER-003, ADR-065)
```
POST /api/v1/users  (super admin)  { "name": { "en": "Area Manager", "bn": "এরিয়া ম্যানেজার" }, "phone": "01700000007",
                                     "role": "area_manager", "branchIds": ["6731…"], "employeeCode": "AM001" }
→ 201 { "user": { "role": "area_manager", "branchIds": ["6731…"], … }, "temporaryPassword": "…" }
POST /api/v1/users/6734…/reset-password  (area manager) → 403 { "code": "FORBIDDEN", "details": { "permission": "user.manage" } }
PUT  /api/v1/rbac/overrides/user/<areaManagerId> { "changes": [ { "key": "user.manage", "effect": "allow" } ], "reason": "…" }
→ 422 { "code": "BUSINESS_RULE", "details": { "rule": "PERMISSION_NOT_GRANTABLE", "key": "user.manage", "role": "area_manager" } }
GET  /api/v1/rbac/permissions → [ { "key": "settings.manage", "defaults": { "super_admin": true }, "neverFor": ["area_manager"], … }, … ]
```
- Scope is every branch (like the super admin); `branchIds[0]` is only the home branch. Permissions: the AM column of 02-requirements §3.1. Device-bound in the staff app since 1.51.0 (ADR-069: every role except `devices.multiDeviceRoles`, default `["super_admin"]`); web logins are not bound.

### 3.9l Requests / tickets (1.48.0, FR-REQ-001..006, ADR-066)
```
POST /api/v1/requests  (or sync mutation `request`)
{ "clientId": "5f0c…", "type": "complaint", "priority": "important", "title": "Customer threatened me",
  "body": "At the bazaar shop, 11:00", "customerId": "6741…", "photoMediaIds": ["6750…"] }
→ 201 { "id": "6760…", "status": "open", "level": "super_admin", "currentQueue": "super_admin", "assignee": null,
        "timeline": [ { "id": "…", "kind": "created", "at": "2026-11-24T05:00:00.000Z", "actor": { "id": "6734…", "name": "Rakib Hasan" },
                        "note": null, "from": null, "to": { "queue": "super_admin", "user": null }, "status": { "from": null, "to": "open" } } ], … }
POST /api/v1/requests/6760…/assign   { "userId": "6735…", "note": "Visit with him tomorrow" }
→ 200 { "status": "in_progress", "currentQueue": "assignee", "level": "super_admin", "assignee": { "id": "6735…", "name": "Sumon Mia" }, … }
POST /api/v1/requests/6760…/comment  { "clientId": "8a1e…", "text": "Going at 10" }        (or sync mutation `request_comment`
                                                                                          { "requestClientId": "5f0c…", "clientId": "8a1e…", "text": "…" })
POST /api/v1/requests/6760…/resolve  { "note": "Spoke with the customer and his family" }  → 200 { "status": "resolved", … }
POST /api/v1/requests/6760…/forward  { "queue": "area_manager", "note": "…" }             → 409 INVALID_STATE (reason REQUEST_RESOLVED)
GET  /api/v1/requests?status=open,in_progress,forwarded,reopened&queue=area_manager&from=2026-11-01&to=2026-11-24
→ 200 { "items": [ … ], "nextCursor": null, "total": 3, "counts": { "open": 2, "in_progress": 0, "forwarded": 1, "resolved": 4, "closed": 1, "reopened": 0 } }
```
- `level` = who is responsible (set by priority, changed by forwarding to a queue); `currentQueue` = where it waits now. At `super_admin` level only `request.important.manage` moves, resolves or closes it (else 403 FORBIDDEN `details.permission = request.important.manage`); the assignee may resolve; the creator may reopen or close their own.
- `409 INVALID_STATE` `details.reason`: `REQUEST_RESOLVED`, `REQUEST_CLOSED`, `REQUEST_OPEN` (reopen of an open request), `REQUEST_CHANGED` (lost a race: read again). `422 BUSINESS_RULE` `REQUEST_INVALID_TARGET` (forward/assign to an unknown or inactive user, or one without request.create / request.manage).
- Dashboard: `requestStats { areaManagerQueue, superAdminQueue, assigned, importantOpen }`, each `{ count, link }` to `GET /requests`.

### 3.9m Audit log by Dhaka date (1.48.0, FR-AUD-003)
```
GET /api/v1/audit?from=2026-11-24&to=2026-11-24&action=request.*&branchId=6731…
```
- A date is inclusive Asia/Dhaka: `from` = 00:00 Dhaka (18:00 UTC the day before), `to` = the end of that Dhaka day. A date-time is still an exact instant. `from` after `to`, or anything else → 400.

### 3.9n Tracking token for the native location service (1.49.0, FR-LOC-013, ADR-067)
```http
POST /api/v1/location/tracking-token          (Bearer access token of the app session, X-Device-Id)
→ 200 { "token": "trk_3q2X…", "expiresAt": "2026-11-27T04:00:00.000Z" }

POST /api/v1/location/points                  (from LocationTrackingService, app closed, access token long expired)
Authorization: Tracking trk_3q2X…
Content-Encoding: gzip
{ "deviceId": "<same device>", "points": [ … ] }
→ 200 { "accepted": 1, "rejected": [], "nextSampling": { … } }
```
- Any other route with that header → `401 { "code": "UNAUTHENTICATED", "details": { "reason": "TRACKING_TOKEN_NOT_ALLOWED" } }`.
- Rotated, revoked (logout, password reset, deactivation, device unbind, session ended), session or user gone, device not approved → `401 … "reason": "TRACKING_TOKEN_INVALID"`; past `expiresAt` → `"TRACKING_TOKEN_EXPIRED"`. The native service does **not** refresh: it keeps the points buffered and retries with whatever token is stored at the next cycle.
- A web session or an app session without a device → `403 FORBIDDEN { "reason": "APP_ONLY" }`; no `attendance.record` → `403 FORBIDDEN { "permission": "attendance.record" }`.

### 3.9o Bad-tag border in every list: tag on map pins and global search (1.52.0, FR-TAG-009)
Every customer list draws a red border for a customer tagged `bad` or `legal` (not `watch`), with a colour per `reasonCode`. List rows already carry `tag`; since 1.52.0 map pins and customer hits of global search carry the same three fields as a `TagSummary`:
```http
GET /api/v1/customers/map?bbox=90.30,22.65,90.42,22.75&zoom=15
```
→ `{ "pins": [ { "id": "6731…", "lat": 22.71, "lng": 90.37, "status": "overdue", "name": "…", "outstandingPoisha": 850000, "tagged": true, "tag": { "state": "tagged", "severity": "bad", "reasonCode": "plan_ended_unpaid" }, "payState": "bad", "missedCount": 3 } ], "clusters": [] }`
```http
GET /api/v1/search?q=100245&types=customer
```
→ `[ { "type": "customer", "id": "6731…", "title": "…", "subtitle": "BRL01-100245 · 01711…", "tag": { "state": "tagged", "severity": "legal", "reasonCode": "other" } } ]`

Untagged → `"tag": { "state": "none" }`; waiting for approval → `{ "state": "pending" }` (no severity/reasonCode). `tagged` on the pin is unchanged. User and receipt hits have no `tag`. Scope is unchanged: a customer out of the caller's scope is not in the result at all, so neither is its tag. Reason text and author stay on `GET /customers/{id}`.

### 3.9p Promise cycles, the broken list and promise history (1.54.0, FR-PRM-007, ADR-072)
```http
GET /api/v1/customers?filter=promise_broken&limit=50          (customer.view; newest break first unless `sort` is sent)
→ 200 { "items": [ { "id": "6750…", "name": { … }, …fields of 1.53.0…,
          "promiseCycle": { "state": "broken", "resolvedBy": null, "brokenDate": "2026-11-27", "daysSinceBroken": 3,
                            "breakCount": 2, "paidAfterLatestPromise": false,
                            "latest": { "id": "6771…", "status": "broken", "createdDate": "2026-11-24", "promisedDate": "2026-11-27",
                                        "promisedAmountPoisha": 150000, "paidTowardsPoisha": 0, "createdBy": "6740…", "createdByName": "Rakib Hasan" },
                            "month": { "month": "2026-11", "made": 2, "kept": 0, "partial": 1, "broken": 1 } } }, … ],
        "nextCursor": "…" }

GET /api/v1/customers/map?bbox=90.30,22.65,90.42,22.75&zoom=15&filter=promise_broken
→ 200 { "pins": [ { "id": "6750…", …, "promiseState": "broken" } ], "clusters": [] }

GET /api/v1/promises?customerId=6750…&limit=20                 (promise.view; full history, newest first, paged)
→ 200 { "items": [ { "id": "6772…", "status": "open", "createdDate": "2026-12-02", "promisedDate": "2026-12-05", "promisedAmountPoisha": 100000,
                     "paidTowardsPoisha": 0, "createdByName": "Rakib Hasan", "attempt": 3, "followUpOf": "6771…", "closedAt": null, "note": "After harvest", … },
                   { "id": "6771…", "status": "broken", "createdDate": "2026-11-24", "promisedDate": "2026-11-27", "closedAt": "2026-11-27T18:30:00.000Z", "attempt": 2, … } ],
        "nextCursor": "…" }
→ 404 NOT_FOUND when the customer is outside the caller's customer scope (unknown id too)

GET /api/v1/dashboard/overview → 200 { …, "promiseStats": { …, "customersPromiseBroken": { "count": 17, "link": { "path": "/customers", "query": { "filter": "promise_broken" } } } } }
```
- **State** comes from the customer's latest promise that is not cancelled or superseded, in any month: `open` (not judged yet) → `broken` (nothing paid) / `partial` (part paid) / `resolved` (kept). A payment dated on or after the promised date resolves `broken`; reaching the promised amount (payments since the promise was made) resolves `partial`. Payments = ERP payments (not removed, not to a returned invoice, FR-CUS-024) and field collections not in the ERP yet. A new promise makes the customer `open` again. A customer broken in November stays in the December list until they pay or promise again.
- **Grace 0** (1.54.0): a promise not kept by the end of its promised date is judged at 00:30 Dhaka the next day (setting `promises.graceDays`, default now 0).
- **Client rendering of the row marker** (both clients):

| `promiseCycle` | Marker |
|---|---|
| `open` and `paidAfterLatestPromise` | "Paid · promise open" (green tick + clock) |
| `open`, not `paidAfterLatestPromise`, `activity.paidPoisha` > 0 | two marks: "Paid earlier this month" and "Promise open" — never "kept" |
| `open`, nothing paid | "Promise open {latest.promisedDate}" |
| `broken` | red "Promise broken · {daysSinceBroken} d" (+ "×{breakCount}" when > 1) |
| `partial` | amber "Partly kept · {daysSinceBroken} d" |
| `resolved` / `none` | no promise marker |

- Phones: the `customer` sync item carries `promiseCycle`; it changes through the change feed when the state changes. Offline, add the Dhaka days passed since the item was stored to `daysSinceBroken`; when `month.month` is not the current month show the month counters as 0. Older servers omit `promiseCycle`: treat as `{ "state": "none" }`.
- History page: GET /promises?customerId= with `limit` / `cursor`; draw follow-up chains with `attempt` / `followUpOf`.

### 3.9q ERP changes reach FOS at once: webhook, force sync, fresh reload (1.56.0, FR-ERP-010..012, ADR-074)
```http
POST /api/v1/erp/webhook                         (called by the ERP only; no token; HMAC)
X-Field-Timestamp: 1796035200
X-Field-Event-Id: 0193a1c2-7d4e-7a10-9b2c-3f4e5d6c7b8a
X-Field-Signature: sha256=<hex HMAC-SHA256(ERP_WEBHOOK_SECRET, "1796035200" + "." + raw body)>
{ "id": "0193a1c2-7d4e-7a10-9b2c-3f4e5d6c7b8a", "type": "payment.created", "occurredAt": "2026-11-30T08:01:02.123Z", "customerId": 412, "paymentId": 7781, "branchId": 3 }
→ 200 { "received": true, "eventId": "0193a1c2-7d4e-7a10-9b2c-3f4e5d6c7b8a", "status": "applied" }   (types: sales_invoice.*, payment.*, installment_schedule.*, customer.* refresh; employee.* ignored)     customer fetched from the ERP, cached, in the change feed, phones pushed
→ 200 { …, "status": "queued" }      the ERP did not answer within 8 s (refresh queued in the outbox), or no customerId (next sync)
→ 200 { …, "status": "duplicate" }   this event id was handled in the last 7 days
→ 200 { …, "status": "ignored" }     employee.* or an unknown type
→ 401 UNAUTHENTICATED                bad/missing signature, or timestamp more than 300 s away
→ 404 NOT_FOUND                      ERP_WEBHOOK_SECRET not set (webhook off)

POST /api/v1/system/erp-sync  {}                                         (erp.sync; every branch, as before 1.56.0)
POST /api/v1/system/erp-sync  { "branchId": "6740…" }                    one FOS branch; out of scope → 404
POST /api/v1/system/erp-sync  { "customerId": "6750…" }                  one FOS customer, fetched live; out of scope → 404
→ 200 { "customers": 37, "branches": 1, "partial": false, "skipped": 0, "failedBranches": 0, "changes": 0,
        "scope": "branch", "lastSyncAt": "2026-11-30T08:02:11.000Z", "durationMs": 2311, "finishedAt": "2026-11-30T08:02:11.000Z" }
POST /api/v1/system/erp-sync  { "wait": false }
→ 202 { "queued": true, "scope": "all", "lastSyncAt": "2026-11-30T07:58:00.000Z" }
→ 400 VALIDATION_FAILED   branchId and customerId together

GET /api/v1/system/erp-sync/status                                       (erp.sync)
→ 200 { "lastSyncAt": "2026-11-30T08:02:11.000Z", "lagSec": 42, "lastRunAt": "2026-11-30T08:02:11.000Z",
        "lastWebhookAt": "2026-11-30T08:01:03.000Z", "webhookEnabled": true, "changesFeed": "available",
        "pending": { "refreshes": 0, "syncRequests": 0, "resumingBranches": 0 },
        "errors": [ { "scope": "branch:7", "message": "customers: ERP 500", "at": "2026-11-30T07:40:00.000Z", "consecutiveFailures": 2 } ] }

GET /api/v1/customers/6750…?fresh=true                                   (customer.view; scope as always)
→ 200 { …CustomerDetail…, "erpFetchedAt": "2026-11-30T08:03:00.000Z", "freshness": { "source": "erp", "erpFetchedAt": "2026-11-30T08:03:00.000Z" } }
→ 200 { …cached…, "freshness": { "source": "cache", "reason": "timeout", "erpFetchedAt": "2026-11-30T07:58:00.000Z" } }

GET /api/v1/sync/pull?cursor=s_1200&fresh=true                           (pull-to-refresh)
→ 200 { "changes": [ … ], …, "erpSync": { "ran": true, "partial": false, "lastSyncAt": "2026-11-30T08:03:05.000Z" } }
→ 200 { …, "erpSync": { "ran": false, "skipped": "recent", "lastSyncAt": "2026-11-30T08:02:40.000Z" } }
GET /api/v1/system/health → 200 { …, "erpWebhook": { "enabled": true, "lastReceivedAt": "2026-11-30T08:01:03.000Z" } }
```
- **Push to phones**: after a webhook event (and a catch-up from the ERP change list) the phones holding the customer (its assignee and the field staff of its branch where staff see the whole branch) get a **data-only** FCM message `{ "type": "sync", "reason": "erp", "customerId": "6750…" }` (collapse key `sync`; no title/body, not stored in the notification centre, not held back by quiet hours). The app runs `GET /sync/pull` when it gets one; nothing else. Older apps ignore it.
- **Pull-to-refresh**: send `fresh=true` only on a user's pull gesture, never on the periodic pull. A run is skipped when the last one ended less than `erp.freshPullMaxAgeSec` (default 60) ago; concurrent requests share one run. `erpSync.ran: false` with `skipped: "erp_unavailable"` still returns the normal pull.
- **Customer page**: `fresh=true` on the pull gesture of the customer page; show "as of {erpFetchedAt}" when `freshness.source` is `cache`.
- **Admin**: the header can show `lastSyncAt` / `lastWebhookAt` from `GET /system/erp-sync/status`; the "Sync from ERP" button can offer "this branch" / "this customer".

### 3.9y Secondary address (1.65.0, FR-CUS-025, ADR-081)
The ERP `address` stays as it is (label it "ERP"). Every customer item (list, detail, sync `customer`) adds:
```
"secondaryAddress": { "text": "Bazar Road, near the mosque", "addedBy": { "id": "6740…", "name": "Rakib Hasan", "branchCode": "BRL01" }, "addedAt": "2026-12-03T04:00:00Z", "updatedBy": null, "updatedAt": null, "source": "field" },
"secondaryAddressPending": { "requestId": "6790…", "kind": "edit", "text": "Bazar Road 12", "reason": "House number added", "requestedBy": { "id": "6741…", "name": "Sumon Mia", "branchCode": "BRL01" }, "requestedAt": "…", "offlineConflict": false }
```
Staff add (offline): `POST /sync/push` item `{ "mutationId": "0193…", "entity": "customer_secondary_address", "op": "create", "payload": { "customerId": "6750…", "clientId": "0193…", "action": "set", "text": "Bazar Road, near the mosque" } }`
→ `{ "result": "applied", "entityId": "6750…", "status": "added", "outcome": "added", "requestId": null }`.
Another staff member had added one first → `{ "result": "conflict", "status": "pending", "outcome": "requested", "requestId": "6790…", "conflict": { "code": "SECONDARY_ADDRESS_EXISTS", "message": { … } } }` (kept as an edit request, reason "Added offline while another address existed").
Change / remove: action `edit` (`text`, `reason`) or `remove` (`reason`), op `update`; REST `POST /customers/{id}/secondary-address/requests { "clientId", "kind": "edit"|"remove", "text"?, "reason" }` → 201 `SecondaryAddressResult { outcome: "requested", replayed, offlineConflict, request, secondaryAddress, secondaryAddressPending }`. Someone else's request pending → 409 `INVALID_STATE` `ADDRESS_REQUEST_PENDING`.
Office: `GET /customers/address-requests?branchId&status=pending` → `{ items: [SecondaryAddressChange + customer { id, name, code, address, secondaryAddress }] }`; `POST /customers/address-requests/{id}/approve { "note"? }` / `…/reject { "reason" }` → `{ request, secondaryAddress, secondaryAddressPending }`; `PUT /customers/{id}/secondary-address { "text", "reason" }` (reason required when one exists); `DELETE /customers/{id}/secondary-address?reason=Wrong%20customer`. History: `GET /customers/{id}/secondary-address/history` → `{ items: [SecondaryAddressChange] }`.

### 3.10a Pin colours and invoice viewer (1.14.0)
Yellow and orange pins of credit customers in view:
```http
GET /api/v1/customers/map?bbox=90.30,22.10,90.45,22.20&zoom=15&payState=missed_one,missed_many&invoiceKind=credit
```
→ `{ "pins": [ { "id": "6731…", "lat": 22.16, "lng": 90.42, "status": "overdue", "payState": "missed_one", "missedCount": 1, "name": "…", "outstandingPoisha": 600000, "tagged": false, "tag": { "state": "none" } } ], "clusters": [] }`. Zoomed out, each cluster has `worstPayState` and `payStates` (`{ "bad": 3, "on_track": 12 }`).

One installment line in `GET /customers/{id}` → `plans[].schedule[]`:
```json
{ "seq": 2, "dueDate": "2026-09-05", "amountPoisha": 516233, "paidPoisha": 516233, "outstandingPoisha": 0, "status": "paid",
  "paidOn": "2026-11-12", "daysLate": 68, "missed": false,
  "payments": [ { "erpPaymentId": "30411", "receiptNo": "PAY-20261014-00012", "date": "2026-10-14", "amountPoisha": 483767 },
                { "erpPaymentId": "30502", "receiptNo": "PAY-20261112-00031", "date": "2026-11-12", "amountPoisha": 32466 } ] }
```
A credit plan has `kind: "credit"`, `creditDueDate`, one schedule line on that date, and no `penalty`.

### 3.10b Staff see the whole branch, staff in several branches (1.19.0)
An admin lets a Barishal staff member also work in Patuakhali (the first branch stays the home branch):
```http
PATCH /api/v1/users/6740…
{ "branchIds": ["<BRL01 id>", "<PTK01 id>"], "reason": "covers Patuakhali too" }
```
→ `200` user. On the next `GET /sync/pull` that staff member's phone receives every Patuakhali customer (and loses them again when the branch is removed). `GET /customers` as that staff member lists both branches, each row with `"branch": { "id": "…", "code": "PTK01", "name": { "bn": "পটুয়াখালী", "en": "Patuakhali" } }` and `assignee` when someone owns it; `GET /customers?assignedTo=me` is their own work list. A branch that wants the old rule sets `PATCH /settings { "branchId": "…", "changes": { "customers.staffVisibility": "assigned" }, "reason": "…" }`.

### 3.11 Leave, holidays, shifts, notices, guarantor calls (1.12.0)
A staff member withdraws a request with wrong dates, then asks again:
```http
POST /api/v1/leave-requests/6750…/cancel
```
→ `200 { "id": "6750…", "status": "cancelled", "cancelledAt": "2026-11-17T12:40:00.000Z", "from": "2026-11-24", "to": "2026-11-26", "days": 3, … }`; a decided request → `409 INVALID_STATE` `ALREADY_DECIDED`.

A manager looks at who is on leave this month: `GET /leave-requests?from=2026-11-01&to=2026-11-30&status=approved` (requests overlapping the window). A rejected request carries `decisionReason` for the staff member.

The phone shows the staff member's own shift: `GET /attendance/me/shift` → `200 { "id": "default", "name": "Default", "start": "09:00", "end": "18:00", "weeklyOff": [5], "lateGraceMin": 15, "maxBreakMin": 60, "breakWindows": [] }`; holidays that apply to them: `GET /calendar/holidays?year=2026&branchId=…`. An admin deletes a holiday entered by mistake: `DELETE /calendar/holidays/6760…` → `204`.

What staff are doing (1.28.0): `GET /activity?limit=30` → `200 { "items": [{ "id": "67a0…", "type": "collection", "at": "2026-11-15T04:02:00.000Z", "branchId": "6701…", "actor": { "id": "6702…", "name": { "bn": "রাকিব হাসান", "en": "Rakib Hasan" }, "employeeCode": "FS014" }, "customer": { "id": "6710…", "name": { … }, "code": "C-100246" }, "entity": "collection", "entityId": "6750…", "data": { "amountPoisha": 150000, "method": "cash" }, "unseen": true }, …], "unseen": 4, "seenAt": null, "nextCursor": null }`; the admin opened the bell: `POST /activity/seen` → `200 { "seenAt": "…", "unseen": 0 }`.

Where the cash in hand came from (1.27.0): `GET /cash/positions/6702…/collections` → `200 { "userId": "6702…", "userName": "Rakib Hasan", "onHandPoisha": 350000, "pendingDepositsPoisha": 600000, "count": 2, "items": [{ "collectionId": "6750…", "receiptNo": "BRL01-FS014-261115-0004", "recordedAt": "2026-11-15T03:10:00.000Z", "businessDate": "2026-11-15", "customer": { "id": "6710…", "name": { "bn": "…", "en": "…" }, "code": "C-100246" }, "erpPlanId": "9001", "amountPoisha": 100000, "inHandPoisha": 100000, "status": "received" }, { …, "amountPoisha": 350000, "inHandPoisha": 250000 }], "generatedAt": "…" }`; the staff member's own list: `GET /cash/me/collections`.

The collection board (1.26.0): `GET /reports/collection-board?period=month` → `200 { "period": "month", "month": "2026-11", "scope": "all", "branchId": null, "generatedAt": "2026-11-21T04:00:00.000Z", "items": [{ "rank": 1, "userId": "6702…", "name": { "bn": "রাকিব হাসান", "en": "Rakib Hasan" }, "employeeCode": "FS014", "role": "field_staff", "branchId": "6701…", "postedPoisha": 220000, "count": 3, "me": true }, …], "me": { "rank": 1, "of": 2, "postedPoisha": 220000 } }`; all time: `?period=all` (`"month": null`). Money still pending in the ERP is not in `postedPoisha`.

Duty hours per branch (1.25.0). A branch that works every day and has a long Friday break: `PATCH /settings { "branchId": "6701…", "changes": { "attendance.defaultShift": { "start": "09:00", "end": "18:00", "weeklyOff": [], "lateGraceMin": 15, "maxBreakMin": 60, "breakWindows": [{ "weekday": 5, "start": "12:30", "end": "15:30" }] } }, "reason": "Friday break, no weekly off day" }` → `200`. A branch whose off day is Saturday sends `"weeklyOff": [6]` and no window. A wrong value → `400 VALIDATION_FAILED` with the part named (`attendance.defaultShift.breakWindows.0.end`). A Friday in the first branch with a break from 12:30 to 15:30 and work-out at 20:00: `{ "breakMin": 180, "overBreakMin": 0, "overtimeMin": 120, "flags": ["overtime"], … }`. The month: `GET /attendance/summary?month=2026-11` → rows with `"late": 2, "lateAbsences": 1, "overtimeMin": 120, "overtimeDays": 1, "offDaysWorked": 0, "overBreakMin": 0, …`.

Small and big late (1.55.0, FR-ATT-015, ADR-073). Shift 09:00, grace 15, `attendance.bigLateAfterMin` 120: in at 09:15 → `lateKind: "none"`, `lateMin: 0`; 09:16 → `small`, 16; 10:59 → `small`, 119; 11:00 → `big`, 120, `halfDay: true`, flag `half_day`. A day row (`GET /attendance/days`, `GET /attendance/me/today`, sync `attendance_day`):
```json
{ "userId": "6702…", "businessDate": "2026-11-18", "status": "late", "firstIn": "2026-11-18T05:05:00.000Z", "lateMin": 125, "lateKind": "big", "halfDay": true, "flags": ["half_day"], … }
```
The month (`GET /attendance/summary?month=2026-11`, one item; the staff app reads its own with `GET /attendance/me/month?month=2026-11` → `{ "month", "days": [AttendanceDay], "summary": <row or null>, "rules": { "bigLateAfterMin": 120, "smallLatesPerAbsent": 3, "bigLateIsHalfDay": true } }`): 4 small lates and 3 big lates →
```json
{ "late": 7, "smallLateCount": 4, "bigLateCount": 3, "bigLateHalfDays": 3, "smallLateAbsences": 1, "bigLateAbsentDays": 1.5, "lateDeductionDays": 2.5, "lateAbsences": 2, … }
```
`lateAbsences` (older clients) = floor(`lateDeductionDays`). The counters start again on the 1st (Dhaka); the 4th small late does not carry over.

The whole month in the staff app (1.80.0, FR-ATT-019). On 9 December (Dhaka) `GET /attendance/me/month?month=2026-12` also returns the server's business date and the dates still to come, with the kind of day each will be (Fridays off, 16 December a holiday, approved leave on the 22nd):
```json
{ "month": "2026-12", "today": "2026-12-09", "days": [ { "businessDate": "2026-12-01", … }, …, { "businessDate": "2026-12-09", "status": "on_duty", … } ], "upcoming": [ { "businessDate": "2026-12-10", "kind": "working" }, { "businessDate": "2026-12-11", "kind": "weekly_off" }, …, { "businessDate": "2026-12-16", "kind": "holiday" }, …, { "businessDate": "2026-12-22", "kind": "leave" }, …, { "businessDate": "2026-12-31", "kind": "working" } ], "summary": { … }, "rules": { … } }
```
At 18:00 UTC (Dhaka midnight) `today` becomes 2026-12-10 and that date moves from `upcoming` to `days`. A past month has `upcoming: []`; a future month has `days: []` and every date in `upcoming`.

A staff member taps "পড়েছি" on a notice while offline; on the next sync:
```json
{ "mutationId": "01936f2a-…", "entity": "broadcast_ack", "op": "create", "payload": { "broadcastId": "6770…", "at": "2026-11-17T04:05:00Z" } }
```
The sender sees it: `GET /broadcasts/6770…/recipients` → `{ "recipientCount": 12, "ackCount": 9, "items": [ { "userId": "…", "name": { "bn": "সুমন মিয়া", "en": "Sumon Mia" }, "employeeCode": "FS015", "acked": false }, …, { …, "acked": true, "ackedAt": "2026-11-17T04:05:00.000Z" } ] }` (not read first).

A call to the guarantor is logged like any contact attempt with `"target": "guarantor"` (REST or sync `contact_attempt`); the customer timeline says "জামিনদারকে কল".

### 3.9t ERP HR attendance v2 + payroll v2 (1.59.0, FR-HR-001..006, ADR-077)
Everything below needs setting `erp.hrSync` on (default off). While off: `/hr/me/attendance` and `/hr/me/schedule` answer with `source: "local"`, `reason: "hr_sync_off"`; every other route here is 403 `FEATURE_DISABLED` `{ details: { feature: "erp.hrSync" } }` (hide the screen).
```http
GET /api/v1/hr/me/attendance?month=2026-11                      (attendance.record)
→ 200 { "month": "2026-11", "source": "erp", "reason": null, "erpFetchedAt": "2026-11-15T04:00:00.000Z", "stale": false,
        "days": [ { "businessDate": "2026-11-13", "status": "half_day", "dayKind": "working", "holidayName": null, "shiftStart": "10:00", "shiftEnd": "19:00",
                    "firstIn": "2026-11-13T12:30:00+06:00", "lastOut": "2026-11-13T19:00:00+06:00", "lateMin": 150, "lateKind": "big", "halfDay": true,
                    "offDayDuty": false, "overtimeMin": 0, "planChoice": null, "source": "app", "corrected": false, "correction": null, "locked": false } ],
        "summary": { "presentDays": 3, "absentDays": 1, "halfDays": 1, "manualHalfDays": 0, "holidays": 1, "weeklyOffs": 2, "offDayDuties": 1, "pendingDays": 0,
                     "smallLates": 1, "bigLates": 1, "lateDeductionDays": 0.5, "overtimeNormalMin": 10, "overtimeOffDayMin": 360, "overtimeDays": 2,
                     "payableDays": 27.5, "offDayDutyRate": "1.50", "offDayDutyPayPoisha": 75000, "locked": false } }
# ERP down and nothing cached → same shape, "source": "local", "reason": "erp_unavailable" (FOS's own days; pay fields null)

GET /api/v1/hr/me/schedule?month=2026-11
→ 200 { "month": "2026-11", "source": "erp", "reason": null, "erpFetchedAt": "…", "stale": false,
        "shift": { "scope": "employee", "start": "09:30", "end": "18:30", "graceMin": 5 }, "weeklyOffs": [5, 6], "weeklyOffsScope": "employee",
        "holidays": [ { "date": "2026-11-20", "name": "Local fair" } ] }

PUT /api/v1/hr/users/6750…a1/rules   { "shift": null, "weeklyOffs": [5], "offDayDutyRate": "1.50" }      (attendance.manage; shift null = back to the branch rule)

PUT /api/v1/hr/me/off-day-plans/2026-11-16   { "plan": "work" }      (attendance.record)
→ 200 { "date": "2026-11-16", "plan": "work", "chosenAt": null, "source": "field", "editable": true,
        "opensAt": "2026-11-13T18:00:00.000Z", "closesAt": "2026-11-16T06:00:00.000Z" }
→ 422 { "code": "BUSINESS_RULE", "details": { "rule": "OFF_DAY_PLAN_WINDOW", "opensAt": "…", "closesAt": "…" } }
→ 422 { "code": "BUSINESS_RULE", "details": { "rule": "ERP_REJECTED", "erpCode": "NOT_OFF_DAY", "message": "…" } }

GET /api/v1/me/payslips?month=2026-10                            (self)
→ 200 { "month": "2026-10", "linked": true, "erpFetchedAt": "…", "stale": false,
        "items": [ { "month": "2026-10", "status": "finalized", "finalizedAt": "…", "components": [ { "key": "basic_salary", "amountPoisha": 1200000 } ],
                     "grossPoisha": 1800000, "perDayRatePoisha": 58065, "attendance": { "daysInMonth": 31, "absentDays": 1, "…": "…" },
                     "deductions": { "absentPoisha": 58065, "halfDayPoisha": 29032, "latePoisha": 0, "notEmployedPoisha": 0, "totalPoisha": 87097, "appliedPoisha": 87097, "capped": false },
                     "additions": { "offDayPayPoisha": 87097, "performanceBonusPoisha": 50000, "overtimeBonusPoisha": 0, "totalPoisha": 137097 },
                     "advance": { "outstandingPoisha": 350000, "plannedPoisha": 100000, "deductionPoisha": 100000, "carriedForwardPoisha": 250000 },
                     "netPoisha": 1750000, "paidPoisha": 1000000, "unpaidPoisha": 750000, "updatedAt": "…" } ],
        "advances": { "outstandingPoisha": 350000, "advancedPoisha": 650000, "recoveredPoisha": 300000, "plannedNextDeductionPoisha": 100000,
                      "items": [ { "id": "41", "date": "2026-09-10", "amountPoisha": 500000, "plannedMonthlyDeductionPoisha": 100000, "notes": "family" } ] } }
# A month the ERP has no payroll for yet → "items": []

GET /api/v1/hr/me/performance?month=2026-11                      (self)
→ 200 { "userId": "…", "month": "2026-11", "linked": true, "erpFetchedAt": "…", "stale": false,
        "salesTargetPoisha": 50000000, "collectionTargetPoisha": 30000000, "notes": "festival month",
        "salesPoisha": 12500000, "collectionsPoisha": 12345678, "salesAchievementPct": 25, "collectionAchievementPct": 41.15,
        "branches": [ { "branchId": "6750…", "erpBranchId": "3", "name": { "en": "Barishal", "bn": "বরিশাল" }, "erpBranchName": "Barishal", "salesPoisha": 10000000, "salesCount": 4, "collectionsPoisha": 12000000 } ] }

PUT /api/v1/hr/users/6750…a1/target  { "month": "2026-12", "salesTargetPoisha": 10000000, "collectionTargetPoisha": 5000000 }   (target.manage; both null removes)
→ 409 { "code": "INVALID_STATE", "details": { "reason": "NOT_LINKED_TO_ERP" } }

GET /api/v1/hr/data-quality?branchId=6750…                       (report.view)
→ 200 { "hrSync": true, "unlinked": [ { "userId": "…", "name": { "en": "No Link", "bn": "…" }, "employeeCode": "FS031", "branchId": "…", "waitingEvents": 3, "oldestDate": "2026-11-15" } ],
        "problems": [ { "id": "correction:…", "kind": "correction", "userId": "…", "branchId": "…", "businessDate": "2026-11-13", "status": "rejected", "code": "LOCKED", "message": "…", "at": "…" } ] }
```
Sync change entities (after the ERP webhooks; the current month unless the event names one): `hr_month` (`<userId>:<YYYY-MM>`), `hr_schedule` (`<userId>`), `payslip` (`<userId>:<YYYY-MM>`), `hr_performance` (`<userId>:<YYYY-MM>`); `data` = the GET answer above. Staff-app wording: `source: erp` → "ERP অনুযায়ী" / "as the office counts it"; `source: local` → "অ্যাপের হিসাব" / "as the app counts it"; `stale` → "ERP-এর শেষ তথ্য" / "last ERP data, {erpFetchedAt}"; `locked` → "বেতন চূড়ান্ত" / "payroll finalized".

### 3.9u Admin overrides a staff member's day (1.60.0, FR-ATT-017, ADR-079)
The staff member worked-in from the phone on 2026-12-01, but the super admin knows they were not at work:
```http
PUT /api/v1/attendance/days/6740…/2026-12-01/override        (attendance.override)
{ "status": "absent", "reason": "অফিসে ছিল না, ফোন থেকে হাজিরা দিয়েছে" }
→ 200 { "userId": "6740…", "businessDate": "2026-12-01", "status": "absent", "firstIn": "2026-12-01T03:05:00.000Z", "lastOut": "2026-12-01T12:10:00.000Z",
        "lateMin": 0, "lateKind": "none", "halfDay": false, "overtimeMin": 0, "countedPresent": false, "flags": ["overridden"], …,
        "override": { "status": "absent", "reason": "অফিসে ছিল না, ফোন থেকে হাজিরা দিয়েছে", "byName": "Super Admin", "at": "2026-12-02T05:00:00.000Z" },
        "overrideHistory": [ { "at": "2026-12-02T05:00:00.000Z", "byName": "Super Admin", "from": null, "to": "absent", "reason": "অফিসে ছিল না, ফোন থেকে হাজিরা দিয়েছে" } ],
        "erpSync": { "state": "pending", "code": null, "message": null, "at": "2026-12-02T05:00:00.000Z" } }
```
- The punches stay (`firstIn`, `lastOut`, GET /attendance/events with their photos and places; each event also shows the day's `override`). Counts follow the override: the month summary counts the day absent, not present, and its late is gone from `smallLateCount` / `lateDeductionDays`; `half_day` reads `status: present` + `halfDay: true` and is counted in `manualHalfDays`.
- The staff member gets the notification `attendance.overridden` ("আপনার 2026-12-01 এর হাজিরা অ্যাডমিন অনুপস্থিত করেছেন: …") and the change `attendance_day` `6740…:2026-12-01`: reload that day (and the month screen).
- `{ "status": "auto", "reason": "ভুল করে দেওয়া হয়েছিল" }` removes the override; the history keeps both changes: `GET …/2026-12-01/override → { override: null, erpSync, items: [ … ] }`.
- Errors: tomorrow → 422 `BUSINESS_RULE` `FUTURE_DATE`; the ERP has finalized that payroll month → 409 `INVALID_STATE` `{ reason: "LOCKED" }`; someone outside your branches → 404.
- With `erp.hrSync` on: `erpSync.state` goes `pending` → `synced`, or `refused` with the ERP's `code` (e.g. `LOCKED`); refusals are listed on `GET /hr/data-quality` with `kind: "override"`.

### 3.9r Why an attendance event has no location or photo (1.57.0, FR-ATT-016, ADR-075)
```http
GET /api/v1/attendance/events?userId=6750…a1&date=2026-11-30        (attendance.view; out of scope → 404)
→ 200 [
  { "id": "…e1", "type": "work_in", "at": "2026-11-30T03:05:00.000Z", "receivedAt": "2026-11-30T09:40:12.000Z",
    "deviceTime": "2026-11-30T03:05:01.000Z", "appVersion": "1.12.0", "source": "app",
    "geo": null, "geoUnavailableReason": "location_off",
    "selfieMediaId": null, "selfieDeleted": null, "selfieState": "pending_on_phone", "selfiePendingSince": "2026-11-30T09:40:12.000Z",
    "flags": ["no_location", "no_selfie", "selfie_upload_stuck"], "correction": null, "replaced": false },
  { "id": "…e2", "type": "work_out", "at": "2026-11-30T18:00:00.000Z", "receivedAt": "2026-11-30T18:00:03.000Z",
    "deviceTime": null, "appVersion": null, "source": "system", "geo": null, "geoUnavailableReason": null,
    "selfieMediaId": null, "selfieDeleted": null, "selfieState": "none_required", "selfiePendingSince": null,
    "flags": ["auto_closed"], "correction": null, "replaced": false }
]
```
Suggested admin wording per event (day drawer):

| Field | Show |
|---|---|
| `source: system` + `auto_closed` | "Closed by the system (no work-out given) — no photo or location by design" |
| `source: correction` | "Entered by the office: {correction.reason}" — no photo or location by design |
| `geoUnavailableReason` | permission_denied "Location permission denied" · location_off "Location (GPS) was off" · timeout / no_fix "No GPS fix" · not_reported "Old app (no reason sent) {appVersion}" |
| `selfieState` | attached → photo · pending_on_phone "Photo taken, still on the phone since {selfiePendingSince}" (+ red "upload stuck" with `selfie_upload_stuck`) · missing "No photo taken" · deleted "Deleted by admin {byName}" · none_required nothing |
| `receivedAt − at` > 15 min | "Sent {n} min/h later (phone offline)" |

Phone side: send `selfiePending: true` on an `attendance_event` whose photo is still uploading; report device state with the sync:
```http
POST /api/v1/sync/push
X-Client: staff-app/1.12.0 (android 12; Redmi Note 11)
{ "deviceId": "dev-…", "pendingCount": 4,
  "deviceState": { "mediaPending": 2, "mediaFailed": 1, "locationPermission": "denied", "gpsOn": false, "batteryOptimized": true },
  "mutations": [ … ] }
GET /api/v1/sync/pull?cursor=s_120&mediaPending=0&gpsOn=true          (same fields as query parameters)

GET /api/v1/users/6750…a1/device-health                               (attendance.view or user.manage; out of scope → 404)
→ 200 { "userId": "6750…a1", "deviceId": "dev-…", "appVersion": "1.12.0",
        "lastSyncAt": "2026-11-30T09:40:12.000Z", "lastSeenAt": "2026-11-30T09:41:00.000Z",
        "outboxPending": 4, "mediaPending": 2, "mediaFailed": 1, "locationPermission": "denied", "gpsOn": false,
        "batteryOptimized": true, "reportedAt": "2026-11-30T09:40:12.000Z", "source": "sync",
        "devices": [ { "deviceId": "dev-…", "appVersion": "1.12.0", "lastPullAt": "…", "lastPushAt": "…", "lastSeenAt": "…", "pendingReported": 4, "deviceState": { … } } ] }
```
Fields never reported are absent. An app that does not send `deviceState` still shows `appVersion` / `lastSyncAt` and, from the location heartbeat, `locationPermission` / `gpsOn` (`source: heartbeat`).

### 3.9s Tracking that does not stop silently (1.58.0, FR-LOC-014..018, ADR-076)
```
POST /api/v1/location/state                          (access token, or Authorization: Tracking <token> from the native service)
{ "deviceId": "dev-…", "events": [
    { "at": "2026-11-30T05:10:00Z", "kind": "gps_off", "gpsOn": false },
    { "at": "2026-11-30T05:12:00Z", "kind": "permission_changed", "permission": "while_in_use" },
    { "at": "2026-11-30T05:14:30Z", "kind": "gps_on", "gpsOn": true },
    { "at": "2026-11-30T02:00:00Z", "kind": "boot" } ] }
→ 200 { "accepted": 3, "rejected": [ { "index": 3, "reason": "OFF_DUTY" } ] }

POST /api/v1/location/points   { "deviceId": "dev-…", "points": [ … ], "states": [ { "at": "…", "kind": "battery_saver_on" } ] }
→ 200 { "accepted": 12, "rejected": [], "nextSampling": { … }, "states": { "accepted": 1, "rejected": [] } }

GET /api/v1/tracking/status?branchId=6750…b1                          (location.view or attendance.view)
→ 200 [ { "userId": "6750…a1", "name": "Rakib Hasan", "branchId": "6750…b1", "state": "gps_off", "onBreak": false,
          "lastPointAt": "2026-11-30T05:09:40.000Z", "lastSignalAt": "2026-11-30T05:18:00.000Z",
          "lastLocation": { "lat": 22.7011, "lng": 90.3702, "accuracyM": 9, "recordedAt": "2026-11-30T05:09:40.000Z" },
          "gpsOn": false, "permission": "always", "batteryOptimized": false, "appVersion": "1.12.0",
          "deviceStateAt": "2026-11-30T05:10:00.000Z",
          "incident": { "id": "6751…f0", "kind": "gps_off", "reason": "gps_off", "since": "2026-11-30T05:10:00.000Z",
                        "openedAt": "2026-11-30T05:15:00.000Z", "resolvedAt": null, "resolvedBy": null } } ]

GET /api/v1/tracking/gaps?userId=6750…a1&date=2026-11-30
→ 200 { "userId": "6750…a1", "businessDate": "2026-11-30", "gpsOffMin": 19, "silentMin": 25,
        "intervals": [ { "kind": "gps_off", "from": "…05:10:00.000Z", "to": "…05:29:00.000Z", "minutes": 19, "open": false, "reason": "gps_off" },
                       { "kind": "silent", "from": "…07:00:00.000Z", "to": "…07:25:00.000Z", "minutes": 25, "open": true, "reason": null } ],
        "states": [ { "at": "…", "kind": "gps_off", "permission": null, "gpsOn": false, "reason": null } ], "incidents": [ … ] }
```
| `state` | admin-web wording (bn / en) |
|---|---|
| `ok` | ঠিক আছে / OK |
| `gps_off` | GPS বন্ধ / GPS off |
| `permission_denied` | লোকেশনের অনুমতি নেই / Location permission denied |
| `tracking_lost` | লোকেশন আসছে না (অ্যাপ/ফোন বন্ধ?) / No location (app or phone off?) |
| `battery_optimized` | ব্যাটারি সেভার অ্যাপ থামাতে পারে / Battery optimisation may stop the app |
| `old_app` | পুরনো অ্যাপ / Old app version |

Pushes to the staff phone while an incident is open: visible `tracking.alert` once ("GPS চালু করুন" / "অ্যাপ খুলুন", data `{ incidentId, kind }`), and data-only `{ "type": "tracking.wake", "incidentId": "…", "kind": "gps_off" | "tracking_lost" }` (collapse key `tracking`) at most every 10 minutes: the app restarts its location service and reports its state. Promises and prospects made in the app without a location answer `flags: ["no_location"]` and `geoUnavailableReason` (send `geo` on POST /promises from 1.58.0).

### 3.9v Readable admin catalogs and directory (1.61.0, FR-SET-004, FR-AUD-005, FR-USER-004)
```http
GET /api/v1/settings/catalog?branchId=6750…b1
→ 200 { "branchId": "6750…b1",
        "groups": [ { "key": "attendance", "label": { "bn": "হাজিরা", "en": "Attendance" } }, … ],
        "items": [ { "key": "cash.limitPoisha", "module": "cash", "group": "collections",
                     "label": { "en": "Cash in hand limit", "bn": "হাতে নগদের সীমা" },
                     "help": { "en": "Most cash a staff member should hold before depositing.", "bn": "…" },
                     "type": "int", "unit": "poisha", "min": 0, "max": null, "options": [],
                     "branchOverridable": true, "exposeToApp": true, "sensitive": false, "deprecated": false,
                     "value": 6000000, "formatted": { "en": "৳60,000", "bn": "৳৬০,০০০" },
                     "default": 5000000, "defaultFormatted": { "en": "৳50,000", "bn": "৳৫০,০০০" },
                     "source": "branch", "updatedAt": "2026-12-03T05:00:00.000Z" }, … ] }

GET /api/v1/audit?group=system&limit=1
→ 200 { "items": [ { "id": "…", "at": "…", "action": "settings.changed",
                     "actor": { "id": "6750…a0", "name": "Owner", "role": "super_admin", "branchCode": "BRL01" },
                     "label": { "en": "Setting changed", "bn": "সেটিং পরিবর্তন" }, "group": "system",
                     "entity": "setting", "entityId": "cash.limitPoisha",
                     "target": { "type": "setting", "id": "cash.limitPoisha", "name": { "en": "Cash in hand limit", "bn": "হাতে নগদের সীমা" }, "code": "cash.limitPoisha" },
                     "summary": { "en": "Cash in hand limit: ৳50,000 → ৳60,000", "bn": "হাতে নগদের সীমা: ৳৫০,০০০ → ৳৬০,০০০" },
                     "branchId": "6750…b1", "before": { "value": 5000000 }, "after": { "value": 6000000 }, "reason": "Busy market branch", … } ],
        "nextCursor": null }

GET /api/v1/users/directory                                   (user.view)
→ 200  ETag: W/"q3…"
       { "serverTime": "2026-12-03T05:00:00.000Z",
         "items": [ { "id": "6750…a1", "name": { "bn": "রাকিব", "en": "Rakib Hasan" }, "employeeCode": "FS014", "role": "field_staff",
                      "active": true, "homeBranch": { "id": "6750…b1", "code": "BRL01", "name": { … } }, "branchCodes": ["BRL01"],
                      "updatedAt": "…" } ] }
GET /api/v1/users/directory   If-None-Match: W/"q3…"            → 304 (no body)
GET /api/v1/users/directory?since=2026-12-03T05:00:00.000Z     → only users changed since (deactivated ones with active: false)
```

### 3.9w Attention, team targets and staff activity (1.62.0, FR-INB-004, FR-PRM-008, FR-HR-012, FR-REP-012)
```http
GET /api/v1/inbox?type=promise.broken
→ 200 { "items": [ { "id": "…", "type": "promise.broken", "typeLabel": { "en": "Broken promise", "bn": "ভাঙা প্রতিশ্রুতি" },
                     "summary": { "en": "Broken promise: Rahim Uddin (C-100245) · ৳1,500 due 2026-11-16 · 2 breaks", "bn": "…" },
                     "context": { "customer": { "id": "6750…c1", "name": { … }, "code": "C-100245" },
                                  "staff": { "id": "6750…a1", "name": { "en": "Rakib Hasan", … }, "branchCode": "BRL01" },
                                  "amountPoisha": 150000, "date": "2026-11-16", "breakCount": 2, "promiseId": "…" }, … } ], … }

GET /api/v1/reports/broken-promises?groupBy=customer&from=2026-11-01&to=2026-11-30   (report.view; ETag)
→ 200 { "from": "2026-11-01", "to": "2026-11-30", "groupBy": "customer", "truncated": false,
        "totals": { "broken": 3, "partiallyKept": 0, "customers": 2, "staff": 1 },
        "items": [ { "customer": { "id": "…", "name": { … }, "code": "C-100245", "breakCount": 2 }, "broken": 2, "partiallyKept": 0,
                     "promisedPoisha": 350000, "paidTowardsPoisha": 0, "lastPromisedDate": "2026-11-16", "lastPromiseId": "…",
                     "staff": [ { "id": "…", "name": { … }, "branchCode": "BRL01", "count": 2 } ] } ] }

GET /api/v1/hr/performance?month=2026-11                       (target.view; one ERP call; ETag)
→ 200 { "month": "2026-11", "branchId": null, "expectedToDatePct": 50, "erpFetchedAt": "…", "stale": false, "linked": 4,
        "items": [ { "user": { "id": "…", "name": { … }, "employeeCode": "FS014", "role": "field_staff", "branchCode": "BRL01" },
                     "linked": true, "salesTargetPoisha": 50000000, "collectionTargetPoisha": 30000000,
                     "salesPoisha": 12500000, "collectionsPoisha": 12345678, "salesAchievementPct": 25, "collectionAchievementPct": 41.15,
                     "fos": { "targetToDatePoisha": 0, "collectedPoisha": 150000, "amountAchievement": null, "visitAchievement": null } } ] }

PUT /api/v1/hr/targets                                         (target.manage; ≤ 200 items; one ERP transaction)
{ "month": "2026-12", "items": [ { "userId": "…", "salesTargetPoisha": 20000000, "collectionTargetPoisha": 10000000 }, … ] }
→ 200 { "month": "2026-12", "saved": 2, "results": [ { "userId": "…", "status": "saved" }, { "userId": "…", "status": "not_linked" }, … ] }
   422 ERP_REJECTED / 503 ERP_UNAVAILABLE → nothing saved

GET /api/v1/reports/staff-activity?period=day&date=2026-11-15  (report.view; ETag)
→ 200 { "period": "day", "from": "2026-11-15", "to": "2026-11-15", "branchId": null,
        "erp": { "available": true, "stale": false, "erpFetchedAt": "…" },
        "items": [ { "user": { …, "branchCode": "BRL01" }, "visits": 1, "uniqueCustomers": 1, "coworkVisits": 0,
                     "promises": { "made": 2, "kept": 0, "broken": 0, "partiallyKept": 0 }, "repeatPromises": [], "repeatCustomers": 0,
                     "collections": { "count": 1, "amountPoisha": 150000, "postedPoisha": 0, "pendingInErpPoisha": 150000 },
                     "erpLinked": true, "erpPosted": { "amountPoisha": 2350000, "fieldAppPoisha": 1800000, "officePoisha": 550000, "salesPoisha": 6100000, "salesCount": 3 },
                     "pins": { "proposed": 1, "approved": 0, "rejected": 0, "pending": 0, "autoApplied": 1, "setDirectly": 0 },
                     "placesCreated": 1, "customerEdits": { "phonesAdded": 1, "phonesRemoved": 0, "tagRequests": 0, "notes": 1 },
                     "distanceKm": 0, "presentDays": 1, "lateDays": 0 } ] }
GET /api/v1/reports/staff-activity/items?userId=…&period=day&date=2026-11-15&kind=pins
→ 200 { "kind": "pins", "items": [ { "id": "…", "at": "…", "status": "auto_applied", "customer": { … } } ], "nextCursor": null }
```

### 3.9x ERP attendance corrections, admin summary (1.63.0, FR-ATT-018, FR-DSH-004)
```http
GET /api/v1/attendance/overrides?branchId=…&from=2026-11-01&to=2026-11-30
→ 200 { "from": "2026-11-01", "to": "2026-11-30",
        "items": [ { "user": { "id": "…", "name": { "bn": "…", "en": "Sumon Mia" }, "employeeCode": "FS015", "branchCode": "BRL01" },
                     "businessDate": "2026-11-10", "at": "2026-11-15T04:30:00.000Z", "byName": "HR Officer",
                     "from": "present", "to": "absent", "reason": "did not come", "source": "erp",
                     "current": { "status": "absent", "reason": "did not come", "byName": "HR Officer", "at": "…", "source": "erp" } } ] }
GET /api/v1/admin/summary            If-None-Match: W/"…"   → 304 when nothing changed
→ 200 { "date": "2026-11-15", "branchId": null,
        "attendance": { "present": 12, "late": 2, "absent": 1, "onLeave": 1, "halfDay": 0, "onDutyNow": 11 },
        "approvals": { "pins": 3, "leave": 1, "devices": 0, "deposits": 2, "requests": 4 },
        "attention": { "open": 7, "byType": { "promise.broken": 5, "cash.over_limit": 2 } },
        "cash": { "onHandPoisha": 4550000, "overLimitStaff": 2 },
        "promises": { "dueToday": 9, "keptToday": 3, "brokenYesterday": 2 },
        "erp": { "mode": "live", "circuit": "closed", "lastSuccessAt": "…", "lagSec": 40 } }
```
`collections` is field money recorded on phones; `erpPosted` is the ERP's own figure as of `erp.erpFetchedAt` — show them apart, never summed.

### 3.10 Microfinance — Ashar Alo (1.66.0, FR-MF-*, ADR-MF-001..016)

All paths under `/api/v1/mf/*`, tags `mf-*`, schemas prefixed `Mf`. Separate identity: tokens carry `aud: "mf"`; a Howlader token on `/mf/*` (except `POST /mf/auth/exchange`) and an MF token on any Howlader route answer `401 TOKEN_AUDIENCE_MISMATCH`. `module.microfinance` off → `403 FEATURE_DISABLED` on every `/mf` path except `GET /mf/meta/app-config` (`enabled: false`). Full outline: ashar-alo `docs/06-api-contract-outline.md`; `openapi.yaml` wins.

New error codes (MF): `NID_DUPLICATE` 409, `BRANCH_IN_USE` 409, `BRANCH_CODE_LOCKED` 409, `LOAN_NOT_ACTIVE` 409, `ACTIVE_LOAN_LIMIT` 422, `NOT_LINKED` 404, `OFF_DUTY` 422 (added to the server with the module; reused: the codes in §4).

Exchange (admin-web, linked admin):
```http
POST /api/v1/mf/auth/exchange
Authorization: Bearer <Howlader access token, aud fos>

200 { "accessToken": "…(aud mf)", "expiresIn": 900, "user": { "id": "…", "role": "mf_super_admin", "branches": [ … ], "permissions": [ … ], "flags": { … } } }   + Set-Cookie: mf_rt=…; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/mf/auth
404 { "code": "NOT_LINKED" }
```

Offline collection through sync (idempotent by `mutationId` = entity `clientId`):
```http
POST /api/v1/mf/sync/push
Authorization: Bearer <MF access token>

{ "mutations": [ { "mutationId": "0193b1e2-7c4d-7a10-9f2e-3b8f6a1c2d01", "entity": "collection", "op": "create", "clientTime": "2026-12-10T05:12:44Z",
    "payload": { "clientId": "0193b1e2-7c4d-7a10-9f2e-3b8f6a1c2d01", "customerId": "6758…", "loanId": "6758…", "amountPoisha": 50000, "method": "cash",
      "receiptNo": "AA-GLC-FS007-261210-0012", "recordedAt": "2026-12-10T05:12:40Z", "deviceTime": "2026-12-10T05:12:40Z" } } ] }

200 { "results": [ { "mutationId": "0193b1e2-…", "status": "applied", "entityId": "6759…", "data": { "status": "received", "outstandingAfterPoisha": 1200000, "flags": [] } } ], "serverTime": "2026-12-10T05:13:02Z" }
```
A retry with the same `mutationId` and payload → `"status": "replayed"`; same id, different amount → `"status": "rejected", "code": "IDEMPOTENCY_MISMATCH"`.

## 4. Error codes

| HTTP | code | Meaning / client behaviour |
|---|---|---|
| 400 | `VALIDATION_FAILED` | `details.fields[]` per field; show inline. Also malformed JSON or gzip, and (1.102.0) an unreadable cursor or an id that is not an ObjectId (`path` `cursor` or the field). |
| 401 | `UNAUTHENTICATED` / `TOKEN_EXPIRED` / `TOKEN_AUDIENCE_MISMATCH` (1.65.1: a token of another business, e.g. an Ashar Alo `aud: mf` token on a Howlader route; do not refresh) | Refresh then retry once. With a tracking token (1.49.0): `details.reason` `TRACKING_TOKEN_INVALID` / `TRACKING_TOKEN_EXPIRED` / `TRACKING_TOKEN_NOT_ALLOWED`; never refresh from the native service, keep points buffered. |
| 401 | `INVALID_CREDENTIALS` | Show generic message. |
| 401 | `REFRESH_REUSED` | Session family revoked → force login. Since 1.86.0 only for a token rotated away more than 60 s ago (within 60 s the same successor is returned). |
| 409 | `REFRESH_RACE` (1.86.0) | `POST /auth/refresh` only: another refresh of the same session won and this token is neither current nor within its grace. Do **not** sign out: wait a moment and retry once (admin-web: after the other tab's refresh, read the new cookie). |
| 401 | `ACCOUNT_DISABLED` (1.79.0) | The user was deactivated by the office (any route, refresh, or login with the right password). Do **not** refresh: stop new work, sign out, keep the unsynced queue for a re-activation (FR-AUTH-011, ADR-082). |
| 401 | `DEVICE_REVOKED` (1.79.0) | This phone was removed from the account (unbound or replaced). Same client behaviour as `ACCOUNT_DISABLED`; logging in again on it needs a manager's approval (403 `DEVICE_NOT_APPROVED`). |
| 403 | `FORBIDDEN` | Missing permission (`details.permission`). |
| 403 | `FEATURE_DISABLED` | Hide feature; refresh flags. |
| 403 | `DEVICE_NOT_APPROVED` | Show "waiting for manager approval" with `details.pendingDeviceId` and `requestId` (1.47.0). Retrying does not create a new request. |
| 403 | `PASSWORD_CHANGE_REQUIRED` | Route to change password. |
| 404 | `NOT_FOUND` | Also used for out-of-scope resources. |
| 409 | `IDEMPOTENCY_MISMATCH` | Bug or tampering; log, do not retry. |
| 409 | `INVALID_STATE` | e.g. accept an expired handover, break_end without break_start. |
| 409 | `DUPLICATE_RECEIPT_NO` | Device sequence problem → request new block. |
| 410 | `CURSOR_EXPIRED` | Bootstrap. |
| 412 | `PRECONDITION_FAILED` | Reload and retry edit. |
| 413 | `PAYLOAD_TOO_LARGE` | Split batch. |
| 422 | `OFF_DUTY` | Location outside duty; drop points. |
| 422 | `BUSINESS_RULE` | `details.rule` (e.g. `PROMISE_DATE_RANGE`, `PROMISE_FOLLOW_UP_INVALID` (1.45.0, `details.reason`), `REASON_REQUIRED`, `LAST_SUPER_ADMIN`, `COWORK_INVALID_INVITEE`, `COWORK_TOO_MANY`, `TARGET_IN_PAST`, `PERMISSION_NOT_GRANTABLE` (1.48.0, `details.key`, `details.role`), `REQUEST_INVALID_TARGET` (1.48.0), `OFF_DAY_PLAN_WINDOW` (1.59.0, `details.opensAt`, `details.closesAt`), `ERP_REJECTED` (1.59.0, the ERP refused an HR write: `details.erpCode`, `details.message`), `FUTURE_DATE` / `CANNOT_OVERRIDE_OWN_ATTENDANCE` (1.60.0, day override)). 409 `INVALID_STATE` with `details.reason: NOT_LINKED_TO_ERP` (1.59.0): the user has no ERP employee; with `details.reason: LOCKED` (1.60.0): the ERP has finalized the payroll of that day (day override). |
| 423 | `ACCOUNT_LOCKED` | `details.until`; since 1.47.0 also `details.retryAfterSec`, `details.scope` (`account` \| `ip`) and `Retry-After`. |
| 426 | `UPGRADE_REQUIRED` | `details.minVersion`, `details.storeUrl`. |
| 429 | `RATE_LIMITED` | Honour `Retry-After`. |
| 502/503 | `ERP_UNAVAILABLE` | Only on live ERP reads (e.g. `POST /customers/{id}/refresh`, `POST /system/erp-sync`, HR reads with nothing cached such as `GET /hr/payroll`); app keeps cached data. |
| 500 | `INTERNAL` | `requestId` shown in "copy error details". |
| 404 / 409 / 422 | `NOT_LINKED`, `NID_DUPLICATE`, `BRANCH_IN_USE`, `BRANCH_CODE_LOCKED`, `SAMITY_CODE_TAKEN`, `LOAN_NOT_ACTIVE`, `ACTIVE_LOAN_LIMIT` | Ashar Alo (`/mf/*`) codes, see §3.10. |

Conflict codes (inside collection `conflict.code`, not HTTP errors): `PLAN_SETTLED`, `AMOUNT_EXCEEDS_OUTSTANDING`, `PLAN_NOT_FOUND`, `CUSTOMER_INACTIVE`, `PERIOD_LOCKED`, `ERP_VALIDATION`, `NOT_IN_SCOPE_AT_RECORD_TIME`, `RECORDED_WHILE_DISABLED` (1.79.0: recorded while the account or phone was disabled; held for a manager).

## 5. Type generation for consumers
- `admin-web`: `pnpm gen:api` runs `openapi-typescript ../field-api/docs/openapi.yaml -o src/shared/api/schema.d.ts` (or from a pinned release URL/commit) and uses `openapi-fetch`.
- `staff-app`: `make gen-api` runs `openapi-generator-cli generate -g dart-dio` into `packages/field_api_client/` (generated, not edited) **or** hand-written freezed models validated by contract tests against `openapi.yaml` examples (ADR-004).
- The contract version is `info.version` in openapi.yaml; consumers record the version they generated from in their CHANGELOG.
