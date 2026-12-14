# 06 — Data Model (MongoDB Atlas, field-api)

Conventions
- `_id`: ObjectId unless noted. Client-created entities also carry `clientId` (UUIDv7) with a unique index for idempotent sync.
- All docs have `createdAt`, `updatedAt` (UTC Date), `version` (int, optimistic concurrency, incremented on each update), and `schemaVersion` (int, for migrations).
- Money: `…Poisha` integer fields. Never floats.
- Business dates: `businessDate: 'YYYY-MM-DD'` in Asia/Dhaka.
- `branchId` on every branch-scoped document (scope filter + index prefix).
- Soft delete only where noted (`deletedAt`); money and audit records are never deleted.
- Geo: GeoJSON `{ type: 'Point', coordinates: [lng, lat] }` with `2dsphere` index.
- Microfinance: reserved prefix `mf_`; no collections now.

## 1. Identity and access

### users
```json
{ "_id": "6734…", "name": { "bn": "রাকিব হাসান", "en": "Rakib Hasan" }, "phone": "+8801712345678",
  "username": "rakib.h", "passwordHash": "$argon2id$…", "mustChangePassword": false,
  "role": "field_staff", "branchIds": ["6731…"], "employeeCode": "FS014", "erpEmployeeId": "E-2231",
  "photoMediaId": null, "shiftId": "6735…", "cashLimitPoisha": 5000000, "active": true,
  "locale": "bn", "digits": "bn", "privacyNoticeAcceptedVersion": "2026-11-v1", "lastLoginAt": "…" }
```
1.79.0 (ADR-082): `inactivePeriods: [{ from, to | null }]` (last 20), pushed by a deactivation and closed by the re-activation; absent until the first deactivation. Migration `users/20261209-0001-users-inactive-periods` gives users already inactive an open span from `updatedAt` (idempotent).
Indexes: `{ phone: 1 } unique`, `{ username: 1 } unique sparse`, `{ employeeCode: 1 } unique`, `{ branchIds: 1, role: 1, active: 1 }`.
`role`: `super_admin | area_manager | branch_manager | field_staff | viewer` (`area_manager` 1.48.0, ADR-065: every branch by role; `branchIds[0]` is only the home branch). No data migration: existing users keep their role.

### sessions
> 1.86.0 (FR-AUTH-002): `grace { hash, until, box, expiresAt } | null`: after a rotation, the sha256 of the token rotated away, the end of its 60 s grace, and the successor sealed with AES-256-GCM under HMAC-SHA256(previous token) with a key derived from `JWT_PRIVATE_KEY` (never in clear). Job `auth.grace-wipe` (every 5 min) sets `box` to null once `until` has passed. No migration.
`{ _id, userId, familyId, refreshTokenHash (sha256), deviceId, client: 'app'|'web', userAgent, ip, createdAt, lastUsedAt, expiresAt, revokedAt, revokedReason }`
Indexes: `{ refreshTokenHash: 1 } unique`, `{ userId: 1, revokedAt: 1 }`, TTL `{ expiresAt: 1 } expireAfterSeconds: 0`.

### tracking_tokens [ADDED 2026-11-26]
`{ _id, userId, deviceId, sessionId, tokenHash (sha256), expiresAt, lastUsedAt, revokedAt, revokedReason: 'rotated'|'logout'|'password_changed'|'password_reset'|'user_deactivated'|'device_unbound'|'replaced_by_new_device'|'self_revoked'|'admin_revoked', createdAt }` (1.49.0, FR-LOC-013, ADR-067). The token itself is never stored. Valid only while not revoked, not expired, and its `sessions` row is live and on the same device.
Indexes: `{ tokenHash: 1 } unique`, `{ userId: 1, deviceId: 1, revokedAt: 1 }`, `{ sessionId: 1 }`, `{ deviceId: 1 }`, TTL `{ expiresAt: 1 } expireAfterSeconds: 604800` (kept a week after expiry so the API can still answer TRACKING_TOKEN_EXPIRED). Migration `auth/20261126-0001-tracking-tokens` (indexes only, idempotent).

### login_attempts
`{ key: 'acct:+8801…'|'ip:1.2.3.4', at, success }` · TTL 1 day on `at`. Account lock: 5 failures / 15 min; IP lock: setting `auth.ipLockFailures` (default 50) / 15 min, passed by a device or browser that has a `sessions` row of the user (1.47.0, ADR-064). The IP is the client IP (`X-Forwarded-For` when `TRUST_PROXY`, default on Vercel).

### permission_overrides
`{ _id, level: 'branch'|'user', branchId?, role?, userId?, key, effect: 'allow'|'deny', reason, setBy, setAt }`
Indexes: `{ level:1, userId:1, key:1 } unique partial(level='user')`, `{ level:1, branchId:1, role:1, key:1 } unique partial(level='branch')`.

### devices
`{ _id, deviceId (app install UUID; since the ANDROID_ID builds stable per phone), userId, branchId, model, manufacturer, androidVersion, appVersion, status: 'active'|'pending_approval'|'unbound', boundAt, unboundAt, lastSeenAt, rooted, emulator, fcmToken }` · `likelyReinstall` in the API is computed when listing, not stored (1.47.0). No migration.
Indexes: `{ deviceId: 1 } unique`, `{ userId: 1, unboundAt: 1 }`.
1.79.0 (FR-AUTH-011, ADR-082): `unboundBy: 'admin'|'system'|null` (an office removal makes the phone wait for approval at its next login) and `revokedPeriods: [{ from, to | null }]` (last 20; opened when the phone becomes `unbound`, closed when it is active again). Migration `devices/20261209-0001-devices-revoked-periods` gives phones already unbound an open span from `unboundAt` (`unboundBy` stays null: they keep binding again at login).

## 2. Reference data

### branches
`{ _id, erpBranchId, code: 'BRL01', kind: 'branch'|'warehouse' (1.13.0, default branch), name: {bn,en}, district, address, location: Point|null, active, dutyOverride?: {shiftId}, cashLimitDefaultPoisha, erpSyncedAt }` · `{ erpBranchId:1 } unique`, `{ code:1 } unique`. The ERP sends no coordinates; `location` is set in FOS (`PUT /branches/{id}/location`) and sync never clears it.

### settings
`{ _id, key: 'cash.limitMode', scope: 'global'|'branch', branchId?, value, type, updatedBy, updatedAt }` · `{ key:1, scope:1, branchId:1 } unique`.

### feature_flags
`{ _id: 'module.collections', defaultEnabled: false, branchOverrides: [{branchId, enabled}], description, owner, reviewBy, updatedBy, updatedAt }`.

### holidays · shifts
`holidays { date: 'YYYY-MM-DD', name {bn,en}, branchIds: [] (empty = all), type: 'national'|'branch', createdBy }` · index `{ date:1 }`. A `branch` holiday names its branches, a `national` one none; one day per overlapping set of branches (1.12.0). Deleting is a hard delete with an audit record (`holiday.deleted`) holding the old value.
`shifts { name, start: '09:00', end: '18:00', weeklyOff: [5] (0=Sun … 5=Fri; may be empty), lateGraceMin, maxBreakMin, breakWindows: [{ weekday, start, end }] (1.25.0) }`. The setting `attendance.defaultShift` has the same fields without `name`, org-wide or per branch. No migration: missing `breakWindows` reads as none.

## 3. ERP read model (cache, never truth)

### erp_customers
```json
{ "_id": "6740…", "erpCustomerId": "C-100245", "branchId": "6731…", "erpBranchId": "3",
  "code": "BRL01-100245", "name": { "bn": "মোঃ করিম উদ্দিন", "en": "Md Karim Uddin" },
  "phones": ["+8801811223344"], "address": "Vill: Charkawa, Barishal Sadar", "areaCode": "BSL-CHK",
  "erpLocation": { "lat": 22.7105, "lng": 90.3702 },
  "location": { "type": "Point", "coordinates": [90.3702, 22.7105] },
  "locationStatus": "ok",          
  "locationSource": "erp",          
  "plans": [
    { "erpPlanId": "P-55021", "product": "Walton Fridge WFC-3D8", "principalPoisha": 6500000,
      "downPaymentPoisha": 1000000, "installmentCount": 6, "startDate": "2026-05-10", "finalDueDate": "2026-10-10",
      "totalPayablePoisha": 6800000, "paidPoisha": 5950000, "outstandingPoisha": 850000, "status": "active",
      "schedule": [ { "seq": 1, "dueDate": "2026-06-10", "amountPoisha": 966700, "paidPoisha": 966700, "estimated": false } ] }
  ],
  "recentPayments": [ { "erpPaymentId": "PAY-9921", "date": "2026-09-12", "amountPoisha": 966700, "method": "cash", "source": "office", "receiptNo": "R-77812", "fieldCollectionId": null } ],
  "derived": { "totalOutstandingPoisha": 850000, "overdue": true, "daysOverdue": 36, "nextDueDate": null,
               "dueToday": false, "badSuggested": true, "badReason": { "erpPlanId": "P-55021", "finalDueDate": "2026-10-10", "outstandingPoisha": 850000 } },
  "erpStatus": "active", "erpUpdatedAt": "2026-11-14T10:22:00Z", "erpFetchedAt": "2026-11-15T00:55:00Z", "erpVersion": "…" }
```
`locationStatus`: `ok | missing | invalid | suspect_swapped | overridden`. `locationSource`: `erp | overlay`.
Since 1.13.0 (ADR-033, no migration: older documents simply lack the fields until their next sync):
- customer: `detailedAddress`, `directions` (ERP `location_instructions`), `erpRisk { grade, level, classification, overdueCount, maxDaysLate, computedAt }`.
- `plans[]` = one ERP invoice each: `kind` (`installment|credit`), `invoiceNo`, `erpInstallmentPlanId`, `erpBranchId`, `frequency`, `customDays`, `items[] { name, model, qty, serials[] }`, `guarantor { name, phone, phones[], address }`, `writtenOffPoisha`, `saleDate`; `status` `closed` = returned in the ERP. `schedule[]` gains `lateFeePoisha` (included in `amountPoisha`) and `rolled`.
- `recentPayments[]` gains `methodLabel`, `collectorName`, `collectorEmployeeId`, `advance`, `discountPoisha` (1.44.0: and `referenceName`, the collector name of a field payment posted without an ERP employee, and `referrerName`, the ERP referrer employee's name); payments the office removed in the ERP are kept with `reversed: true, reversedAt`.
- `derived.plans[].lines[]` gains `lateFeePoisha`, `rolled`.
Since 1.14.0 (ADR-035): `derived.missedCount` (missed installments, `null` = derived before 1.14.0; migration `customers/20261118-0001-derive-missed-installments` and the nightly job fill it), `derived.plans[].missedCount`, `derived.plans[].lines[]` gains `paidOn`, `daysLate`, `missed`. Cached `plans[]` gain the invoice money (`subtotalPoisha`, `discountPoisha`, `taxPoisha`, `settlementDiscountPoisha`, `refundedPoisha`, `financedPoisha`), `invoiceStatus`, `paymentStatus`, `creditDueDate`, `penaltyEnabled`, `penaltyRate`; `items[]` gain `unitPricePoisha`, `discountPoisha`, `serviceChargePoisha`, `lineTotalPoisha`; `schedule[]` gains `payments[] { erpPaymentId, receiptNo, date, amountPoisha }` and `writtenOffPoisha`.
Indexes: `{ erpCustomerId:1 } unique`, `{ branchId:1, 'derived.overdue':1, 'derived.daysOverdue':-1 }`, `{ branchId:1, 'derived.dueToday':1 }`, `{ branchId:1, 'derived.badSuggested':1 }`, `{ 'derived.computedFor':1 }` (FR-CUS-026), `{ location: '2dsphere' }`, `{ phones:1 }`, text/Atlas Search on `name.bn, name.en, code, phones`.
- **1.46.0 (FR-CUS-022, ADR-062):** list-sort indexes (migration `customers/20261123-0001-customers-list-sort-indexes`): `{ branchId:1, 'derived.daysOverdue':-1, _id:1 }`, `{ branchId:1, 'name.en':1, _id:1 }`, `{ branchId:1, 'derived.totalOutstandingPoisha':-1, _id:1 }`, `{ branchId:1, 'derived.nextDueDate':1, _id:1 }` (scoped users, `branchId=`; several branches merge-sort), and the same four without `branchId` (super admin, no branch filter). `GET /customers` projects only the list fields (no plan schedules, guarantor, ERP risk). No data migration.
Since 1.50.0 (FR-CUS-023, ADR-068): `returnedPlans[]` = the customer's invoices the ERP marks `returned`, same shape as `plans[]` plus `returned: true` (plan `status` stays `closed`). They are never in `plans[]` and never in `derived`. Since 1.53.0 (FR-CUS-024, ADR-071) they are shown (`CustomerDetail.returnedPlans`) but still never counted; until 1.53.0 the API only exposed their ids (`returnedPlanIds`). Migration `customers/20261126-0001-set-aside-returned-plans` (forward-only, idempotent) moves returned plans cached before 1.50.0 out of `plans[]`, re-derives, bumps `version` and feeds the customer to devices. No new index.

Since 1.53.0 (FR-CUS-024, ADR-071): a `recentPayments[]` entry whose `erpPlanId` is one of the customer's `returnedPlans` carries `returned: true` (FOS flag, recomputed from scratch on every ERP read; never sent to the ERP). The "paid this month" filter adds `returned: { $ne: true }` to its `$elemMatch`; no new index (the filter already scans `recentPayments` in scope). Migration `customers/20261126-0003-show-returned-plans` (forward-only, idempotent): for every customer with a non-empty `returnedPlans`, writes the flags on the cached payments, bumps `version` and writes one `sync_changes` entry (assignee + `fanoutBranchId` where staff see the whole branch), so phones receive `returnedPlans`, `returnedInvoiceCount` and `onlyReturned` as ordinary deltas. Runs once (`migrations_changelog`); a re-run writes the same flags and re-sends the same customers. No resync floor.

Migration `customers/20261126-0002-refeed-tagged-customers` (FR-TAG-010, ADR-070; forward-only, idempotent, no data change): writes one `sync_changes` entry per customer with `fos.tag.state = tagged` (same audience as a tag change: assignee plus `fanoutBranchId` where staff see the whole branch), so phones on staff-app schema 20 receive `tag.reasonCode`. Runs once (`migrations_changelog`); a re-run would only re-send the same customers. No new index, no resync floor.
Derived fields are recomputed on each sync **and** nightly at 00:05 Dhaka (because dates move even when data does not).

Since 1.54.0 (FR-PRM-007, ADR-072): `fos.promiseCycle` (null = no promise) = `{ state: 'open'|'broken'|'partial'|'resolved', resolvedBy: 'kept'|'paid'|null, brokenDate: 'YYYY-MM-DD'|null, breakCount, paidAfterLatestPromise, latest: { id, status, createdDate, promisedDate, promisedAmountPoisha, paidTowardsPoisha, createdBy, ownerId } }` (`ownerId` since 1.64.0, FR-PRM-009; migration `promises/20261203-0002-promise-cycle-owner` recomputes stored cycles), written only by the promises module through `customers.setPromiseCycle()` (bumps `version`, change feed). No sum of money is stored. Indexes (migration `customers/20261130-0001-customers-promise-broken-indexes`): `{ branchId:1, 'fos.promiseCycle.state':1, 'fos.promiseCycle.brokenDate':-1, _id:1 }` and the same without `branchId` (super admin). Backfill `promises/20261130-0003-promise-cycle-backfill` (forward-only, idempotent: unchanged cycles are not rewritten or re-sent) computes it for every customer with a promise and feeds changed customers to phones.

### customer_overlays (FOS-owned per customer extras)
`{ _id: erpCustomerId-mapped ObjectId (= erp_customers._id), branchId, locationOverride?: {point, approvedBy, approvedAt, proposalId}, tag?: { state: 'none'|'pending'|'tagged', severity: 'watch'|'bad'|'legal', reasonCode, reason, setBy, setAt, eventId }, assigneeId (denormalized), areaId }` · `{ branchId:1, 'tag.state':1 }`, `{ assigneeId:1 }`.

1.23.0 (ADR-042): `extraPhones?: [{ number: '01XXXXXXXXX', label?, addedBy, addedByName, addedAt }]`, at most five, written only by `POST/DELETE /customers/{id}/phones`; the ERP sync never touches it. Optional with default `[]`, so no migration.

1.65.0 (FR-CUS-025, ADR-081): `secondaryAddress?: { text (1–500, one line), addedBy, addedByName, addedAt, updatedBy, updatedByName, updatedAt, source: 'field'|'office' } | null` and `secondaryAddressPending?: { requestId, kind: 'edit'|'remove', text|null, reason, requestedBy, requestedByName, requestedAt, offlineConflict } | null` (mirror of the open request so lists and sync need no join), stored on `erp_customers.fos`, written only by the customers module's secondary-address service; the ERP sync never touches them. Optional with default null, so existing documents need no backfill.

### customer_address_requests [ADDED 2026-12-03]
1.65.0 (FR-CUS-025, ADR-081): every change of a secondary address, also its history. `{ clientId|null (client UUIDv7; null for office PUT/DELETE), customerId, branchId, kind: 'set'|'edit'|'remove', mode: 'add'|'request'|'direct', text|null, previousText|null, reason|null, offlineConflict, source: 'field'|'office', requestedBy, status: 'applied'|'pending'|'approved'|'rejected'|'superseded', decidedBy|null, decidedAt|null, decisionReason|null, createdAt, updatedAt }`. Indexes (migration `customers/20261203-0002-customer-address-requests`): `{ clientId:1 }` unique (partial: string clientId), `{ customerId:1, status:1 }` unique partial `status: 'pending'` (one pending request per customer), `{ customerId:1, createdAt:-1 }` (history), `{ branchId:1, status:1, createdAt:-1 }` (approval list). Never deleted.

### location_proposals
`{ clientId, customerId, branchId, proposedBy, point, accuracyM, photoMediaId, note, method: gps|map, devicePoint?, deviceAccuracyM?, deviceMock, autoApplied, direct, status: pending|approved|rejected, decidedBy, decidedAt, decisionReason }`.
1.11.0 (ADR-031): `method`, `devicePoint`, `deviceAccuracyM`, `deviceMock`, `autoApplied` and `direct` added with defaults (`gps`, none, none, false, false, false), so older documents read unchanged and no migration is needed. A pin a manager sets on the map is a record with `direct: true`, `status: approved`, `proposedBy = decidedBy`. 1.62.0 (FR-REP-012): index `{ proposedBy:1, createdAt:-1 }` for staff activity (migration `customers/20261203-0001-location-proposals-by-proposer`). `locationOverride` on the customer gains `autoApplied` / `direct` flags. 1.17.0 (ADR-036): a deleted pin is `locationOverride: { cleared: true, clearedBy, clearedAt }` with `locationStatus: missing`, no `location`; the ERP sync honours it until a new pin replaces it.

### erp_sync_state
`{ _id: 'customers:branch:6731…', cursor, lastSuccessAt, lastErrorAt, lastError, consecutiveFailures, lagSec, resume? }`. 1.17.0: `resume: { cursor, since, serverTime }` is set while a budgeted pull (the manual sync) stopped mid-branch; the next run continues there and only then moves `cursor`. A second document `{ _id: 'manual-sync', lockedUntil }` is the lock of the "Sync from ERP" button. Both are optional (no migration). 1.44.0 (ADR-056): `resume` is saved after every page of any pull (`cursor` = the page being worked on, `null` for the first) and gains `done: [erpCustomerId]` (customers of that page already handled); `lastSkipped: [{ erpCustomerId, error }]` (≤ 50) lists the rows of the branch the mapper could not read on the last run. `scope` = the `erp.customerScope` the watermark was made with (absent = `receivables`); `resume.scope` likewise; a different setting makes the branch start over (ADR-057). `plans[].kind` may be `cash` (no schedule, `completed`/`closed`). Optional fields, no migration.
1.56.0 (ADR-074), three more optional documents: `{ _id: 'delta-run', lastRunAt, lastPartial }` (when a full delta sync last ended; pull-to-refresh age check), `{ _id: 'changes', cursor, supported, checkedAt, lastSuccessAt, lastError, lastErrorAt, consecutiveFailures }` (ERP change list: `cursor` = last event id handled, `supported: false` = the ERP answered 404, asked again after an hour), `{ _id: 'webhook', lastReceivedAt, lastEventType }`. The `manual-sync` lock is shared by the button, queued runs and pull-to-refresh.

### erp_webhook_events (1.56.0, ADR-074)
`{ _id: <ERP event id>, type, erpCustomerId|null, status: 'received'|'applied'|'queued'|'ignored', receivedAt, expiresAt }` · `{ expiresAt: 1 }` TTL 0 (kept 7 days, migration `erp-gateway/20261130-0001-erp-webhook-events-ttl`). Ids only, never money or names; the `_id` makes a repeated event a no-op.

### hr_erp_pushes (1.59.0, FR-HR-001, ADR-077)
`{ _id: <event clientId> | 'correction:<eventId>' | 'day:<userId>:<date>' | 'override:<changeId>' (1.60.0), kind: 'event'|'correction'|'override', userId, branchId|null, businessDate, status: 'sent'|'unlinked'|'rejected'|'failed', erpId|null, code|null, message|null, reason|null, by|null, overrideStatus|null (1.60.0, override only), at, expiresAt }` — what happened to each attendance event / correction on its way to the ERP (no place, no photo, no phone number). Indexes: `{ expiresAt: 1 }` TTL 0 (kept 400 days), `{ status: 1, businessDate: 1 }`, `{ status: 1, branchId: 1, at: -1 }` (migration `hr/20261130-0002-hr-erp-indexes`).

### hr_erp_cache (1.59.0, FR-HR-002..005, ADR-077)
`{ _id: 'att:<userId>:<YYYY-MM>' | 'rules:<userId>' | 'holidays:<year>' | 'shifts' | 'weeklyoffs' | 'plans:<userId>:<YYYY-MM>' | 'pay:<userId>:<YYYY-MM>' | 'adv:<userId>' | 'target:<userId>:<YYYY-MM>' | 'perf:<userId>:<YYYY-MM>', userId|null, value (the mapped ERP answer), erpFetchedAt, expiresAt }` — the ERP's last answer, never truth; younger than `erp.hrCacheMin` it is served without asking the ERP; removed by the ERP webhooks. Indexes: `{ expiresAt: 1 }` TTL 0 (40 days), `{ userId: 1 }`.

## 4. Field operations

### tag_events (append-only)
`{ customerId, branchId, previous: {state,severity}, next: {state,severity}, reasonCode, reason, actorId, actorRole, source: 'web'|'app'|'system', deviceLocation?, at, approvalOf?: eventId }` · `{ customerId:1, at:-1 }`.

### areas
`{ branchId, name {bn,en}, code, kind: 'polygon'|'codes', polygon?: GeoJSON Polygon, erpAreaCodes?: [], color, active }` · `{ branchId:1, code:1 } unique`, `{ polygon: '2dsphere' }`.

### assignments
`{ _id, branchId, userId, type: 'area'|'customer', areaId?, customerId?, effectiveFrom, effectiveTo|null, source: 'manual'|'handover:<id>'|'bulk', createdBy }` · `{ userId:1, effectiveTo:1 }`, `{ customerId:1, effectiveTo:1 }`, `{ areaId:1, effectiveTo:1 }`.
Materialized: `assignment_scopes { _id: userId, customerIds: [...], recomputedAt }` (rebuilt on `assignment.changed`; ≤ 5,000 ids/user; above that switch to join query).

### handovers
`{ branchId, fromUserId, toUserId, areaIds, customerIds, reason, effectiveDate, endDate?, status, createdBy, decidedAt, decisionNote, summary: {customers, outstandingPoisha, overdue, openPromises, openConflicts}, expiresAt }` · `{ toUserId:1, status:1 }`, `{ fromUserId:1, createdAt:-1 }`.

### collections
> 2026-12-13 (C1): index `{ collectorId:1, 'deposit.id':1, method:1, recordedAt:1 }` (migration `collections/20261213-0001-cash-in-hand-index`): the cash in hand reads only the cash no deposit took yet. Works without it, only slower.
> 1.33.0 (FR-COL-017): optional `voided.kind` (`withdrawn`\|`admin`; absent on older rows, derived from who voided) and `edited { count, at, by, previousAmountPoisha }` (set by PATCH /collections/{id}). No migration: additive and optional. The activity feed's `activity_items` has an optional `byId` (who deleted a deposit).
```json
{ "_id": "6750…", "clientId": "0193a5e2-7c1f-7a3b-9e2d-4f6a8b1c2d3e", "idempotencyKey": "0193a5e2-7c1f-7a3b-9e2d-4f6a8b1c2d3e",
  "payloadHash": "sha256:…", "branchId": "6731…", "customerId": "6740…", "erpCustomerId": "C-100245", "erpPlanId": "P-55021",
  "collectorId": "6734…", "deviceId": "…", "amountPoisha": 500000, "method": "bkash", "transactionRef": "AB12CD34EF",
  "payerName": null, "note": "রবিবারে বাকি দিবে", "receiptNo": "BRL01-FS014-261115-0007", "physicalReceiptNo": null,
  "recordedAt": "2026-11-15T05:12:44Z", "deviceTime": "2026-11-15T05:12:40Z", "receivedAt": "2026-11-15T05:20:01Z",
  "businessDate": "2026-11-15", "geo": { "point": {"type":"Point","coordinates":[90.3705,22.7101]}, "accuracyM": 12, "mock": false, "distanceToPinM": 48 },
  "visitClientId": "0193a5e2-…", "photoMediaId": null,
  "status": "posted", "statusHistory": [ { "status": "received", "at": "…" }, { "status": "posting", "at": "…" }, { "status": "posted", "at": "…" } ],
  "erp": { "paymentId": "PAY-10233", "receiptNo": "R-78010", "postedAt": "…", "lastError": null, "attempts": 1, "reversed": false },
  "conflict": null, "flags": ["late_sync"], "voided": null, "resolution": null }
```
`voided`: `{ by, at, reason }` (an office void, or the collector's own withdraw, FR-COL-016, 1.32.0: same shape, the audit action tells them apart). A cash collection edited before the ERP got it keeps its row, `version` rises, and the change is in the audit log (`collection.edited`). `conflict`: `{ code, message, erpResponse, raisedAt }`. `resolution`: `{ action, by, at, reason, proofMediaId, targetPlanId, requestKey }` (`requestKey` 1.79.0: the resolve request's Idempotency-Key, for replays). Conflict code `RECORDED_WHILE_DISABLED` (1.79.0, ADR-082) is set when the collection arrives, not by the ERP.
> 1.35.0: `deposit: { id, at } | null`, set when a deposit hands the collection in; only then is it posted to the ERP, and from then on it cannot be edited or withdrawn.
Indexes: `{ idempotencyKey:1 } unique`, `{ receiptNo:1 } unique`, `{ collectorId:1, businessDate:-1 }`, `{ branchId:1, businessDate:-1, status:1 }`, `{ customerId:1, recordedAt:-1 }`, `{ status:1, 'erp.attempts':1 }`, `{ method:1, transactionRef:1 } sparse`.
Retention: permanent (≥ 8 years, OD-09).

### receipt_blocks
`{ deviceId, userId, prefix: 'BRL01-FS014', businessDate, from: 1, to: 200, lastUsed }` — device asks for a block at sync; numbers are unique per `(prefix, YYMMDD, seq)`.

### idempotency_records
`{ _id: key, scope: 'collection'|'sync', payloadHash, response, entityId, createdAt }` · TTL 400 days on `createdAt` (collections themselves keep the key permanently).

### cash_deposits
> 1.35.0 (FR-CASH-010, ADR-049): new deposits are `status: 'submitted'` (final) with `collectionIds[]` (cash and the rest), `nonCashPoisha`, `nonCashCount` and, when it took a collection an older deposit had partly paid, `legacyAbsorbedPoisha`. Deposits from before have no `collectionIds`. Migration `cash/20261122-0002-link-legacy-deposits` links old pending/verified deposits to the cash collections they covered in full. Index `collections { 'deposit.id':1 }`.
`{ clientId, branchId, userId, amountPoisha, destination: 'branch_cashier'|'bank'|'manager', reference, slipMediaId, depositedAt, geo, status: 'pending'|'verified'|'rejected'|'deleted', verifiedBy, verifiedAt, rejectReason, deletedBy, deletedAt, deleteReason }` · `{ clientId:1 } unique`, `{ userId:1, status:1 }`, `{ branchId:1, status:1, depositedAt:-1 }`.

### cash_deposit_guards [ADDED 2026-12-13]
`{ _id: userId, seq, updatedAt }` · no extra index. One row per person who has made a deposit since this was added; a deposit commits only if `seq` is unchanged since it read the cash in hand, and raises it by one (FR-CASH-003). Created on first use, no migration.

### cash_closings [ADDED]
`{ userId, businessDate, cashCollectedPoisha, mobileCollectedPoisha, depositedPoisha, onHandPoisha, confirmedAt, note }` · `{ userId:1, businessDate:1 } unique`.

### visits
`{ clientId, branchId, customerId, userId, checkInAt, checkOutAt, outcome, geo {point, accuracyM, mock, distanceToPinM, fixAt?, pin? {lat,lng}} | null, geoUnavailableReason, photoMediaIds[], deviceTime, receivedAt, source: 'manual'|'suggested', stopId?, flags[], coWork: { sessionId, participantIds[] } | null }` · `{ clientId:1 } unique`, `{ customerId:1, checkInAt:-1 }`, `{ userId:1, checkInAt:-1 }`, `{ branchId:1, checkInAt:-1 }`, `{ 'coWork.sessionId':1 } sparse`, `{ 'coWork.participantIds':1, checkInAt:-1 } sparse`.
- 1.81.0 (FR-VIS-007): `geo.fixAt` is when the phone took the fix; `geo.pin` is the customer pin `distanceToPinM` was measured to (absent on older visits and when the customer had no pin). A point taken outside duty hours is never stored: `geo` is null and `geoUnavailableReason` is `off_duty` (ADR-083). Optional fields, no migration.
- `coWork` is set only when at least one colleague was an accepted member of the session at `checkInAt`; `participantIds` never contains the recorder (`userId`) (FR-CW-003).

### cowork_sessions
> 1.34.0 (FR-CW-006): optional `endedBy` (user id) and `endReason`, set only when an office user ended the session. No migration: additive and optional.
`{ branchId, businessDate, status: 'open'|'ended', createdBy, note, members: [{ userId, status: 'invited'|'accepted'|'rejected'|'left', invitedBy, invitedAt, respondedAt, leftAt }], clientIds[], createdAt, endedAt }` · `{ 'members.userId':1, businessDate:-1 }`, `{ branchId:1, businessDate:-1 }`, `{ status:1, businessDate:1 }`, `{ clientIds:1 }`.
- One document per group and business day. Members keep their accept and leave times, so the participants of any visit can be worked out later from `checkInAt` alone. `clientIds` holds the request ids that built the session (idempotent retries).

### staff_tasks [ADDED]
`{ branchId, assigneeId, createdBy, title, note | null, dueDate: 'YYYY-MM-DD' | null, status: 'open'|'resolve_requested'|'resolved'|'cancelled', resolveNote | null, resolveRequestedAt | null, decisionNote | null, decidedBy | null, decidedAt | null, events: [{ type: 'created'|'edited'|'resolve_requested'|'verified'|'rejected'|'cancelled', by, at, note | null }], clientId | null, createdAt, updatedAt }` · `{ assigneeId:1, status:1, _id:-1 }`, `{ branchId:1, status:1, _id:-1 }`, `{ status:1, dueDate:1 }`, `{ createdBy:1, clientId:1 } unique, partial on string clientId`.
- Free-form job for one field staff member, not tied to a customer (FR-TASK-001). `branchId` is one of the assignee's branches. `events` is the history shown in the drawer; a reject clears `resolveNote` / `resolveRequestedAt` (the event keeps them). Sync entity `task` goes only to `assigneeId`.

### map_places [ADDED 2026-11-22]
`{ clientId | null, branchId | null, name (≤ 60), note (≤ 200) | null, icon: 'shop'|'market'|'mosque'|'school'|'bank'|'hospital'|'bus_stop'|'office'|'landmark'|'other', point: GeoJSON Point [lng, lat], status: 'active'|'deleted', version, pendingMove: { lat, lng, requestedBy, requestedAt, reason | null, clientId } | null, lastMoveDecision: { decision: 'approve'|'reject', by, at, reason | null, requestedBy } | null, events: [{ type: 'created'|'edited'|'moved'|'move_requested'|'move_approved'|'move_rejected'|'deleted', by, at, note | null, from: {lat,lng} | null, to: {lat,lng} | null, clientId | null }], createdBy, updatedBy, createdAt, updatedAt, deletedAt | null, deletedBy | null, deleteReason | null }` · `{ branchId:1, status:1, _id:-1 }`, `{ point: '2dsphere' }`, `{ status:1, 'pendingMove.requestedAt':1 }` partial on an open request, `{ createdBy:1, clientId:1 } unique, partial on string clientId` (migration `places/20261122-0001-places-indexes`); `{ status:1, _id:-1 }` (1.42.0, migration `places/20261122-0002-places-status-index`).
- Text markers on the map (FR-PLC-001, ADR-051). Not customer data, not a tracking point: no device location is stored. `branchId` = the creator's first branch, null when they have none (rows before 1.42.0 may hold a branch they chose); since 1.42.0 (ADR-054) it is informational only and **not a scope**: every branch sees every place. The API shows null as `''`. Never hard-deleted (`status: deleted` keeps the history); `version` goes up on every change. One open move request at a time (`pendingMove`); the API shows `location {lat,lng}` and leaves out the request `clientId`. Sync entity `place` fans out to every branch (one `sync_changes` entry per branch, 1.42.0); resync floor `sync_floor:places-all-branches`.

### notes
`{ clientId, branchId, customerId, authorId, category: 'general'|'payment'|'complaint'|'address'|'family', text, voiceMediaId?, visitClientId?, editableUntil, createdAt }` · `{ clientId:1 } unique`, `{ customerId:1, createdAt:-1 }`, `{ authorId:1, createdAt:-1 }` (1.62.0, staff activity; migration `notes/20261203-0001-notes-by-author`).

### contact_attempts
`{ clientId, branchId, customerId, userId, channel: 'call'|'sms'|'whatsapp', target: 'customer'|'guarantor' (1.12.0, default customer), phoneIndex | null, at, durationSec | null, outcome | null, note | null, receivedAt }` · `{ clientId:1 } unique`, `{ customerId:1, at:-1 }`. Phone numbers are never stored here (index into the customer's phones; the guarantor has one phone).

### promises
`{ clientId, branchId, customerId, erpPlanId, ownerId, createdBy, promisedDate, promisedAmountPoisha, note, status: 'open'|'kept'|'partially_kept'|'broken'|'superseded'|'cancelled', evaluatedAt, paidTowardsPoisha, supersededBy }` · `{ clientId:1 } unique`, `{ ownerId:1, promisedDate:1, status:1 }`, `{ customerId:1, status:1 }`, `{ branchId:1, promisedDate:1 }`.

- **1.62.0 (FR-PRM-008, FR-REP-012):** indexes `{ createdBy:1, createdDate:1 }` (promises a person made in a period) and `{ status:1, branchId:1, promisedDate:1 }` (broken promises report), migration `promises/20261203-0001-promises-activity-indexes`. No data change.
- **1.58.0 (FR-LOC-018, ADR-076):** `geo: { lat, lng, accuracyM, mock } | null`, `geoUnavailableReason` (set for an app promise without a location: the app's reason or `no_fix`), `flags: ['no_location'|'mock_location']`. Older promises have none (read as `geo: null`, `flags: []`). No migration.
- **1.54.0 (FR-PRM-007, ADR-072):** `createdDate` (already stored) is now in the API. Index `{ customerId:1, _id:-1 }` (migration `promises/20261130-0001-promises-history-index`) for history pages. Setting `promises.graceDays` default 0; migration `promises/20261130-0002-grace-days-zero` sets a stored global value `1` with `updatedBy: null` to `0` (audited as system); admin-saved values and branch overrides are kept.
- **1.45.0 (FR-PRM-006, ADR-059):** `followUpOf` (id of the broken / partially kept promise this one follows up, null), `followUpId` (newest non-cancelled follow-up of this promise, null; recomputed when a follow-up is cancelled), `attempt` (1, 2, 3…; missing on old rows = 1), `chainRootId` (first promise of the chain; missing = own id), `noFollowUpAlertedAt` (internal: the office was told once, `promises.follow-up-alert`). Indexes (migration `promises/20261123-0001-promises-follow-up-indexes`): `{ status:1, followUpId:1, closedAt:-1 }` (brokenWithoutFollowUp), `{ followUpOf:1 }`, `{ customerId:1, createdAt:-1 }` (recentPromises). No data migration.

### media
`{ _id, ownerId, kind: 'visit_photo'|'deposit_slip'|'selfie'|'location_proof'|'refund_proof'|'voice_note'|'export', bucketKey: 'media/2026/11/15/<uuid>.jpg', contentType, sizeBytes, sha256, width, height, capturedAt, geo, status: 'pending'|'confirmed', thumbKey }` · `{ sha256:1 }`, TTL on pending: `{ createdAt:1 } partial(status=pending) 1 day` (implemented by job since TTL partial filters on status are allowed).

- **As built (1.37.0, ADR-050):** `{ ownerId, branchId, kind, contentType, sizeBytes, sha256, key, status: 'pending'|'uploaded'|'deleted', capturedAt, geo, createdAt, confirmedAt, cloud: { provider: 'cloudinary', publicId, version, bytes, format, copiedAt } | null, baseRemovedAt | null, deleted: { at, by, byName, reason, scope: 'purge'|'attendance_day', filesRemovedAt } | null }` · `{ ownerId:1, sha256:1, kind:1 } unique`, `{ status:1, createdAt:1 }`, `{ kind:1, status:1, createdAt:1 }` (purge, migration `media/20261122-0001-media-purge-index`). `cloud` is set once the photo is in Cloudinary; the base-store copy is then removed (`baseRemovedAt`). A deleted row is kept as the log; `deleted.filesRemovedAt` once Cloudinary and the base store are clean. No data migration: old rows have neither field. With driver `cloudinary` (1.40.0, ADR-053) a photo uploaded straight to Cloudinary gets `cloud` and `baseRemovedAt` at confirm.

### attendance_events
`{ clientId, userId, branchId, businessDate, type: 'work_in'|'break_start'|'break_end'|'work_out', at, deviceTime, receivedAt, geo|null, geoUnavailableReason, selfieMediaId?, selfieDeleted?: { at, by, byName, mediaId } (1.37.0, FR-MED-004: the photo was deleted by an admin; selfieMediaId is then null), selfiePendingSince: Date|null (1.57.0, FR-ATT-016: the app announced the photo; cleared when linked), appVersion: string|null (1.57.0: X-Client of the delivering request), source: 'app'|'correction'|'system', correction?: { by, reason, replacesEventId }, replacedBy?, flags[] }` · `{ clientId:1 } unique`, `{ userId:1, businessDate:1, at:1 }`, `{ selfiePendingSince:1 }` (1.57.0, migration `attendance/20261130-0001-attendance-selfie-pending-index`). Since 1.57.0 an app event without a location whose app sent no reason stores `geoUnavailableReason: null` (read as `not_reported`); before it stored `no_fix`. Flags may include `selfie_upload_stuck` (1.57.0). No data migration: older events have neither new field (read as null). Append-only: a correction adds an event and marks the replaced one with `replacedBy`; the auto work-out is a `system` event.

### attendance_days
Derived, rebuildable from events. `{ userId, branchId, businessDate, status: 'not_started'|'on_duty'|'on_break'|'off_duty'|'present'|'late'|'absent'|'leave'|'holiday'|'weekly_off', state, firstIn, lastOut, lateMin, breakMin, overBreakMin, windowBreakMin (1.25.0), overtimeMin (1.25.0; absent on older days, which are derived again on read), lateKind: 'none'|'small'|'big' and halfDay (1.55.0, FR-ATT-015; a closed day without lateKind is derived again on its next read, no migration), [not stored: `gpsOffMin` / `silentMin` (1.58.0) are added at read time from `tracking_gaps` / the live computation], breaks: [{start,end}], dutyMin, autoClosed, corrected, closed, flags[], shift: {start,end}, countedPresent (1.60.0; absent on older days → read as firstIn != null), override: { status, reason, by, byName, at, changeId } | null, overrideHistory: [{ changeId, at, by, byName, from, to, reason }], erpSync: { state: 'pending'|'synced'|'refused', changeId, code, message, at } | null }` · `{ userId:1, businessDate:1 } unique`, `{ branchId:1, businessDate:1 }`, `{ closed:1, state:1 }`.
- **1.63.0 (FR-ATT-018):** `override.source` and `overrideHistory[].source` (`fos` | `erp`; missing = `fos`) and `erpCorrection { status, firstIn, lastOut, reason, byName, at }` (the ERP's latest correction read back; only written when its `at` is newer). Not derived either; no migration (optional fields).
- **1.60.0 (FR-ATT-017, ADR-079):** `override`, `overrideHistory` and `erpSync` are the only fields of the day that are not derived: re-deriving the day (`recompute`) never writes them and applies the override on top of the events (status, late, half day, overtime, `countedPresent`, flag `overridden`). `overrideHistory` is append-only (`$push`). An override on a day with no stored row creates it. No migration: older days have none of these fields and read `override: null`, `overrideHistory: []`, `erpSync: null`, `countedPresent` from `firstIn`.

### activity_items · activity_seen [ADDED 2026-11-21]
`activity_items { key (unique: 'collection:<id>', 'visit:<id>', 'promise:<id>', 'pin:<proposalId>'), type: 'collection'|'visit'|'promise'|'pin', branchId, actorId, customerId, entity, entityId, data { amountPoisha?, method?, outcome?, promisedDate?, applied?, flags? }, at }` · `{ key:1 } unique`, `{ branchId:1, _id:-1 }`, TTL `{ at:1 }` 45 days. Written only from domain events (FR-ACT-001). `activity_seen { userId (unique), at }`: until when each person has looked at the feed.

### leave_requests [ADDED]
`{ userId, branchId, type: 'casual'|'sick'|'other', from, to, reason, status: 'pending'|'approved'|'rejected'|'cancelled', decidedBy, decidedAt, decisionReason, cancelledAt, createdAt }` (`cancelled`/`cancelledAt` since 1.12.0; only the requester cancels, only while pending) · `{ userId:1, from:1 }`, `{ branchId:1, status:1, createdAt:-1 }`.

### staff_targets [ADDED]
`{ branchId, userId | null, kind: 'set'|'cleared', amountPoisha | null, visits | null, effectiveFrom: 'YYYY-MM-DD', reason, setBy, setAt }` · `{ userId:1, effectiveFrom:1 }`, `{ branchId:1, userId:1, effectiveFrom:1 }`.
- Append-only (ADR-030). `userId: null` is the branch default. The value for a person on a day is the latest personal record with `effectiveFrom ≤ day` (same day: later `setAt`), unless it is `cleared` or missing, in which case the latest branch default applies; no record means 0. `visits` may be fractional (co-work credit). Days that are not working days for the person (weekly off, holiday, approved leave) have no target. Planning values only: never money truth.

### storage_objects (drivers `db` and `cloudinary`, ADR-039/051)
`{ _id: <object key, e.g. selfie/<userId>/<sha256>.jpg>, contentType, sizeBytes, body: Binary, storedAt }`. Used only when the host has no S3 (Vercel test deployments); with S3 this collection stays empty. No extra index (lookups are by `_id`). Media ≤ 1 MB, exports below the 16 MB document limit. With `cloudinary` it holds exports, voice notes and photos whose Cloudinary upload failed (until the copy job moves them).

### storage_cloud_objects [ADDED 1.40.0] (driver `cloudinary` only, ADR-053)
`{ _id: <object key>, publicId, version, bytes, format, contentType, storedAt }`. A photo the phone uploaded that is already in Cloudinary but not yet confirmed. The confirm copies it to `media.cloud` and removes the record; an admin delete of an unconfirmed upload removes the Cloudinary file through it. Lookups by `_id`; no index, no migration (created on first write).

### prospects [ADDED 2026-11-23, FR-PRO-001, ADR-061]
`{ clientId, name, phones: [{ number: '+8801XXXXXXXXX', label | null }], address | null, note | null, location: { lat, lng, accuracyM | null } | null, branchId, createdBy: { id, name }, createdAt, createdDate (Dhaka), status: 'new'|'contacted'|'converted'|'dropped', statusChangedAt, convertedCustomerId | null, convertedErpCustomerId (customer code) | null, convertedAt | null, convertedDate (Dhaka, internal) | null, convertedBy: { id, name } | null, fromProspectId | null, history: [{ status, at, by: { id, name }, reason, convertedCustomerId, convertedErpCustomerId }], updatedAt, version }` · `{ clientId:1 } unique`, `{ branchId:1, createdAt:-1 }`, `{ 'createdBy.id':1, createdAt:-1 }`, `{ status:1, branchId:1 }` (migration `prospects/20261123-0001-prospects-indexes`). Never deleted; never written to the ERP. **1.58.0 (FR-LOC-018, ADR-076):** `flags: ['no_location']` and `geoUnavailableReason` on a prospect created in the staff app without a location (kept after a later edit adds one); older rows read `flags: []`, `geoUnavailableReason: null`. No migration.

### requests [ADDED 2026-11-24, FR-REQ-001..006, ADR-066]
`{ clientId, type: 'request'|'report'|'inform'|'complaint', priority: 'normal'|'important', title, body, customerId | null, photoMediaIds: [mediaId], branchId, createdBy: { id, name }, createdAt, createdDate (Dhaka), status: 'open'|'in_progress'|'forwarded'|'resolved'|'closed'|'reopened', level: 'area_manager'|'super_admin', currentQueue: 'area_manager'|'super_admin'|'assignee', assignee: { id, name } | null, participantIds: [userId] (creator + every assignee ever: who hears about changes on sync), dueAt | null, resolvedAt | null, resolvedBy | null, resolutionNote | null, closedAt | null, closedDate (Dhaka, bootstrap window) | null, timeline: [{ id, kind: 'created'|'comment'|'forwarded'|'assigned'|'status_changed'|'resolved'|'reopened'|'closed', at, actor: { id, name }, note | null, from: { queue, user } | null, to: { queue, user } | null, status: { from, to } | null, clientId (comments) | null }], updatedAt, version }` · `{ clientId:1 } unique`, `{ branchId:1, status:1, _id:-1 }`, `{ status:1, currentQueue:1, _id:-1 }`, `{ 'createdBy.id':1, _id:-1 }`, `{ 'assignee.id':1, status:1 }`, `{ createdDate:1 }` (migration `requests/20261124-0001-requests-indexes`, indexes only, idempotent). `timeline` is append-only (`$push` only). Never deleted; never sent to the ERP.

### jobs (scheduler leases, ADR-008/058)
`{ _id: job name, lastRunKey: 'YYYY-MM-DDTHH:mm' (UTC minute of the last schedule slot claimed), lockedUntil, lastStartedAt, lastFinishedAt, lastError, runs }`. 1.45.0: the key is the slot's minute, not the tick's; only a newer slot can claim it. Existing documents keep working unchanged.

## 5. Location

### location_points (time-series collection)
```js
db.createCollection('location_points', {
  timeseries: { timeField: 'recordedAt', metaField: 'meta', granularity: 'seconds' },
  expireAfterSeconds: 7776000   // 90 days, from setting location.retentionDays (migration updates via collMod)
});
```
Document: `{ recordedAt, meta: { userId, branchId, deviceId }, lat, lng, accuracyM, speedMps, headingDeg, altitudeM, activity: 'still'|'walking'|'on_bicycle'|'in_vehicle'|'unknown', battery: 0.64, charging, mock: false, receivedAt }`
Secondary index: `{ 'meta.userId': 1, recordedAt: 1 }`.

Since 1.22.0 a point may carry `lowAccuracy: true` (worse than `location.maxAccuracyM`): live marker only, excluded from route, stops and distance (ADR-041). `location_latest` has the same flag for its point.

### location_latest
`{ _id: userId, branchId, point, accuracyM, recordedAt, battery, activity, mock, heartbeatAt, gpsEnabled, permission, bgRestricted, appVersion, trackingProvider, trackingProviderFallback }` · `{ branchId:1 }`. The marker only moves forward in time; "on break" is read from attendance when the map is requested, not stored.

- **1.96.0 (FR-LOC-019):** `precise` (boolean | null): false when the phone reports approximate-only location; set by state events. `location_state_events` add `precise` too. No index, no migration.
- **1.58.0 (FR-LOC-014/015, ADR-076):** `lastStateAt` (newest state event), `deviceStateAt` (when gps / permission / battery were last reported by a heartbeat, state event or sync `deviceState`; an older report never overwrites a newer one), `batteryOptimized`, `gpsOffSince`, `permissionDeniedSince` (first report that said off; cleared by on, a granted permission or a newer point). No data migration.

### location_heartbeats
`{ userId, at, battery, charging, gpsEnabled, permission: 'always'|'while_in_use'|'denied', bgRestricted, appVersion, pendingPoints, pendingMutations, trackingProvider, trackingProviderFallback }` · `{ userId:1, at:-1 }`, TTL 30 days on `at`.

### location_state_events [ADDED 1.58.0, FR-LOC-014, ADR-076]
`{ userId, branchId, deviceId, businessDate, at, kind: 'gps_off'|'gps_on'|'permission_changed'|'service_started'|'service_stopped'|'app_killed_detected'|'boot'|'battery_saver_on'|'battery_saver_off'|'mock_detected', permission | null, gpsOn | null, batteryOptimized | null, reason | null, receivedAt }` · `{ userId:1, at:1 }`, TTL 90 days on `at` (migration `location/20261130-0001-tracking-indexes`). Only events taken on duty are written (CLAUDE.md §2.12).

### tracking_incidents [ADDED 1.58.0, FR-LOC-017, ADR-076]
`{ userId, branchId, kind: 'tracking_lost'|'gps_off', reason: 'gps_off'|'permission_denied'|null, since, businessDate, openedAt, open: true (removed on resolve), resolvedAt | null, resolvedBy: 'point'|'gps_on'|'off_duty'|null, lastWakeAt | null, wakes }` · `{ userId:1, kind:1 } unique partial(open: true)` (one open incident per user and kind), `{ userId:1, businessDate:1 }`, TTL 365 days on `openedAt`.

### tracking_gaps [ADDED 1.58.0, FR-LOC-016, ADR-076]
Written by the nightly `location.summarize` job for each field staff member who was on duty (re-runnable; replaces the day). `{ userId, branchId, businessDate, day, gpsOffMin, silentMin, intervals: [{ kind: 'gps_off'|'silent', from, to, minutes, reason }], computedAt }` · `{ userId:1, businessDate:1 } unique`, TTL 730 days on `day`. Today is computed live, never stored.

### location_stops
Written by the nightly `location.summarize` job (re-runnable; replaces the day). `{ userId, branchId, businessDate, start, end, dwellMin, lat, lng, customerId?, customerName?, distanceToPinM?, visitId?, pointsCount }` · `{ userId:1, businessDate:1 }`, TTL 365 days on `end`.

### location_daily_summaries
`{ userId, branchId, businessDate, day, distanceKm, movingMin, stoppedMin, stopsCount, customerStops, firstPointAt, lastPointAt, gapsMin, mockPoints }` · `{ userId:1, businessDate:1 } unique` · TTL 730 days on `day`.

## 6. Notifications, inbox, sync, audit

- `notifications { userId, type, title {bn,en}, body {bn,en}, data, readAt, createdAt }` · `{ userId:1, createdAt:-1 }` · TTL 90 days. `pushed` is true once at least one of the user's devices took the push. 1.87.0 (C4): pushes of more than 25 recipients, and pushes no device of the user could take, go through the outbox type `notifications.push` (`{ ids[] }`, at most 100 notifications each); one not delivered within 2 hours is dropped.
- `push_tokens` → stored on `devices.fcmToken` (one per device). Since 1.59.1 (ADR-078) a token FCM reports as `UNREGISTERED`, `SENDER_ID_MISMATCH` or token `INVALID_ARGUMENT` is cleared from its device (`dropPushToken`); no new collection or index.
- `broadcasts [ADDED] { title {bn,en}, body {bn,en}, branchIds[], roles[], requireAck, createdBy, createdAt, recipientIds[], ackedBy[], acks: [{userId, at}], clientId? }` · `{ recipientIds:1, _id:-1 }`, `{ createdBy:1, clientId:1 } unique, partial on string clientId` (1.87.0, migration `notifications/20261213-0001-broadcast-client-id`; before it runs a repeat is still found by a lookup, only two sent in the same instant could both be made). `ackedBy` is the membership list; `acks` (1.12.0) keeps when each recipient read it (the phone's tap time for offline reads, kept between sending and receipt). Broadcasts sent before 1.12.0 have no times.
- `inbox_items [ADDED] { key (dedupe, e.g. 'collection.conflict:6750…'), type, severity: 'low'|'medium'|'high'|'critical', branchId, entity, entityId, summary {bn,en}, permission | null (1.42.0, ADR-054: also shown to every holder of this permission in any branch, e.g. `place.manage` for `place.move_request`; absent on older rows = null), status: 'open'|'snoozed'|'resolved', snoozedUntil, resolvedBy, resolvedAt, createdAt }` · `{ key:1 } unique`, `{ branchId:1, status:1, severity:-1, createdAt:-1 }`. 1.62.0 (FR-INB-004): `context { customer? {id, name?, code?}, staff? {id}, amountPoisha?, date?, breakCount?, promiseId? } | null` (older rows: null; an item about a user reads its staff from `entityId`); staff name and branch code are looked up when listed. No migration.
- `sync_changes { seq (int64 from counters), userIds: [] (audience), branchId, fanoutBranchId (1.19.0: also every device of this branch, ADR-038), entity, entityId, op: 'upsert'|'delete', at }` · `{ userIds:1, seq:1 }`, `{ fanoutBranchId:1, seq:1 }` · TTL 30 days (devices older than 30 days get a full resync: `410 CURSOR_EXPIRED`). The `sync_seq` counter and the rows are always written in one transaction (the caller's or `recordChanges`' own), so a reader never sees a head seq whose row is not there yet.
- `device_sync_state { deviceId, userId, branchId, lastPullSeq, lastPullAt, lastPushAt, pendingReported, lastError, appVersion, lastSeenAt (1.57.0), deviceState: { outboxPending, mediaPending, mediaFailed, locationPermission, gpsOn, batteryOptimized, reportedAt } | null (1.57.0, FR-ATT-016: latest value of each field the phone reported) }` · `{ deviceId:1, userId:1 } unique`, `{ branchId:1, lastPullAt:-1 }`. `appVersion` is written from the X-Client header of every sync call since 1.57.0 (it was declared but never written before). No data migration.
- `counters { _id: 'sync_seq', value }`; resync floors `{ _id: 'sync_floor:<reason>', value }` (1.20.1, ADR-038 addendum: a pull cursor below the highest floor answers `410 CURSOR_EXPIRED`; `sync_floor:customers-branch-wide` is set at the first boot of 1.20.1 on a database with history, 0 on an empty one).
- `rate_limits { _id: '<METHOD> <route>|<key>', count, resetAt }` — shared rate-limit counters of the routes with their own limit (auth, location ingest, ERP webhook); TTL on `resetAt` 1 h (migration `system/20261212-0002-rate-limits-ttl`).
- 2026-12-13 (API audit): indexes `collections {branchId:1, recordedAt:-1, _id:-1}`, `{recordedAt:-1, _id:-1}` (migration `collections/20261213-0002-collections-list-order`) and `audit_logs {branchId:1, seq:-1}`, `{actorId:1, seq:-1}` (migration `audit/20261213-0001-audit-seq-indexes`). `devices` adds `precise` (boolean | null) and `preciseAt`; `promises` adds optional `effectsPending` / `remindPending` (boolean, set with a status / reminder change and removed once its event went out).
- `geocode_cache { _id: 'r:<lat 4dp>,<lng 4dp>', address: {line, lineBn, area, city, district, postCode} | null, createdAt }` — 1.97.0 (ADR-088) reverse-geocode answers; TTL 30 days on `createdAt` (migration `system/20261213-0001-geocode-cache-ttl`).
- `job_progress { _id: jobName, key, cursor, done, updatedAt }` [ADDED 2026-12-13, C3]: where a long nightly job got to for `key` (the business date): the last staff id it finished, and whether the day is done. Used by `location.summarize` and `attendance.finalize`. Created on first use, no migration.
- `scheduler_ticks { _id: 'scheduler', lastTickAt, ticks }` [ADDED 2026-12-13, 1.88.0, D1]: when the shared scheduler last looked for due jobs; read by `GET /system/jobs`. Created on first tick, no migration.
- `outbox`, `jobs` — see 04-architecture §6.5. Indexes on `outbox`: `{ status:1, nextAttemptAt:1 }`, `{ type:1, status:1, nextAttemptAt:1 }` (migration `system/20261212-0001-outbox-indexes`). `jobs { _id: name, lastRunKey, lockedUntil, pending, attempts, lastStartedAt, lastFinishedAt, lastError, runs }`: `pending` = the claimed slot has not finished; it is started again at most 3 times (`attempts`).
- `audit_logs { at, actorId, actorRole, action, entity, entityId, branchId, before, after, reason, ip, deviceId, requestId, prevHash, hash }` · `{ at:-1 }`, `{ entity:1, entityId:1, at:-1 }`, `{ actorId:1, at:-1 }`, `{ branchId:1, action:1, at:-1 }`. Mongo user for the API has **insert + find only** on this collection (custom role). Retention: money actions 8 years, others 3 years (job, OD-09).

## 7. Reports

- `overdue_snapshots { businessDate, branchId, buckets: {d1_30:{count,amountPoisha}, d31_60, d61_90, d90p}, totalOverdue: {count,amountPoisha}, badSuggested, tagged, takenAt }` · unique `{ businessDate:1, branchId:1 }` · retained 5 years. Written by `reports.overdue-snapshot` at 23:50 Dhaka; cached ERP values, never an official balance.
- `exports { requestedBy, type, format, params, locale, status: 'queued'|'running'|'ready'|'failed', storageKey, rows, error, createdAt, finishedAt, expiresAt }` · `{ status:1, createdAt:1 }`, TTL on `expiresAt` (7 days). The file is stored under `exports/<id>/…` in the private bucket.
- `report_erp_cache [ADDED 1.62.0, FR-REP-012] { _id: 'perf:<from>:<to>:<erpBranchId|all>', value (mapped ERP GET /performance answer), erpFetchedAt, expiresAt }` — the ERP's last answer, never truth; served without asking the ERP while younger than `erp.hrCacheMin`, shown as stale with its `erpFetchedAt` when the ERP cannot be reached. `{ expiresAt:1 }` TTL 0 (40 days; migration `reports/20261203-0001-report-erp-cache-ttl`).
- `daily_metrics` is **not created** (ADR-028): staff performance is aggregated from the source collections at request time. The planned shape, if volumes later need it: `{ businessDate, branchId, userId, visits, uniqueCustomers, collectionsCount, collectedPoisha: {…}, promisesDue, promisesKept, present, lateMin, breakMin, dutyMin, fieldMin, distanceKm }` · `{ businessDate:1, branchId:1, userId:1 } unique`.

## 8. Migrations
- Tool: `migrate-mongo`-style runner in `core/db/migrations` with changelog collection `migrations_changelog { id, module, appliedAt, checksum }`.
- File naming: `src/modules/<module>/migrations/20261115-0001-create-collections-indexes.ts` exporting `up(db)`; **no down** (forward-only), every migration idempotent (`createIndex` is safe; data migrations check `schemaVersion`).
- Index builds on large collections run in a rolling fashion via Atlas; migration logs duration.
- CI runs all migrations on an empty DB and on the latest staging snapshot (sanitized) before release.

## 9. Capacity estimate (100 staff)

| Collection | Growth | 1-year size (approx) |
|---|---|---|
| location_points | 120k/day, ~150 B compressed | ~5 GB raw over 90 days retained ≈ 1.6 GB on disk with TS compression |
| collections | 3k/day | ~1.1M docs, ~1.5 GB |
| visits | 4k/day | ~1.5M docs, ~1 GB |
| audit_logs | ~20k/day | ~7M docs, ~5 GB |
| erp_customers | 100k docs | ~1 GB |
Photos in object storage: ~1 GB/day → ~365 GB/year (lifecycle: move to infrequent access after 90 days; retention 3 years, OD-09).
Atlas M10 is enough for launch; plan M20 at > 60 staff or when working set > 2 GB.

## 10. Backup and restore
- Atlas cloud backup: snapshots every 6 h, retained 7 days; daily retained 30 days; weekly 12 weeks; monthly 12 months; continuous PITR 48 h (M10+).
- Object storage: bucket versioning ON, replication to second region/provider (proposed).
- **Monthly restore drill** (`scripts/restore-drill.sh` + runbook): restore latest snapshot to staging cluster, run `scripts/verify-restore.ts` (counts, latest collection timestamp, hash chain of audit log), record result in `docs/runbooks/restore-log.md`.

### Ashar Alo (database `MF_DB_NAME`, collections `mf_*`): customers and loans (A4)
`mf_customers`, `mf_loans`, `mf_loan_adjustments` (append-only), `mf_customer_history`; counters `cust:{branch}` and `loan:{branch}:{year}` in `mf_counters`. Field list and indexes: ashar-alo `docs/05-data-model.md §2.3`. Derived caches on the customer (`totals`, `payState`, `status`, `searchText`) are refreshed after every change of its loans. Samities (FR-MF-230): `mf_samities` (`branchId`, `code` unique per branch, `name`, `note`, `active`, `version`); `mf_users.samityIds[]`; `samityId` on `mf_customers` and copied onto `mf_loans`, `mf_collections`, `mf_promises`, `mf_visits`, `mf_pin_proposals`, `mf_notes`, `mf_contact_attempts`, `mf_inbox` (rewritten when the member moves; migration `20261205-0003-mf-samities` adds the indexes). Migration of the A3 index set to cover these collections is a follow-up (the A4 queries are small; indexes are added before the pilot, MF-8).

