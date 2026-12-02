# 02 — Requirements (master catalog)

> This file is the **master catalog** for the whole system. Every FR-ID is defined here once.
> `admin-web/docs/02-requirements.md` and `staff-app/docs/02-requirements.md` list the subset each client implements, using the **same IDs**, plus client-only UI requirements.
> The **permission catalog (§3)** is the single definition of every permission key.

## 1. Conventions

- **ID format:** `FR-<AREA>-<NNN>` for functional, `NFR-<AREA>-<NNN>` for non-functional. IDs are never reused; dropped items stay with status `dropped`.
- **Status:** `proposed` (not yet approved by client) · `active` (approved, to be built) · `done` · `dropped`.
  - Everything from the client brief is `active`.
  - Everything this spec added is `proposed` and marked **[ADDED]**. The client approves or drops them; nothing else in the spec breaks if one is dropped, because each lives in its own module or behind its own flag.
- **Phase:** P0 foundation · P1 MVP · P2 location · P3 reports · P4 premium/hardening (see 09-progress).
- **Repos:** `A` field-api · `W` admin-web · `M` staff-app (mobile).
- **Module:** the field-api module that owns the rule (see 04-architecture §3).
- **Test:** U unit · I integration (API + Mongo) · C contract (Laravel fixtures / OpenAPI) · E e2e · D manual device checklist.
- **Time:** every date rule is evaluated in **Asia/Dhaka**. "Today" = the Dhaka calendar date.
- **Money:** integer **poisha** (1 BDT = 100 poisha) in storage and API (`amountPoisha`). Display in BDT with `৳` and Bangla or Latin digits per user setting.

## 2. Roles

| Role key | Description | Scope |
|---|---|---|
| `super_admin` | Owner / head office | All branches. Implicitly holds every permission except reserved namespaces (`microfinance.*`) until the microfinance flag and legal sign-off exist. Cannot be locked out: at least one active super admin must always exist. |
| `area_manager` **[ADDED 2026-11-24]** | "Secretary-style" second-most-powerful admin (1.48.0, ADR-065): sees all the work, resolves most things, forwards to the super admin | **All branches**, like the super admin (role-level rule in `core/security` `ALL_BRANCH_ROLES`, so new branches are covered without editing the user). `branchIds[0]` is only the home branch (where their own records belong). Holds the catalog defaults in the AM column, and never `user.manage`, `rbac.manage`, `flag.manage`, `settings.manage` (no override can grant them). Device-bound in the staff app like every role except the super admin (1.51.0, ADR-069; setting `devices.multiDeviceRoles`); web logins are not bound. |
| `branch_manager` | Manages one or more branches | `user.branchIds[]` |
| `field_staff` | Collects and visits | Every customer of their branches (one or more) since 1.19.0 (FR-CUS-015); only the ones assigned to them where a branch sets `customers.staffVisibility = assigned` |
| `viewer` **[ADDED]** | Read-only (e.g. accounts, auditor) | `user.branchIds[]` or all |

A user has exactly **one role** and one or more `branchIds`. Effective permissions are computed as described in §3.3.

## 3. Permission catalog (single source of truth)

### 3.1 Keys

Defaults: SA = super_admin, AM = area_manager (1.48.0), BM = branch_manager, FS = field_staff, VW = viewer. ● = granted by default, ○ = not granted by default (toggleable), — = never (reserved, or `neverFor` the role: no override can grant it, ADR-065).

| Key | Meaning | SA | AM | BM | FS | VW | Module |
|---|---|---|---|---|---|---|---|
| `user.view` | List/view users in scope | ● | ● | ● | ○ | ● | users |
| `user.manage` | Create/edit/deactivate users, reset password, in scope (only a super admin creates or manages SA/AM/BM) | ● | — | ○ | ○ | ○ | users |
| `rbac.view` | View roles, overrides, effective permissions | ● | ● | ● | ○ | ○ | rbac |
| `rbac.manage` | Change branch/user permission overrides | ● | — | ○ | ○ | ○ | rbac |
| `branch.view` | View branches | ● | ● | ● | ● | ● | branches |
| `settings.manage` | Org settings, duty hours, thresholds, holidays | ● | — | ○ | ○ | ○ | settings |
| `erp.sync` | "Sync from ERP": pull the latest customer data from the ERP now (1.17.0) | ● | ● | ● | ○ | ○ | erp-gateway |
| `flag.manage` | Toggle feature flags (global / per branch) | ● | — | ○ | ○ | ○ | flags |
| `device.manage` | View devices, revoke sessions, unbind device | ● | ● | ● | ○ | ○ | devices |
| `customer.view` | View customers in scope (list, detail, plan, schedule, payments) | ● | ● | ● | ● | ● | customers |
| `customer.export` | Export customer lists | ● | ● | ● | ○ | ○ | customers |
| `customer.phone.manage` | Add or remove extra phone numbers of a customer (1.23.0; kept in FOS, never sent to the ERP) | ● | ● | ● | ● | ○ | customers |
| `customer.location.propose` | Propose a corrected pin | ● | ● | ● | ● | ○ | customers |
| `customer.location.approve` | Approve/reject pin corrections; set a pin on the map (1.11.0); delete a pin (1.17.0) | ● | ● | ● | ○ | ○ | customers |
| `tag.view` | See bad-customer suggestion, tag and history | ● | ● | ● | ● | ● | tags |
| `tag.set` | Tag/untag (reason required) | ● | ● | ● | ● | ○ | tags |
| `tag.approve` | Review queue: approve/revert staff-set tags, act on "balance cleared" prompts | ● | ● | ● | ○ | ○ | tags |
| `collection.record` | Record a field collection | ● | ● | ● | ● | ○ | collections |
| `collection.view` | View collections in scope (the branch for FS) | ● | ● | ● | ● | ● | collections |
| `collection.void` | Void a collection **not yet posted** to ERP (reason required) | ● | ● | ● | ○ | ○ | collections |
| `collection.withdraw` | Withdraw (delete) your own **cash** collection until it is deposited (the row is kept as voided) | ● | ● | ● | ● | ○ | collections |
| `collection.edit` | Correct the amount, note or payer of your own cash collection until it is deposited and before the ERP was sent it | ● | ● | ● | ● | ○ | collections |
| `collection.resolve` | Resolve conflicts | ● | ● | ● | ○ | ○ | collections |
| `cash.view` | View cash positions (own only for FS) | ● | ● | ● | ● | ● | cash |
| `cash.deposit.record` | Record a deposit | ● | ● | ● | ● | ○ | cash |
| `cash.deposit.verify` | Verify/reject deposits | ● | ● | ● | ○ | ○ | cash |
| `cash.deposit.delete` | Delete a pending or verified deposit (reason required; the row is kept as deleted) | ● | ● | ● | ○ | ○ | cash |
| `cash.limit.manage` | Set cash-on-hand limits per user/branch | ● | ○ | ○ | ○ | ○ | cash |
| `assignment.view` | View assignments and areas | ● | ● | ● | ● | ● | assignments |
| `assignment.manage` | Assign customers/areas, edit areas | ● | ● | ● | ○ | ○ | assignments |
| `handover.create` | Create a handover between staff | ● | ● | ● | ○ | ○ | handovers |
| `handover.request` **[ADDED]** | Staff requests handover of own customers (needs manager approval) | ● | ● | ● | ○ | ○ | handovers |
| `visit.record` | Check in / out at a customer | ● | ● | ● | ● | ○ | visits |
| `visit.view` | View visits in scope | ● | ● | ● | ● | ● | visits |
| `note.create` | Add notes | ● | ● | ● | ● | ○ | notes |
| `note.view` | View notes in scope | ● | ● | ● | ● | ● | notes |
| `promise.create` | Record/update promise-to-pay | ● | ● | ● | ● | ○ | promises |
| `promise.view` | View promises in scope | ● | ● | ● | ● | ● | promises |
| `attendance.record` | Own work-in/out and breaks | ○ | ○ | ○ | ● | ○ | attendance |
| `attendance.view` | View attendance of others in scope | ● | ● | ● | ○ | ● | attendance |
| `attendance.manage` | Corrections, leave approval, shift assignment | ● | ● | ● | ○ | ○ | attendance |
| `attendance.exempt` | Does not do attendance: hidden in the staff app (`attendanceRequired: false`), never counted present, late or absent (1.45.0, FR-ATT-014) | ● | ● | ○ | ○ | ○ | attendance |
| `attendance.override` | Override a staff member's day status (absent, present, half day, leave, holiday, weekly off) with a reason, today or past (1.60.0, FR-ATT-017) | ● | ○ | ○ | ○ | ○ | attendance |
| `location.view` | Latest location map | ● | ● | ● | ○ | ○ | location |
| `location.history.view` | Route history and stops | ● | ● | ● | ○ | ○ | location |
| `report.view` | Reports and dashboards in scope | ● | ● | ● | ○ | ● | reports |
| `payroll.view` **[ADDED 1.59.0]** | View staff payslips and salary advances from the ERP (in scope; own payslip is self-service; owner 2026-11-30: may also be granted to area managers) | ● | ○ | ○ | ○ | ○ | hr |
| `report.export` | Export reports (CSV/XLSX/PDF) | ● | ● | ● | ○ | ○ | reports |
| `prospect.create` | Record a possible customer (app offline or admin) and see the ones you recorded (1.45.0, FR-PRO-001) | ● | ● | ● | ● | ○ | prospects |
| `prospect.view` | List and view possible customers in scope (1.45.0) | ● | ● | ● | ○ | ● | prospects |
| `prospect.manage` | Edit, change status, mark converted, re-open possible customers (1.45.0) | ● | ● | ● | ○ | ○ | prospects |
| `notification.broadcast` **[ADDED]** | Send announcements to staff in scope | ● | ● | ● | ○ | ○ | notifications |
| `audit.view` | View audit log in scope | ● | ● | ○ | ○ | ● | audit |
| `media.delete` **[ADDED 2026-11-22]** | Delete photos: all photos of previous months (typed confirmation), or one staff member's attendance photos of a day (1.37.0; the media row stays as a log) | ● | ○ | ○ | ○ | ○ | media |
| `cowork.use` **[ADDED]** | Ask colleagues to work together, accept, leave | ○ | ○ | ○ | ● | ○ | cowork |
| `cowork.view` **[ADDED]** | See co-work sessions in scope | ● | ● | ● | ○ | ● | cowork |
| `cowork.manage` **[ADDED]** | End a co-work session with a reason (1.34.0; the row is kept as ended) | ● | ● | ● | ○ | ○ | cowork |
| `target.view` **[ADDED]** | See daily targets in scope | ● | ● | ● | ○ | ● | targets |
| `target.manage` **[ADDED]** | Set daily targets for staff and branch defaults | ● | ● | ● | ○ | ○ | targets |
| `task.view` **[ADDED]** | See staff tasks in scope | ● | ● | ● | ○ | ● | tasks |
| `task.manage` **[ADDED]** | Give tasks to staff with a note; edit, cancel, verify or reject a resolve request | ● | ● | ● | ○ | ○ | tasks |
| `task.work` **[ADDED]** | See own tasks and ask for them to be resolved | ○ | ○ | ○ | ● | ○ | tasks |
| `inbox.view` **[ADDED]** | "Needs attention" exceptions inbox | ● | ● | ● | ○ | ○ | inbox |
| `activity.view` **[ADDED 2026-11-21]** | See the staff activity feed in scope (collections, visits, promises, pins as they happen) | ● | ● | ● | ○ | ● | activity |
| `place.view` **[ADDED 2026-11-22]** | See map places (text markers) of all branches (1.38.0; all branches since 1.42.0, ADR-054) | ● | ● | ● | ● | ● | places |
| `place.create` **[ADDED 2026-11-22]** | Put a place on the map, change the name, icon and note of own places, ask for a place to be moved (1.38.0) | ● | ● | ● | ● | ○ | places |
| `place.manage` **[ADDED 2026-11-22]** | Change, move or delete any place in scope; approve or reject move requests (1.38.0) | ● | ● | ● | ○ | ○ | places |
| `leave.request` **[ADDED]** | Request leave | ○ | ○ | ○ | ● | ○ | attendance |
| `request.create` **[ADDED 2026-11-24]** | Send a request / report / inform / complaint (app offline or admin); see the ones you sent and the ones assigned to you; comment on them (1.48.0, FR-REQ-001) | ● | ● | ● | ● | ○ | requests |
| `request.view` **[ADDED 2026-11-24]** | List and view requests in scope and comment on them (1.48.0) | ● | ● | ● | ○ | ● | requests |
| `request.manage` **[ADDED 2026-11-24]** | Work the area manager queue: forward, assign, resolve, close, reopen requests (1.48.0) | ● | ● | ○ | ○ | ○ | requests |
| `request.important.manage` **[ADDED 2026-11-24]** | Work the super admin queue: receive important requests, move, resolve or close requests at super admin level (1.48.0, ADR-066) | ● | ○ | ○ | ○ | ○ | requests |
| `microfinance.view` | **RESERVED** — not grantable until MF-001 unblocked | — | — | — | — | — | microfinance |
| `microfinance.manage` | **RESERVED** | — | — | — | — | — | microfinance |

Rules:
- Every key is declared in exactly one module manifest (`permissions[]`). CI fails if a key is declared twice or used (`requirePermission('x')`) but not declared.
- Self-service actions need no key: own profile, own password change, own notifications, own sessions.
- Scope is separate from permission: holding `customer.view` lets a field staff see **only** customers in their assignment scope; a manager only in their branches.

### 3.2 Overrides
- **Branch override:** `{ branchId, key, effect: allow|deny }` applies to all users of a role in that branch (`role` field required).
- **User override:** `{ userId, key, effect: allow|deny }`.
- Overrides cannot grant `microfinance.*` (reserved) nor allow a BM to manage SA accounts.
- Overrides cannot grant a key to a role in its `neverFor` (1.48.0, ADR-065): an `allow` is 422 `BUSINESS_RULE` `PERMISSION_NOT_GRANTABLE`, and evaluation ignores any stored one.

### 3.3 Evaluation order
`effective(user, key)` = first match of: user override → branch override (for the user's role, any of the user's branches; **deny wins** if branches disagree) → role default. `super_admin` short-circuits to allow (except reserved). A key whose `neverFor` lists the user's role is denied before any override (1.48.0). Result is cached per user for 60 s and invalidated by `rbac.changed` event.

## 4. Functional requirements

### 4.1 Authentication & sessions (module `auth`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-AUTH-001 | Login with phone number (BD format `01XXXXXXXXX`, normalized to `+8801XXXXXXXXX`) or username, and password. Returns access token (JWT, 15 min) and refresh token (opaque, 30 days, rotating). | active | P0 | A W M | U I E |
| FR-AUTH-002 | Token refresh with rotation; reuse of an old refresh token revokes the whole session family and is audited. | active | P0 | A W M | U I |
| FR-AUTH-003 | Password change (current + new); policy: ≥ 8 chars, not in top-10k list, not equal to phone. All other sessions revoked except current. | active | P0 | A W M | U I E |
| FR-AUTH-004 | Admin-initiated password reset produces a one-time temporary password; user must change it at next login (`mustChangePassword`). | active | P0 | A W | I E |
| FR-AUTH-005 | Login throttling: 5 failures / 15 min per account → 15 min lock; per IP after `auth.ipLockFailures` (default 50) failures / 15 min → 15 min lock that a device or browser with an earlier session of the user passes (1.47.0, ADR-064); 423 gives `until`, `retryAfterSec`, `scope` and `Retry-After`; audited. | active | P0 | A | I |
| FR-AUTH-006 **[ADDED]** | App quick unlock: after first online login, 4–6 digit PIN or device biometric unlocks the app locally (offline OK). 5 wrong PINs → full re-login. | proposed | P1 | M | U D |
| FR-AUTH-007 **[ADDED]** | Device binding: in the staff app every account is bound to max 1 active device (configurable) **except the roles in `devices.multiDeviceRoles` (default super admin only; roles added later are bound; web logins never bound; 1.51.0, ADR-069)**; logout ends only that phone's session and tracking token; login from a new device requires manager approval or unbinding. 403 `DEVICE_NOT_APPROVED` gives `details.pendingDeviceId`; one approval request per pending device; approving is idempotent and unbinds the least recently seen active device; `likelyReinstall` hint on the list (setting, default off), never auto-approved (1.47.0, ADR-064). | proposed | P1 | A W M | I E |
| FR-AUTH-008 **[ADDED]** | Session list and remote logout (own and, with `device.manage`, others). | proposed | P1 | A W M | I E |
| FR-AUTH-009 **[ADDED]** | App version gate: API returns `426 UPGRADE_REQUIRED` below `settings.app.minVersion`; app shows update screen. | proposed | P0 | A M | I D |
| FR-AUTH-010 | Offline grace: if the access token expires while offline, the app keeps working locally; queued data syncs after successful refresh. If the refresh token has expired, user logs in again and the **local queue is preserved** and uploaded under that user only. | active | P1 | M A | U D |

### 4.2 RBAC (module `rbac`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-RBAC-001 | Roles `super_admin`, `branch_manager`, `field_staff` (+ `viewer` [ADDED]) with defaults per §3.1. | active | P0 | A W | U I |
| FR-RBAC-002 | Permission catalog endpoint lists every key with description, module and defaults, generated from manifests. | active | P0 | A W | I C |
| FR-RBAC-003 | Super admin toggles any key per branch (per role) and per user (allow/deny/inherit). | active | P0 | A W | I E |
| FR-RBAC-004 | Effective-permission view per user, showing the source of each decision (role/branch/user). | active | P0 | A W | I E |
| FR-RBAC-005 | Every permission change is audited with before/after and a required reason. | active | P0 | A W | I |
| FR-RBAC-006 | Mobile app receives effective permissions at login and in every sync pull, and hides/disables actions accordingly; server always re-checks. | active | P1 | A M | I D |
| FR-RBAC-007 | Guard: the last active super admin cannot be demoted or deactivated. | active | P0 | A | U I |

### 4.3 Users, branches, settings, flags

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-USER-001 | CRUD users: name (Bangla + English), phone, role, branchIds, employeeCode, `erpEmployeeId` (optional), photo, active flag. | active | P0 | A W | I E |
| FR-USER-003 **[ADDED 2026-11-24]** | Role `area_manager` (1.48.0, ADR-065): only a super admin creates one or changes a user to or from it (`POST /users`, `PATCH /users/{id}` role); an area manager gets 403 on user create, edit, role change, password reset and deactivate, and on feature flags, settings and permission overrides; scope is every branch. | active | P1 | A W | U I |
| FR-USER-002 | Deactivation revokes sessions, blocks login, and triggers a handover reminder if the user still holds assignments. | active | P0 | A W | I |
| FR-BR-001 | Branches mirrored from Laravel (`erpBranchId`, code, name bn/en, district, address, lat/lng). Read-only in FOS except local extras (duty hours override, cash limit default). The ERP has no Bangla name, district or coordinates; warehouses are mirrored too (ADR-033). | active | P0 | A W | C I |
| FR-BR-002 | Branch map point set in FOS (`PUT /branches/{id}/location`, `settings.manage`, inside Bangladesh, audited); ERP sync never clears it. Used for map centring and the "far from branch" data-quality check. | active | P1 | A W | I |
| FR-SET-001 | Org settings (key/value, typed, audited): duty hours, late threshold, break max, cash limits, geofence radius, stop dwell, retention days, min app version, receipt prefix, SMS on/off. | active | P0 | A W | U I |
| FR-FLAG-001 | Feature flags per module: global default OFF, per-branch override; registry lists owner, description, created, review-by date. | active | P0 | A W | U I |
| FR-FLAG-002 | Disabled module: routes return `403 FEATURE_DISABLED`, mobile hides entry points, admin hides menu. | active | P0 | A W M | I E |
| FR-SET-002 **[ADDED]** | Holiday calendar (national + branch-specific) and weekly off days per branch; used by attendance and due-date logic display. 1.12.0: holidays carry an `id`, can be deleted (audited), a duplicate day for overlapping branches is refused, and the list filters by branch. | active | P1 | A W | I |
| FR-SET-003 **[ADDED]** | Shifts: named duty windows (e.g. 09:00–18:00) assignable per branch/user. 1.12.0: `GET /attendance/me/shift` gives the staff member their own shift or the branch default. | active | P1 | A W | I |

### 4.4 ERP gateway & customer read model (modules `erp-gateway`, `customers`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-ERP-001 | ERP client with a bearer token of an integration user (ERP field API v1, erp-integration-spec v2; the ERP has no Sanctum, the API checks a hashed token); timeouts 10 s; retries with jitter for 5xx/429 only; circuit breaker (open after 5 consecutive failures, half-open after 60 s). | active | P0 | A | U C |
| FR-ERP-002 | Delta sync job pulls customers/plans/schedules/payments changed since last cursor every 5 min (configurable) and nightly full reconcile per branch. Progress is saved after every page, so a run that is stopped continues where it was; a row that cannot be read is skipped and reported, never blocking its branch (1.44.0, ADR-056). | active | P1 | A | C I |
| FR-ERP-003 | On-demand refresh of one customer (`POST /customers/{id}/refresh`) with 30 s rate limit per customer. | active | P1 | A W M | C I |
| FR-ERP-004 | ERP status indicator: last successful sync time, lag, failure count; exposed at `/system/erp-status` and shown in admin header when lag > 15 min. | active | P1 | A W | I E |
| FR-ERP-005 | "Record-only mode" fallback (setting): if Laravel write endpoint is unavailable, collections remain `received` and an export for manual office entry is available. | active | P1 | A W | I E |
| FR-ERP-006 | Real ERP shape (contract 1.13.0, ADR-033): plan = ERP invoice (installment or credit) with invoice number, items, guarantor, frequency, late fee and rolled lines; reversed payments from ERP removals; ERP directions and risk on the customer; ERP employees list to link staff (`GET /system/erp-employees`); conflicts `PLAN_CLOSED`, `DUPLICATE_SAME_DAY`, `METHOD_NOT_AVAILABLE`, `COLLECTOR_NOT_LINKED`. | active | P0 | A W M | U C I |
| FR-ERP-007 **[ADDED 2026-11-18, owner request]** | "Sync from ERP" button: `POST /system/erp-sync` (permission `erp.sync`) pulls the customers changed in the ERP since the last sync now (everything on the first run), one run at a time (Mongo lock), at most ~40 s per call; `partial: true` means call again (the next call continues where the last stopped). Never changes money; ERP down → `503 ERP_UNAVAILABLE`. | active | P1 | A W | I |
| FR-ERP-008 **[ADDED 2026-11-23, owner decision]** | All ERP customers and all invoices reach FOS, cash sales included: setting `erp.customerScope` = `all` (default: `scope=all&invoices=all`, falling back on an older ERP) \| `receivables` (customers with an installment or credit invoice, the pull before 1.44.0). Cash invoices (`Plan.kind = cash`) are shown and never due, overdue, open or collectable. A change of the setting makes the next pull start over for every branch (ADR-057). | active | P2 | A | I |
| FR-ERP-009 **[ADDED 2026-11-23, owner request]** | ERP sync without anyone logged in: the delta sync runs every 2 minutes; on the Vercel deployment a GitHub schedule (every 5 min) and optionally an external pinger call `/api/cron`; a job slot missed between calls still runs once within its catch-up window, every call stays under 60 s (jobs get the time left minus 8 s kept for the outbox; the delta sync resumes on the next call), heavy jobs run last (ADR-058). | active | P1 | A | U I |
| FR-ERP-010 **[ADDED 2026-11-30, owner request]** | ERP changes reach FOS at once (ADR-074): `POST /erp/webhook` (public, HMAC-SHA256 over `timestamp.rawBody` with `ERP_WEBHOOK_SECRET`, constant-time, ±300 s, idempotent by event id for 7 days, 600/min) fetches the named customer from the ERP within `erp.freshFetchTimeoutSec`, updates the cache, feeds `/sync/pull` and sends a data-only `sync` push to the phones holding the customer; a slow ERP queues the refresh (outbox) and still answers 200; unknown/irrelevant types are a 200 no-op; 404 while the secret is unset. Every full delta sync first reads the ERP change list `GET /changes?since=` and falls back to the delta sync alone when it is 404. | active | P1 | A M | U I |
| FR-ERP-011 **[ADDED 2026-11-30, owner request]** | Force sync for admins with a scope (all \| `branchId` \| `customerId`, scope-checked, 404 out of scope) and `wait` (inline up to the ~40 s budget, else 202 queued); `GET /system/erp-sync/status` with `lastSyncAt`, `lastWebhookAt`, webhook on/off, change list availability, pending work and recent errors; `/system/health` shows the webhook. | active | P1 | A W | I |
| FR-ERP-012 **[ADDED 2026-11-30, owner request]** | Fresh reload: `GET /customers/{id}?fresh=true` fetches the customer live (8 s, else the cache with `erpFetchedAt` and `freshness`); `GET /sync/pull?fresh=true` (pull-to-refresh) runs a ≤ 8 s delta sync first when the last full run is older than `erp.freshPullMaxAgeSec` (60), coalescing concurrent requests, never failing the pull on the ERP. | active | P1 | A M W | I |
| FR-CUS-001 | Customer list scoped by role: FS = their branches since 1.19.0, or assigned (direct + area) under `customers.staffVisibility = assigned` (FR-CUS-015); BM = their branches; SA = all. Cursor-paginated (default 50, max 1000 since 1.46.0); `offset` for page jumps (FR-CUS-022). | active | P1 | A W M | I E |
| FR-CUS-002 | Filters: `overdue`, `due_today`, `promised_today`, `assigned_to_me`, `branchId`, `areaId`, `assigneeId`, `bad_suggested`, `tagged_bad`, `no_location`, `q` (name/phone/ERP code), `near` (lat,lng,radius) with sort by distance. | active | P1 | A W M | I E |
| FR-CUS-003 | Customer detail: profile, all plans with schedule, payment history (ERP + pending field collections, visually distinct), outstanding balance per plan and total, next due, days overdue, assignment, tag + suggestion, last visit, open promise, notes. | active | P1 | A W M | I E |
| FR-CUS-004 | Coordinates from Laravel validated: null, 0/0, outside Bangladesh bounds, or swapped lat/lng → `location.status = missing|invalid|suspect_swapped`; never shown as a wrong pin. | active | P1 | A W M | U C |
| FR-CUS-005 | Map endpoint returns pins for a bounding box with status colour key (overdue, due today, promised today, paid-up, bad suggested, tagged bad) and clustering hints. | active | P1 | A W M | I E |
| FR-CUS-006 | Pin popup/sheet shows name, status, outstanding, last 3 notes, last visit, open promise, and links to full timeline. | active | P1 | W M | E D |
| FR-CUS-007 | Customer timeline: merged chronological feed of payments (ERP), collections (field), visits, notes, promises, tags, handovers, location corrections. | active | P1 | A W M | I E |
| FR-CUS-008 **[ADDED]** | Pin correction: staff proposes a new pin captured from current GPS (accuracy ≤ 30 m required) with photo; manager approves/rejects; approved overlay overrides ERP coords in FOS; full history. | proposed | P1 | A W M | I E D |
| FR-CUS-009 **[ADDED]** | Data-quality report: customers with missing/invalid coords, missing phone, plan with no schedule, per branch. Approved by the owner 2026-11-17; issues also cover swapped coords, pin far from the branch, invalid and shared phones, unassigned. | active | P3 | A W | I |
| FR-CUS-010 **[ADDED]** | "As of" freshness: every balance shown with `erpFetchedAt`; app warns when > 24 h old. | proposed | P1 | A W M | U D |
| FR-CUS-012 **[ADDED 2026-11-18, owner request]** | Map pin colour by payment state (ADR-035): red = tagged bad/legal or a plan's full term over with money left; orange = two or more missed installments; yellow = one missed installment; blue = due today; green = everything due so far paid; grey = nothing left to pay. Pins, clusters (worst colour + count per colour), list items and filters (`payState`). | active | P1 | A W | I E |
| FR-CUS-013 **[ADDED 2026-11-18, owner request]** | Invoice viewer data: each installment and credit invoice with header money (subtotal, discounts, tax, total, down payment, financed, paid, settlement discount, written off, refunded, due), items with unit price and line total, credit due date, and for installments every line with due date, amount, late fee, paid, left, status, the ERP payments that paid it (date, receipt, amount), paid-on date and days late. Customer list filter `invoiceKind` (open installment / credit invoice). | active | P1 | A W | I E |
| FR-CUS-014 **[ADDED 2026-11-18, owner request]** | Delete a map pin: a manager or super admin deletes any in-scope customer's pin, whatever its source (`DELETE /customers/{id}/location`, permission `customer.location.approve`, audited `customer.location.cleared`). The customer then has no pin (`missing`), is in the "no location" list, the assignee's phone and polygon areas are updated, and the ERP sync keeps it deleted until a new pin is set (ADR-036). Idempotent. The admin panel asks the user to type a confirm word first. | active | P1 | A W M | I E |
| FR-CUS-011 **[ADDED 2026-11-17, owner request]** | Map pin (Uber style): admin/manager drops or drags a pin on a map to set any in-scope customer's coordinates directly (`POST /customers/{id}/location`, permission `customer.location.approve`, audited `customer.location.set`, kept in pin history as `direct`). Field staff pick a pin on the map too (`method: map`, with the phone position for the reviewer). A staff pin for a customer **without** a usable pin is applied at once (owner decision 2026-11-17; setting `customers.staffPinApproval` = `when_missing` default \| `always`, per branch); moving an existing pin still needs a manager. Every applied pin recomputes polygon areas and the assignee. Since 1.39.0 an approver's pin from the app applies at once (FR-CUS-020). | active | P1 | A W M | I E |
| FR-CUS-015 **[ADDED 2026-11-18, owner request]** | Field staff see every customer of their branches, assigned or not (setting `customers.staffVisibility` = `branch` default \| `assigned`, per branch); a staff member can belong to several branches (set at user creation or edit; the first is the home branch); lists show each customer's branch. Assignment still marks the staff member's own work. ADR-038. | active | P1 | A W M | I E |
| FR-CUS-016 **[ADDED 2026-11-21, owner request]** | Extra phone numbers: field staff, managers and admins add one to five mobile numbers to an in-scope customer in one step (`POST /customers/{id}/phones`, permission `customer.phone.manage`, sync mutation `customer_phone` for offline phones) and remove an added one (`DELETE /customers/{id}/phones/{number}`). Added numbers are kept in FOS only: never written to the ERP, never removed by the ERP sync. Every list shows the ERP numbers first (the first is the office's main number) and marks each number `erp` or `field` with who added it and when (`phoneDetails`). Numbers are normalized to `01XXXXXXXXX`; duplicates are skipped; at most five added numbers per customer; an ERP number cannot be removed. Audited (`customer.phone.added` / `customer.phone.removed`, last four digits only). Customer search finds added numbers. ADR-042. | active | P1 | A W M | U I |
| FR-CUS-017 **[ADDED 2026-11-21, owner request]** | This month on a customer: every customer row and detail carries `activity` for the current Dhaka month: visits (count, last, today), ERP payments dated this month (`paidPoisha`, last date), field money not in the ERP yet (`pendingPoisha`, a separate number, never added to ERP money), promises made, kept and broken. Clients use it for the row markers (visited, paid, promised) in every filter and for the customer header. Each part is supplied by its own module through the list enricher extension point. | active | P1 | A W M | U I |
| FR-CUS-018 **[ADDED 2026-11-21, owner request]** | Invoice counts: every customer row has `invoiceCount` (all invoices, cancelled ones left out, and those with a balance); `GET /customers?includeTotal=true` adds `invoiceTotals` for every customer the query matches (all, open, open installment, open credit), so the admin panel shows the invoices of all branches or one branch and the app those of the staff member's branches. | active | P1 | A W M | I |
| FR-CUS-019 **[ADDED 2026-11-21, owner request]** | Paid this month filter: `GET /customers` and `GET /customers/map` take `paidThisMonth=yes|no`. `yes` = the customer paid something in the current Dhaka month: an ERP payment dated this month (removed ones left out) or a field collection of this month still waiting for the ERP; `no` = neither. The same two sources as `activity.paidPoisha` / `activity.pendingPoisha`, so the filter and the row's money mark always agree; `includeTotal` counts and `invoiceTotals` follow the filter. The pending ids come from the collections module through a registered source. For the owner's question "who paid this month, who did not" in the admin panel; the app already has the chips (FR-M-046). | active | P2 | A W | U I |
| FR-CUS-020 **[ADDED 2026-11-22, owner request]** | Office pin from the app applies at once: when a user who holds `customer.location.approve` for the customer's branch (super admin; branch manager by default; anyone granted the key — the key is checked, never the role) sends a pin from the staff app (`POST /customers/{id}/location-proposals` or sync mutation `location_proposal`), it becomes the customer's pin in the same request, also when moving an existing pin and whatever `customers.staffPinApproval` says. Stored like the web's direct set (`direct: true`, approved, `decidedBy` = caller), audited `customer.location.set`, event `customer.location.approved` (`fromApp`), shown in the activity feed as an applied pin, reaches the branch on `/sync/pull`; no `location.proposal` inbox item. The answer says `direct: true`. A mock `gps` fix stays refused; a map pin with a mock phone position stays a pending flagged proposal (ADR-052). Field staff unchanged. | active | P1 | A M | I |
| FR-CUS-022 **[ADDED 2026-11-23, owner request]** | Admin customer pages of 100, 500 and 1000 with a numbered pager: `GET /customers` takes `limit` up to 1000 and an optional 0-based `offset` (wins over `cursor`) with every filter and sort; the response keeps its shape and `nextCursor`; `includeTotal=true` gives the exact total (no 10,000 cap) so the last page can be reached. A 1000-row page reads only the list fields and every sort is served by an index (ADR-062). | active | P1 | A W | I |
| FR-CUS-021 **[ADDED 2026-11-23, owner request]** | Who did this month's work on a customer: `activity.visitedBy` (staff who visited, count, last), `activity.promisedBy` (staff who made promises), `activity.paidBy` (who took the money: the FOS collector of a field collection, else the ERP referrer of an office/ERP payment, else the collector name it was posted with; ERP money and field money not in the ERP yet kept apart). The home list row's `openPromise.createdByName` says who promised; one-line labels `activity.lastVisitByName`, `activity.lastPaidByName`, row `lastVisitByName`, and `Payment.referrerName`. Names, not only ids. | active | P1 | A W M | U I |
| FR-CUS-023 **[ADDED 2026-11-26, owner request]** | Returned invoices are not shown: an invoice the ERP marks `returned` is left out of everything the admin panel and the staff app read: customer list (`invoiceCount`, `openInvoices`, `invoiceTotals`, badges), customer detail `plans`, invoice-number search (`q`), KPIs/counts built on plans, global search and the sync `customer` item (bootstrap and pull). The customer stays visible, also when every invoice was returned. FOS keeps the distinction (mapper flag `returned: true`; plan `status` stays `closed`, /api/v1 enum meanings unchanged) and stores the plan apart (`erp_customers.returnedPlans`). `CustomerDetail.returnedPlanIds` lists the returned erpPlanIds so a phone that stored one before 1.50.0 deletes it; a migration sets aside returned plans cached before 1.50.0 and re-sends those customers on `/sync/pull`. The ERP is only read (ADR-068). **Amended 2026-11-26 by FR-CUS-024 (1.53.0):** returned invoices are shown again (marked) but still never counted. | active (amended by FR-CUS-024) | P1 | A W M | U I |
| FR-CUS-024 **[ADDED 2026-11-26, owner request; amends FR-CUS-023]** | Returned invoices are shown, never counted: (1) `CustomerDetail.returnedPlans` (also on the sync `customer` item) lists the customer's invoices returned in the ERP in the `Plan` shape with `returned: true`, `collectable: false`, status `closed`, empty `schedule` and their ERP `payments`; `plans` still never holds one and `returnedPlanIds` stays. (2) Every customer-level number leaves them out: outstanding / due / overdue totals, invoice totals and counts (KPIs, dashboards), pay state, collectable plans. (3) ERP payments posted against a returned invoice (`erpPlanId` = ERP `sales_invoice_id`) are shown (customer `payments` with `returned: true`, on the returned invoice, in the timeline marked "returned invoice") and excluded from `activity.paidPoisha` / `lastPaidDate` / `paidBy`, the `paidThisMonth` filter and promise evaluation; a payment without an invoice cannot be tied to one and counts as before. (4) Customer list items, map pins, customer hits of GET /search and the sync `customer` item carry `returnedInvoiceCount` and `onlyReturned` (has invoices, all returned); `onlyReturned` customers stay listed, clients show a "returned product customer" marker and do not open the row; GET /customers/{id} keeps working. (5) Invoice-number search (`q`) also matches returned invoice numbers. (6) Migration flags cached payments and re-sends customers with a returned invoice through the change feed once. ERP read only (ADR-071). | active | P1 | A W M | U I |

**Overdue definitions** (rule module `customers/domain/status.ts`, plan length never hardcoded):
- `due_today`: any schedule line with `dueDate == today` and `lineOutstanding > 0`.
- `overdue`: any schedule line with `dueDate < today` and `lineOutstanding > 0`. `daysOverdue` = today − oldest unpaid line's dueDate.
- `promised_today`: an open promise with `promisedDate == today`.
- If Laravel provides only plan-level outstanding and no per-line paid amounts, lines are allocated oldest-first by FOS for display only (ASSUMPTION E-07), labelled "estimated".

### 4.5 Bad-customer suggestion and tag (module `tags`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-TAG-001 | **Suggestion rule:** a customer is suggested as bad when **any** plan has `finalDueDate < today (Asia/Dhaka)` **and** that plan's `outstanding > 0`. `finalDueDate` = the plan's end date from Laravel, or the max schedule `dueDate` if no end date exists (ASSUMPTION E-05). Never derived from a month count. | active | P1 | A | U C |
| FR-TAG-002 | The suggestion is display-only (badge + reason text, e.g. "Plan ended 12 Oct 2026, ৳8,500 outstanding"). Never auto-tags. | active | P1 | A W M | U E |
| FR-TAG-003 | Tag/untag requires `tag.set` and a reason (min 10 chars) chosen from reason codes + free text. Stored: who, when, reason, previous value, source (`web`/`app`), device location (app). | active | P1 | A W M | I E |
| FR-TAG-004 | `tag.set` default ON for field staff; super admin can toggle per branch/user (standard RBAC). | active | P1 | A | I |
| FR-TAG-005 | When a tagged customer's total outstanding becomes 0 (detected in ERP sync), the suggestion disappears, the tag remains, and users with `tag.approve` in that branch get a notification + inbox item "Balance cleared — review tag". | active | P1 | A W | I |
| FR-TAG-006 | Tag history view (immutable events). | active | P1 | A W M | I E |
| FR-TAG-007 | Optional approval mode (`tags.requireApproval`, default OFF): staff-set tag becomes `pending` until approved by `tag.approve`. | active | P1 | A W M | I E |
| FR-TAG-008 **[ADDED]** | Severity level on tag: `watch` / `bad` / `legal` (legal = handed to recovery/legal team). | proposed | P1 | A W M | U I |
| FR-TAG-010 **[ADDED 2026-11-26]** | Phones that stored customers before staff-app schema 20 (`tag_reason_code`) receive `tag.reasonCode` for every tagged customer once after deploy, without a reset: migration `customers/20261126-0002-refeed-tagged-customers` sends each tagged customer through the change feed as an ordinary delta (ADR-070). | active | P1 | M | I |
| FR-TAG-009 **[ADDED 2026-11-26]** | Every customer list in admin-web and the staff app shows a bad-tagged customer (tagged, severity `bad`/`legal`) with a red border, a distinct colour per reason code. The API gives the tag summary (`state`, `severity`, `reasonCode`) on list rows, map pins (`MapPin.tag`) and customer hits of global search (1.52.0), scope applied as for the rows themselves. | active | P1 | A W M | I |

### 4.6 Collections (module `collections`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-COL-001 | Record a collection: customerId, planId (required if customer has > 1 active plan; else auto), amountPoisha (> 0), method `cash`/`bkash`/`nagad`/`rocket`/`bank_transfer`/`other_mobile`, transactionRef (required for non-cash, regex per method), payerName (if not customer), note, GPS fix, photo (optional; setting can require for amounts > X). | active | P1 | A M | U I E D |
| FR-COL-002 | Receipt number: provisional, offline-safe, unique: `{BRANCHCODE}-{STAFFCODE}-{YYMMDD}-{SEQ4}` from a per-device sequence; plus optional physical receipt book number. Laravel's official receipt/voucher no. stored as `erpReceiptNo` after posting. | active | P1 | A M | U I |
| FR-COL-003 | Offline-first: saved to local DB first, shown as `queued`; syncs automatically when online; manual "Sync now". | active | P1 | M | U D |
| FR-COL-004 | Every collection carries a client-generated UUIDv7 `idempotencyKey`. field-api stores it with a unique index; a retry with the same key and same payload hash returns the original result (`200`, `replayed: true`); same key with different payload → `409 IDEMPOTENCY_MISMATCH`. The same key is forwarded to Laravel. | active | P1 | A M | U I C |
| FR-COL-005 | Lifecycle: `received → posting → posted` or `→ conflict → resolved_posted | resolved_refund | resolved_voided`; also `voided` (before posting). Every transition is an event + audit entry. | active | P1 | A W M | U I |
| FR-COL-006 | Field-api **never drops** a well-formed collection: business problems (plan settled, amount > outstanding, customer reassigned, ERP rejection) create a **conflict** with a code, visible to the staff (app "Problems" tab + push) and to managers (inbox). | active | P1 | A W M | I E |
| FR-COL-007 | Conflict resolution by `collection.resolve`: post as advance/other plan, post anyway (if ERP allows), refund to customer (records refund proof), void with reason. Staff sees outcome. | active | P1 | A W M | I E |
| FR-COL-008 | Posting to Laravel via outbox with retry (exponential, max 24 h), then `posting_failed` alert. | active | P1 | A | I C |
| FR-COL-009 | Void before posting (`collection.void`) with reason; posted collections can only be reversed in Laravel (FOS never reverses money). FOS reflects reversals reported by ERP sync (`erpStatus = reversed`). | active | P1 | A W | I C |
| FR-COL-010 | Collection list/filter for managers: date range, staff, branch, method, status; totals by method. | active | P1 | A W | I E |
| FR-COL-011 **[ADDED]** | Digital receipt: app renders a receipt image (Bangla) to share via WhatsApp/SMS intent; server version reachable by short signed link (proposed SMS). | proposed | P1 | A M | U D |
| FR-COL-012 **[ADDED]** | SMS receipt to customer's registered phone on `received` (and on `posted` if different amount): "৳X received by {staff}, receipt {no}. Hotline …". Behind flag `module.sms`. | proposed | P4 | A | I |
| FR-COL-013 **[ADDED]** | Anomaly flags on each collection: `far_from_pin` (> geofence radius, default 300 m), `mock_location`, `clock_skew` (> 5 min), `late_sync` (> 12 h after recording), `duplicate_txn_ref` (same mobile txn ID seen before). Flags never block, they feed the inbox. | proposed | P1 | A W | U I |
| FR-COL-014 **[ADDED]** | Daily reconciliation report: FOS posted totals vs. Laravel payments with source=field per branch/day; mismatches listed. | proposed | P3 | A W | I C |
| FR-COL-015 **[ADDED]** | Daily target per staff (amount and visits), shown as progress on app home and manager dashboard. Approved by the owner 2026-11-17: dated personal targets and branch defaults (module `targets`); visits are measured as visit credit; no target on weekly off, holiday or approved leave. | active | P3 | A W M | I |

### 4.7 Cash on hand and deposits (module `cash`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-CASH-001 | Cash on hand per staff = Σ cash collections (not voided, not refunded) − Σ verified + pending deposits. Mobile-payment collections excluded. | active | P1 | A M W | U I |
| FR-CASH-002 | Limit per staff (default from branch, default 50,000 BDT, setting). Warning at 80 % (app banner + manager notification), at 100 % app shows a blocking dialog requiring "deposit first" — configurable `cash.limitMode = warn|block` (default `warn`). Enforced offline with local data. | active | P1 | A M W | U I D |
| FR-CASH-003 | Deposit record: amount, destination `branch_cashier`/`bank`/`manager`, reference, slip photo (required for bank), time, GPS. Status `pending → verified | rejected`. | active | P1 | A M W | I E |
| FR-CASH-004 | Verification by `cash.deposit.verify`; rejection requires reason; staff notified. **Retired 2026-11-22 (1.35.0, ADR-049): a deposit is final; the routes answer 409 `DEPOSIT_FINAL`.** | retired | P1 | A W | I E |
| FR-CASH-010 **[ADDED 2026-11-22]** | A collection goes to the ERP when it is deposited. Recording queues nothing; until the deposit the collector may edit or withdraw it (any method). `POST /cash/deposits` hands in everything at once: the amount must equal all the cash in hand (`DEPOSIT_MUST_BE_ALL`), and every mobile banking, bank or card collection not handed in goes with it; status `submitted`, final, no office step. Each collection gets `depositId`/`depositedAt` and is posted to the ERP under its own key (or waits while ERP posting is off and goes once it is on). After the deposit nothing can be edited, withdrawn, verified, rejected or deleted. A collector with no ERP employee is posted by name (empty ERP referrer). Contract 1.35.0, ADR-049. | active | P0 | A M W E | U I E |
| FR-CASH-005 | Cash positions dashboard: per staff on-hand, oldest undeposited cash age, over-limit list. | active | P1 | A W | I E |
| FR-CASH-006 **[ADDED]** | End-of-day closing in app: summary of cash and mobile collections, deposits, remaining on hand; staff confirms; mismatch note optional. | proposed | P1 | A M | U D |
| FR-CASH-007 **[ADDED 2026-11-21]** | Cash in hand, collection by collection: for a staff member, the cash collections that deposits (pending and verified) have not covered, oldest paid off first, each with receipt, customer, invoice, amount and the part still in hand; newest first, at most 200 with the full total. Staff read their own (`GET /cash/me/collections`), managers staff in scope (`GET /cash/positions/{id}/collections`). Contract 1.27.0. | active | P1 | A W M | U I |
| FR-COL-017 **[ADDED 2026-11-22]** | The office sees what happened to a collection: `voided {by, byName, at, reason, kind: withdrawn\|admin}` and `edited {count, at, by, byName, previousAmountPoisha}` on the `Collection` payload (the first original amount is kept across edits), and the activity feed lines `collection_withdrawn`, `collection_edited`, `deposit_deleted`. Contract 1.33.0. | active | P1 | A W | U I |
| FR-COL-016 **[ADDED 2026-11-22]** | The collector deletes or corrects their own cash collection until it is deposited: `POST /collections/{id}/withdraw` (`collection.withdraw`) and `PATCH /collections/{id}` amount/note/payer (`collection.edit`). Only cash, never posted to the ERP (status `received`, or `posting_failed` for withdraw; edit also needs that the ERP was never sent it), and only while no pending or verified deposit covers any of it (the same oldest-first rule as FR-CASH-007). Never a hard delete (ADR-018): the row becomes `voided` with who, when and why, the receipt number stays used; the amount leaves cash in hand and the collected totals. Audited (`collection.withdrawn`, `collection.edited` with before/after). Offline: sync mutations `collection_withdraw`, `collection_edit`. Contract 1.32.0. | retired | P1 | A W | U E |
| FR-CASH-009 **[ADDED 2026-11-22, retired the same day in 1.35.0 (ADR-049): delete answers 409 `DEPOSIT_FINAL`]** | An admin deletes a deposit: `POST /cash/deposits/{id}/delete` (`cash.deposit.delete`, reason required) on a pending or verified deposit; the row is kept with status `deleted` and counts nowhere, so the money is back in the person's cash in hand; the depositor gets a notification (`cash.deposit.deleted`) and the sync entity `deposit` carries the status; audited (`cash.deposit.deleted`). An accepted (verified) deposit zeroes cash in hand but never changes what the staff member collected (performance). Contract 1.32.0. | active | P1 | A W | U E |
| FR-CASH-008 **[ADDED 2026-11-21]** | Deposit detail and the promise behind each line: `GET /cash/deposits/{id}/collections` lists the cash collections one deposit covered (the person's pending and verified deposits, oldest first, pay off cash collections oldest-first, the same order as FR-CASH-007, so a deposit's lines and the cash in hand never overlap; first and last line possibly in part; `unmatchedPoisha` for deposit money with no collection behind it; a rejected deposit covers nothing). Every cash line (in hand and per deposit) carries `promise`: the promise the money was collected against (same customer and invoice, open on that day within the branch's grace; the newest when several) with its current status and whether the collection came on or before the promised date, or null. Scope is the deposit's. Contract 1.30.0. | active | P2 | A W | U I |

### 4.8 Assignment & handover (modules `assignments`, `handovers`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-ASG-001 | Areas: named polygons or lists of ERP area codes / unions / villages per branch (ASSUMPTION E-11 whether Laravel has area codes). | active | P1 | A W | I E |
| FR-ASG-002 | Assign an area or individual customers to staff; one staff can hold several areas; a customer has exactly one **primary** assignee at a time; direct assignment overrides area assignment. | active | P1 | A W | U I E |
| FR-ASG-003 | Bulk assign (select many on table or draw on map). | active | P1 | W A | E |
| FR-ASG-004 | Assignment history per customer and per staff (effective from/to). Since 1.11.0 the customer timeline lists direct assignments (started/ended, by whom). | active | P1 | A W | I |
| FR-ASG-005 | Unassigned-customers report and warning on dashboard. | active | P1 | A W | I |
| FR-HO-001 | Handover: from-staff, to-staff, scope (areas and/or customers), reason, effective date; status `pending_acceptance → accepted | rejected | cancelled | expired (72 h)`. | active | P1 | A W M | U I E |
| FR-HO-002 | Receiver accepts/rejects in app (push notification). Until acceptance the original assignee keeps the customers. | active | P1 | A M | I D |
| FR-HO-003 | After acceptance notes, promises, visits and tags remain visible to the new assignee; open promises transfer; audit + history kept. | active | P1 | A W M | I E |
| FR-HO-004 | Handover summary for receiver: customers, total outstanding, overdue count, open promises, pending conflicts. | active | P1 | A M | I D |
| FR-HO-005 | Cash on hand is **not** transferred by handover; outgoing staff must deposit (warning shown). | active | P1 | A M | U |
| FR-HO-006 **[ADDED]** | Temporary cover: handover with `endDate` auto-reverts (leave cover). | proposed | P1 | A W | U I |
| FR-HO-007 **[ADDED]** | Staff-initiated handover request (`handover.request`) → manager approves → receiver accepts. | proposed | P4 | A W M | I |

### 4.9 Visits, notes, promises (modules `visits`, `notes`, `promises`, `media`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-VIS-001 | Check-in at a customer: GPS fix (accuracy, mock flag), device time, server time, distance to pin; outcome code; optional checkout time. | active | P1 | A M | U I D |
| FR-VIS-002 | Photo: **camera only** (no gallery), compressed (long edge 1280 px, JPEG q≈70, ≤ 250 KB), watermark overlay with date/time, staff code and coordinates; EXIF stripped except time. | active | P1 | M | U D |
| FR-VIS-003 | Photos upload via presigned PUT URL to object storage, then `confirm`; queued offline with retries; visit syncs without waiting for photo. | active | P1 | A M | I D |
| FR-VIS-004 | Outcome codes: `paid`, `partial_paid`, `promised`, `not_home`, `refused`, `shifted_address`, `customer_dead`, `product_returned_request`, `runaway` (1.41.0, FR-VIS-006), `other` (configurable list). | active | P1 | A M W | U |
| FR-VIS-005 | Visit suggestion: if staff dwells ≥ `stops.minDwellMin` (default 5 min) within `stops.radiusM` (default 60 m) of a customer pin and no visit exists, app suggests "Record visit for X?" (phase 2 with tracking; phase 1 on app open near pin). | active | P2 | M A | U D |
| FR-VIS-006 | Outcome `runaway` (bn পলাতক, en Runaway): the customer has absconded and cannot be found. Additive enum value (contract 1.41.0); visit list filter, activity feed, customer timeline and branch fan-out accept it; clients show an unknown outcome as its raw code. Owner request 2026-11-22. | active | P1 | A M W | U I |
| FR-NOTE-001 | Notes on a customer: text (≤ 2000 chars), optional voice note **[ADDED]** (≤ 60 s), category, visibility (all in branch). Editable by author for 15 min, then immutable (corrections as new note). | active | P1 | A W M | I E |
| FR-PRM-001 | Promise-to-pay: customer, plan, promised date (≥ today, ≤ +60 days), promised amount, note. One open promise per plan; new promise supersedes old (history kept). | active | P1 | A W M | U I E |
| FR-PRM-002 | Reminder on promised date: local notification at 09:00 Dhaka (works offline) + FCM backup + appears in "Promised today". | active | P1 | A M | I D |
| FR-PRM-003 | Promise auto-evaluation nightly: `kept` if ERP + field payments since promise ≥ promised amount by end of promised date (+ grace days setting `promises.graceDays`, default 0 since 1.54.0 — owner decision 2026-11-30: a promise not paid by the end of its date is judged at the 00:30 run the next day; was 1); `partially_kept`; `broken`. | active | P1 | A | U I |
| FR-PRM-004 | Promise fulfilment rate per staff/branch for reports. | active | P3 | A W | U I |
| FR-PRM-006 **[ADDED 2026-11-23, owner request]** | Promise follow-up: after a promise is broken (or partially kept) staff (app, offline) and the office (admin) record a new promise linked to it (`followUpOf`); the broken promise keeps its status, the follow-up is an ordinary promise with `attempt` = previous + 1, so the chain original → broken → follow-up → kept/broken is visible on `GET /promises` and the customer detail (`recentPromises`). Filter `brokenWithoutFollowUp`; an inbox item `promise.no_follow_up` for the office when nobody followed up within `promises.followUpAlertDays` (default 2) days; office-made promises are audited (ADR-059). | active | P1 | A W M | U I |
| FR-PRM-007 **[ADDED 2026-11-30, owner request]** | Customer promise cycle and the "promise broken" list: (1) state from the customer's latest promise that is not cancelled or superseded (any month): `open` (not judged yet), `broken` (judged broken and no payment since its promised date), `partial` (judged partially kept and the payments since the promise was made do not reach the promised amount — stays in the broken list so staff get a new promise), `resolved` (kept, or paid after the break, or the rest paid); a new promise makes it `open` again; a customer broken in an earlier month stays on the list until they pay or promise again. Payments = ERP payments (not removed, not to a returned invoice, FR-CUS-024) and field collections not in the ERP yet. (2) `CustomerListItem.promiseCycle` (also detail and sync item): state, `resolvedBy`, `brokenDate`, `daysSinceBroken`, `breakCount`, `paidAfterLatestPromise`, the latest promise (date, amount, who made it, paid) and this month's counters (made, kept, partial, broken). (3) `filter=promise_broken` on GET /customers and the map, newest break first (`-promiseBrokenDate`), `promiseState` on map pins and search hits, dashboard `promiseStats.customersPromiseBroken` linking to the list. (4) Recomputed when a promise is made, cancelled or judged and when an ERP payment or a field collection of the customer arrives, is voided, withdrawn or edited; phones get the customer through the change feed; one-time backfill. (5) Promise history: GET /promises?customerId= returns every promise of the customer newest first, paged, with `createdByName`, `createdDate`, `promisedDate`, amount, `paidTowardsPoisha`, `status`, `closedAt`, `attempt`, `followUpOf`, `note`; 404 for a customer outside the caller's customer scope (ADR-072). | active | P1 | A W M | U I |
| FR-MED-001 | Media service: presigned upload/download URLs (5 min expiry), content-type and size validation, SHA-256 dedupe, private bucket, thumbnail generation. | active | P1 | A | I |
| FR-MED-002 **[ADDED 2026-11-22, owner request]** | Photos are kept in the company's Cloudinary account: after a confirmed upload the server copies the photo to Cloudinary (private, delivery type `authenticated`) in the background and then removes the copy from its own store; reads are signed Cloudinary download links that expire after 5 minutes. Without Cloudinary (not configured, or until the copy is done) the server's own store (S3 or MongoDB) keeps and serves the photo. The phone protocol is unchanged; the phone compresses photos (≤ 1280 px, ≤ 250 KB JPEG). Contract 1.37.0, ADR-050. | active | P1 | A | U I |
| FR-MED-005 **[ADDED 2026-11-22, owner request]** | Photos go to Cloudinary first: with storage driver `cloudinary` (automatic on Vercel when Cloudinary is configured) the phone's upload goes through the API's signed link straight to Cloudinary, with no staff-app change; if Cloudinary fails the photo is kept in MongoDB and the upload still succeeds, and the background copy moves it later. Photos stored in S3 before the switch stay readable and deletable while the S3 settings remain. Contract 1.40.0, ADR-053. | active | P1 | A | U I |
| FR-MED-006 **[ADDED 2026-11-23, owner report]** | `POST /media/upload-url` accepts `capturedAt` without `Z`/offset (read as Asia/Dhaka), which the staff app sends; before 1.45.0 it was refused with 400 and every photo stayed "upload pending". A value that is not a date-time is still refused. | active | P1 | A M | U I |
| FR-MED-003 **[ADDED 2026-11-22, owner request]** | Delete the photos of previous months: a preview per month (count and size; selfies, visit and location photos; deposit slips and refund proofs only when asked), an alert in the admin panel from the 5th of the month when there is something to delete, and one action that deletes them all after the admin types `DELETE <YYYY-MM>` (`media.delete`; batches of 200, the client repeats until none remain; audited `media.purged`). A deleted photo is removed from Cloudinary and from the server's store; its link answers 404 `MEDIA_DELETED`. | active | P1 | A W | U I E |
| FR-MED-004 **[ADDED 2026-11-22, owner request]** | Delete the attendance photos of any staff member on any day (`media.delete`, branch scope). Where the photo was, the event keeps "Deleted by admin <name>" and the date-time (`selfieDeleted`); the files are removed from Cloudinary and the server's store; audited `attendance.photos_deleted`. | active | P1 | A W | I E |

### 4.9a Co-work **[ADDED 2026-11-16, owner request]** (module `cowork`)
| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-CW-001 | A field staff member asks one or more colleagues of the same branch to work together for the business day; each invitee accepts or rejects. Online only. At most `cowork.maxMembers` (5) people; a person is an accepted member of one open session at a time. | active | P2 | A M | U I D |
| FR-CW-002 | A member can leave; recording work-out leaves automatically. The session ends at Dhaka midnight, or when fewer than two accepted members remain and no invitation is pending. | active | P2 | A M | U I |
| FR-CW-003 | A visit sent with `coWorkSessionId` is stored as a co-work visit with the session members accepted at check-in time as participants. It stays one record by the recorder. A recorder who was not an accepted member then gets a single visit flagged `cowork_invalid`. | active | P2 | A M | U I D |
| FR-CW-004 | Managers see co-work sessions (members, times, visits) and can filter visits by single / co-work. | active | P2 | A W | I |
| FR-CW-005 | Staff statistics separate single visits from co-work visits. Every participant gets credit for a joint visit, weighted for targets by `cowork.visitCredit` (0–1, default 1). **Collections and cash are never shared:** they count only for the person who recorded them (cash accountability). | active | P2 | A W | U I |
| FR-CW-007 **[ADDED 2026-11-22]** | When a co-work request is cancelled (the person who asked leaves or ends their day while invitations are unanswered), the invitees who have not answered are told at once (`cowork.cancelled`), so they do not keep an invitation that can no longer be accepted. Contract 1.37.1. | active | P2 | A M | I |
| FR-CW-006 **[ADDED 2026-11-22]** | A co-work does not exist with fewer than two people: when nobody accepted is left the session ends at once, even with invitations unanswered, so the person who asked cancels a request by leaving (before or after anyone accepts). An office user with `cowork.manage` ends an open session with a reason (`POST /cowork/sessions/{id}/end`); the members are told (`cowork.ended`), the action is audited (`cowork.ended_by_office`), and joint visits already recorded keep their credit. The session row is kept (ended), never deleted. | active | P2 | A W M | I |

### 4.9b Staff tasks **[ADDED 2026-11-18, owner request]** (module `tasks`)
| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-TASK-001 | An admin or manager gives one field staff member a task: title, note (free text), optional due date (Dhaka date, today or later). It is **not tied to a customer**. The task belongs to one of the assignee's branches (the caller picks it, or the first one the caller can see); a staff member in several branches still gets one task. The assignee is notified. Idempotent by `clientId`. Online only (admin). | active | P4 | A W M | U I E |
| FR-TASK-002 | The assignee sees own tasks in the app (offline, through sync) and sends a **resolve request** with an optional note; it works offline (sync mutation `task_resolve_request`) and a repeat changes nothing. Managers with `task.manage` in the branch are notified and the request appears in the inbox. | active | P4 | A W M | U I D |
| FR-TASK-003 | An admin **verifies** a resolve request (task becomes `resolved`) or **rejects** it with a reason of at least 5 characters (task is `open` again and the assignee sees the reason). Only a verified task counts as resolved; the staff member cannot resolve a task alone. An admin can cancel a task that is not resolved. Every step notifies the assignee and is audited (`task.created/edited/resolve_requested/verified/rejected/cancelled`). | active | P4 | A W M | U I E |
| FR-TASK-004 | Managers list tasks in scope by status, assignee, branch, overdue and title words, with counts per status; each task shows its history (who did what, when, note). Out-of-scope tasks are 404. | active | P4 | A W | I E |
| FR-TASK-005 | Tasks are additive: nothing existing changes. Module flag `module.tasks` (default off); hidden in both apps when off. | active | P4 | A W M | I |

### 4.9c Map places **[ADDED 2026-11-22, owner request]** (module `places`, ADR-051)
| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-PLC-001 | OpenStreetMap has few names in the branches' areas, so staff and the office put **places** on the map: a marker with a **name** (one text, required, ≤ 60 characters) shown next to it, one **icon** from a fixed list (`shop, market, mosque, school, bank, hospital, bus_stop, office, landmark, other`) and an optional **note** (≤ 200). **Places are shared landmarks for the whole area, not per branch (owner 2026-11-22, ADR-054, contract 1.42.0):** creating one needs no branch (a `branchId` sent is ignored; the creator's first branch is recorded for information and the audit only), and everyone with `place.view` sees every place of every branch. A place is not customer data and not a tracking point: no device location is stored with it. Contract 1.38.0. | active | P2 | A W M | U I |
| FR-PLC-002 | Any staff member with `place.create` (field staff, branch manager, super admin) adds a place; it is visible at once, no approval. Works offline (sync mutation `place`, idempotent by `clientId`; the server id comes back on sync and every device of every branch receives the place as sync entity `place`, 1.42.0). | active | P2 | A W M | U I D |
| FR-PLC-003 | The creator changes the name, icon and note of their own places (offline too: `place_edit`, by `placeId` or by the `placeClientId` of a place not synced yet). The office (`place.manage`: super admin, branch manager) changes any place of any branch (1.42.0) and moves a marker directly, also offline (`place_edit` with `location`, same rules as online, 1.43.0, ADR-055; staff who send a location are refused). Every change bumps `version` (optional `If-Match`) and is kept in the place's history and the audit log. | active | P2 | A W M | U I |
| FR-PLC-004 | A staff member who wants a marker moved (any place of any branch, not only own) sends a **move request** with the new point and an optional reason (offline: `place_move_request`). The marker stays until the office approves. One open request per place (`MOVE_PENDING`); under 5 m is `MOVE_TOO_SHORT`. The request lands in the office inbox (`place.move_request`) and notifies everyone with `place.manage` in any branch (1.42.0, ADR-054). Same pattern as staff pin proposals for customers (FR-CUS-008/011). | active | P2 | A W M | U I |
| FR-PLC-005 | The office approves (the marker moves to the requested point) or rejects with a reason of at least 5 characters (it stays). The requester is notified (`place.move_decided`) and sees the decision on the place (`lastMoveDecision`). A direct move or a delete by the office closes an open request as rejected. Office queue: `GET /places/move-requests`. | active | P2 | A W M | I E |
| FR-PLC-006 | The office deletes a place with an optional reason: soft delete (status `deleted`), history kept, devices drop it on the next pull; listed for the office with `status=deleted`. Module flag `module.places` (default off); hidden in both apps when off. | active | P2 | A W M | I |

### 4.9d Possible customers **[ADDED 2026-11-23, owner request]** (module `prospects`, flag `module.prospects`, ADR-061)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-PRO-001 | Staff record a possible customer (name, phones, address, note, optional location) offline-first from the app (sync mutation `prospect`, idempotent by clientId) and see their own (sync entity `prospect`); the office records one from admin-web (`POST /prospects`). Branch = the creator's home branch; createdBy and createdAt are kept. | active | P1 | A M W | U I |
| FR-PRO-002 | The office lists possible customers in scope with filters (from/to, createdBy, status, branch, q) and pagination, edits them and moves status `new → contacted → dropped`; every status change is kept in `history`; audited. | active | P1 | A W | I |
| FR-PRO-003 | Conversion and re-entry: the office marks a prospect converted and links it to an existing FOS customer or an ERP customer code (`convertedAt`, `convertedBy`); a converted or dropped prospect can be re-opened, or a new prospect created from an old one (`fromProspectId`). Counts on the dashboard (FR-DSH-002). | active | P1 | A W | I |

### 4.9e Requests / tickets **[ADDED 2026-11-24, owner request]** (module `requests`, flag `module.requests`, ADR-066)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-REQ-001 | Staff send a request / report / inform / complaint (type, priority normal or important, title, body, optional customer in scope, optional photos they uploaded, optional due time) offline-first from the app (sync mutation `request`, idempotent by clientId) or from admin-web (`POST /requests`). Branch = the creator's home branch (office users may pick one in scope). | active | P1 | A M W | U I |
| FR-REQ-002 | Routing: `important` waits in the super admin queue, `normal` in the area manager queue. The queues are permissions (`request.important.manage`, `request.manage`), not roles. | active | P1 | A W M | U I |
| FR-REQ-003 | Actions: comment (anyone who sees it; idempotent; sync mutation `request_comment`), forward (to a queue or a person, note required), assign (to a person), resolve (note required), reopen (resolved or closed only), close. Status `open | in_progress | forwarded | resolved | closed | reopened`. | active | P1 | A W M | U I |
| FR-REQ-004 | Who acts: area managers (`request.manage`) resolve, forward, assign, close and reopen what is at area manager level; only `request.important.manage` (super admin) acts on what is at super admin level; the assignee may resolve; the creator may reopen or withdraw their own; forward/assign targets are active users who work with requests. Scope: `request.view` = branch scope (all branches for super admin and area manager); `request.create` only = own and assigned now. Out of scope = 404. | active | P1 | A W M | U I |
| FR-REQ-005 | Notifications: new important → super admins; new normal → area managers (super admins when there is none); forwarded / assigned → the target; resolved / closed → the creator; comment → creator and assignee; reopened → the queue or assignee. Inbox item `request.important` while an item waits in the super admin queue. Dashboard `requestStats` (open by queue, important open) with links. | active | P1 | A W M | U I |
| FR-REQ-006 | Trace: an append-only timeline (created, comment, forwarded {from, to, note}, assigned, resolved {note}, reopened, closed) with actor and time on every entry, and an audit entry for every action. The app pulls its own and assigned requests with the timeline (sync entity `request`). | active | P1 | A W M | U I |

### 4.10 Attendance (module `attendance`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-ATT-001 | Events: `work_in`, `break_start`, `break_end`, `work_out` with GPS fix, mock flag, device and server time; front-camera photo at each event **[ADDED]** — required by default at all four (settings `attendance.selfieRequired`, `attendance.selfieEvents`; owner decision 2026-11-16); an event without one is stored and flagged `no_selfie`. The event never waits for its photo: the app sends it at once and links the photo afterwards with the sync mutation `attendance_selfie`, which clears the flag (1.21.0, ADR-040). | active | P1 | A M | U I D |
| FR-ATT-002 | State machine prevents invalid sequences (e.g. break_end without break_start); offline events ordered by device time and validated on sync; anomalies flagged not rejected. | active | P1 | A M | U I |
| FR-ATT-003 | Late = work_in after shift start + `attendance.lateGraceMin` (default 15); the late time is then counted from the shift start (09:40 with a 09:00 shift is 40 minutes late, ADR-043). Absent = no work_in on a working day (not holiday/weekly off/approved leave) by shift end. | active | P1 | A | U |
| FR-ATT-004 | Summary per staff/day/month: present, late (minutes), absent, total break minutes, over-break, duty minutes, first/last event. | active | P1 | A W | U I E |
| FR-ATT-005 | Auto work-out: if no work_out by shift end + 3 h, system closes the day with `auto_closed` flag and stops tracking. | active | P1 | A M | U I |
| FR-ATT-006 | Corrections by `attendance.manage` with reason; original kept; audited. | active | P1 | A W | I E |
| FR-ATT-007 **[ADDED]** | Work-in geofence: optional requirement to be within X m of branch or first assigned area (setting, default off). | proposed | P1 | A M | U |
| FR-ATT-008 **[ADDED]** | Leave requests (type, dates, reason) → manager approval → counted in absence logic. 1.12.0: the requester can withdraw a pending request (`cancelled`); the decision reason is shown to the requester; managers filter by period and person. | active | P4 | A W M | I E |
| FR-ATT-010 **[ADDED 2026-11-21]** | Duty hours per branch: the default shift (`attendance.defaultShift`, org-wide or per branch) holds start, end, weekly off days (may be none), late grace, break limit and weekly **break windows**. Break time inside a window of the day (e.g. Friday 12:30–15:30) is allowed on top of the break limit; only the rest can be over-break. The value is validated on every write. 1.36.0 (owner 2026-11-22): the default is 09:00–21:00 and, by default, a photo only at work-in and work-out (`attendance.selfieEvents`); `GET /attendance/me/today` returns today's events so a reinstalled phone keeps its attendance. Owner case: Ulania is off on Saturday with the regular break; every other branch works all week with the Friday window. Contract 1.25.0. | active | P1 | A W M | U I |
| FR-ATT-011 **[ADDED 2026-11-21]** | Overtime per day (`overtimeMin`, flag `overtime`): on a working day the minutes on duty after the shift end (breaks excluded), counted only from `attendance.overtimeAfterMin` (default 30) and never on a day the system closed; on a weekly off day or holiday every minute worked. The month summary carries `overtimeMin`, `overtimeDays`, `offDaysWorked`, `overBreakMin`. Shown, not paid: pay rules belong to payroll (OD-30). Contract 1.25.0. | active | P1 | A W M | U I |
| FR-ATT-012 **[ADDED 2026-11-21]** | **Amended by FR-ATT-015 (1.55.0):** `attendance.lateDaysPerAbsent` is deprecated and no longer used; `lateAbsences` = floor(`lateDeductionDays`). Before: late days count toward absence for pay: every `attendance.lateDaysPerAbsent` (default 2, 0 = off) late days of a month are one absent day, reported as `lateAbsences` in the month summary, separate from `absent`. Contract 1.25.0. | active | P1 | A W M | U I |
| FR-ATT-014 **[ADDED 2026-11-23, owner request]** | Attendance is not needed for the super admin: permission `attendance.exempt` (super admin by default, overridable per branch/user); `attendanceRequired` (holds `attendance.record`, not `attendance.exempt`, module on) on login, refresh, `/auth/me` and sync; exempt users are left out of attendance days, counts, the dashboard and nightly absences (ADR-060). | active | P1 | A M | U I |
| FR-ATT-015 **[ADDED 2026-11-30, owner request; amends FR-ATT-012]** | Small and big late, per staff and Dhaka calendar month, counters start again every month (no carry over). Not late = work-in ≤ shift start + grace (`lateGraceMin`, 15). Late minutes are counted from that day's shift start (FR-ATT-010, ADR-043). **Small late** = late and < `attendance.bigLateAfterMin` (default 120) minutes: every `attendance.smallLatesPerAbsent` (default 3, 0 = off) small lates of the month = 1 absent day, leftovers dropped. **Big late** = ≥ `attendance.bigLateAfterMin`: the day is a half duty day (`halfDay`, flag `half_day`) worth 0.5 day deducted (2 big lates = 1 day) while `attendance.bigLateIsHalfDay` (default true; off: every late is small). Exempt users (FR-ATT-014), holidays, weekly off days and approved leave never count late. Per day `lateMin`, `lateKind` (none/small/big), `halfDay` on day rows, `/attendance/me/today`, new `/attendance/me/month` and sync; month summary `smallLateCount`, `bigLateCount`, `bigLateHalfDays`, `smallLateAbsences`, `bigLateAbsentDays`, `lateDeductionDays`, `lateAbsences` (= floor of the total, ADR-073); dashboard `attendanceToday.halfDay`, staff performance `halfDays`, attendance export columns. Settings org-wide, validated, sent to the app. Contract 1.55.0. | active | P1 | A W M | U I |
| FR-ATT-016 **[ADDED 2026-11-30, owner request]** | Why an attendance event has no location or photo ("he gave attendance without location; why did nothing reach the admin?"). `AttendanceEvent` shows `source` (app / correction / system: the auto-close work-out of FR-ATT-005 and manager corrections never have a photo or location), `geoUnavailableReason` (the app's permission_denied / location_off / timeout / no_fix, or `not_reported` for an older app), `receivedAt` and `deviceTime` (sent late), `appVersion` (X-Client of the request that delivered it) and `selfieState` (none_required / attached / pending_on_phone / missing / deleted). The app may send `selfiePending: true` (photo taken, still uploading); not linked within `attendance.selfiePendingAlertHours` (default 6, 0 = off) → flag `selfie_upload_stuck` and one inbox item for the branch office (`attendance.selfie_upload_stuck`, once per event), cleared when the photo arrives. Per-user device health `GET /users/{id}/device-health` (attendance.view or user.manage; scope 404): app version, last sync / seen, outbox and photo queues, location permission, GPS, battery optimisation, as reported by the phone on sync (`deviceState` on push, query on pull), location permission / GPS from the heartbeat when sync has none. Contract 1.57.0, ADR-075. | active | P1 | A W M | U I |
| FR-ATT-017 **[ADDED 2026-12-02, owner request]** | An admin overrides a staff member's attendance day ("the staff checked in from the phone, but the admin rejects it and marks the day absent with a reason"; also past days). `PUT /attendance/days/{userId}/{date}/override` `{ status: absent\|present\|half_day\|leave\|holiday\|weekly_off\|auto, reason (≥ 5) }` with the new permission `attendance.override` (super admin by default); `auto` removes it; scope 404; future date 422 `FUTURE_DATE`; own day 422; ERP-locked day (payroll finalized, `erp.hrSync` on) 409 `INVALID_STATE` `LOCKED`. The events (punches, photos, GPS) stay untouched as evidence. The override wins over the derived status for every count: absent → not present, no late, no overtime; present → present, no late; half_day → present, `halfDay`, 0.5 day (`manualHalfDays` in the month summary); leave / holiday / weekly_off → that status, derived as such a day (never late). Month summary, late counters and `lateDeductionDays`, the dashboard and staff performance follow (`countedPresent` on the day). Stored on the day: `override { status, reason, byName, at }` and `overrideHistory [{ at, byName, from, to, reason }]` (also `GET …/override`); `AttendanceEvent.override`. Audited `attendance.override` (before/after, reason). The staff member gets a notification `attendance.overridden` (in-app + push, "আপনার <date> এর হাজিরা অ্যাডমিন <status> করেছেন: <reason>") and the day in the change feed. With `erp.hrSync` on it is forwarded to the ERP `PUT /attendance-days/{employee}/{date}` `{ status, reason, actor_name }` through the outbox (leave → absent with "Leave: " before the reason, ASSUMPTION E-39); `erpSync` on the day (pending / synced / refused) and refusals on `/hr/data-quality` (kind `override`). Contract 1.60.0, ADR-079. | active | P1 | A W M | U I |

### 4.10a ERP HR attendance v2 and payroll v2 **[ADDED 2026-11-30, owner request]** (module `hr`, setting `erp.hrSync`, ADR-077)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-HR-001 | Every attendance event FOS accepts (work-in/out, breaks; app and system) is sent to the ERP HR API (`attendance-events`) through the outbox, idempotent by the event `clientId`, with place, device time, flags and the selfie reference; an admin correction goes as the corrected day with its reason. A user without an ERP employee is kept `unlinked`, listed on the data-quality page (`GET /hr/data-quality`), and sent once linked. Nothing is sent while `erp.hrSync` is off. Contract 1.59.0. | active | P2 | A W | U I C |
| FR-HR-002 | With `erp.hrSync` on, the ERP is the source of truth for the day results (late kind, half day, off-day duty, overtime) and month summary (deduction days): `GET /hr/me/attendance`, `GET /hr/users/{id}/attendance`, with FOS's own derivation as the fallback (`source: local`). Shift, weekly offs and holidays read from the ERP (`GET /hr/me/schedule`, `GET /hr/settings`); an admin sets a person's own ERP shift, weekly offs and off-day duty rate or removes the override (`PUT /hr/users/{id}/rules`, proxied, audited). Cached answers carry `erpFetchedAt`. | active | P2 | A W M | U I C |
| FR-HR-003 | Off-day plans: a staff member says whether they work or stay off on an off day, from 00:00 Dhaka two days before until 12:00 Dhaka on the day (`GET/PUT /hr/me/off-day-plans`), proxied to the ERP, which approves. | active | P2 | A M | U I |
| FR-HR-004 | Payslips: own (`GET /me/payslips`) and of a staff member in scope (`GET /users/{id}/payslips`, `payroll.view`) from the ERP payroll lines, with salary advances and what is still owed. FOS never computes pay (OD-30 closed by the ERP payroll v2). | active | P2 | A W M | U I C |
| FR-HR-005 | Monthly ERP sales and collection targets (totals only) and achievement (sales and collections the ERP attributes, in total and per branch): own (`GET /hr/me/performance`), admin view (`target.view`) and set (`PUT /hr/users/{id}/target`, `target.manage`, proxied, audited). | active | P2 | A W M | U I C |
| FR-HR-006 | ERP webhooks `attendance.changed`, `hr_settings.changed`, `payroll.changed` (employee and/or branch; and the change list) refresh the cached ERP answers and reach the phones of the people concerned (employee, else everyone linked in the branch, else everyone linked) through the change feed (`hr_month`, `hr_schedule`, `payslip`). | active | P2 | A M | U I |

### 4.11 Location tracking (modules `location`, `stops`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-LOC-001 | Tracking runs **only** between work_in and work_out, and only within shift window + 3 h. During lunch break tracking pauses when `location.trackDuringBreak = false` (default **false**, see OD-05). Server rejects points outside duty (`422 OFF_DUTY`). | active | P2 | A M | U I D |
| FR-LOC-002 | Adaptive sampling: speed > 15 km/h (bike) → every 15–20 s / 50 m; 3–15 km/h (walk) → 30–60 s; stationary (activity still, or < 1 km/h for 2 min) → 2–5 min; near customer pin and stationary → 3 min. All values in settings. | active | P2 | M | U D |
| FR-LOC-003 | Discard on device and server: implied speed > 120 km/h from previous accepted point, timestamp in future (> 2 min), duplicates, accuracy > 5 km. A point less accurate than `location.maxAccuracyM` (50 m) is kept, flagged `lowAccuracy`, for the live map only, not the route (1.22.0, ADR-041). | active | P2 | A M | U |
| FR-LOC-004 | Offline queue (local DB), batch upload up to 500 points / request, gzip; oldest first; queue cap 20,000 points. | active | P2 | M A | U I D |
| FR-LOC-005 | Mock-location detection (Android `isMock`/`isFromMockProvider`, developer options on, known mock apps) → flag point and event; inbox alert once per day per staff. | active | P2 | M A | D I |
| FR-LOC-006 | Latest location map: one marker per on-duty staff with last-seen age (fresh < 5 min, stale 5–30, lost > 30), battery %, on break, mock flag. Not live-streaming; refresh on open + manual + 60 s polling while page visible. | active | P2 | A W | I E |
| FR-LOC-007 | Route history for staff+date: polyline (simplified, Douglas-Peucker 10 m), stops with dwell time, visits/collections overlaid, gaps shown dashed. | active | P2 | A W | I E |
| FR-LOC-008 | Stop detection: cluster of consecutive points within `stops.radiusM` (60 m) for ≥ `stops.minDwellMin` (5 min); matched to nearest customer pin within radius → "customer stop". | active | P2 | A | U I |
| FR-LOC-009 | Retention: raw points TTL `location.retentionDays` (default 90, ASSUMPTION — to confirm); stops 12 months; daily summaries 24 months. | active | P2 | A | I |
| FR-LOC-010 | Heartbeat every 10 min while on duty (battery, GPS on/off, permission state, app version) to detect "tracking stopped" vs. "no movement". | active | P2 | A M | I D |
| FR-LOC-011 | Privacy: staff sees in app "Tracking ON — on duty" persistent notification; privacy notice version accepted before first work-in. | active | P2 | M A | D |
| FR-LOC-013 **[ADDED 2026-11-26]** | The native location service keeps uploading after the app is closed: `POST /location/tracking-token` (staff app session with a device, `attendance.record`) issues an opaque token, about 24 h (`location.trackingTokenTtlHours`), bound to user + device + session, sha256 stored, rotated on every call; `POST /location/points` accepts `Authorization: Tracking <token>` and no other route does. Refused when the user is inactive, the session ended or the device is not approved; revoked on logout, password change/reset, deactivation, device unbind; issue and revoke audited. Duty-hours rules unchanged (1.49.0, ADR-067). | active | P2 | A M | I |
| FR-LOC-014 **[ADDED 2026-11-30, owner request]** | Device location state events: the staff app and its native service report `gps_off`, `gps_on`, `permission_changed` (with `permission`), `service_started`, `service_stopped`, `app_killed_detected`, `boot`, `battery_saver_on/off`, `mock_detected` (optional `gpsOn`, `batteryOptimized`, `reason`) on `POST /location/state` (access or tracking token) or as `states` on `POST /location/points`. Stored only when taken on duty (§2.12; breaks only with `location.trackDuringBreak`); others refused per index (OFF_DUTY, FUTURE_TIME, DUPLICATE). Contract 1.58.0, ADR-076. | active | P1 | M A | U I |
| FR-LOC-015 **[ADDED 2026-11-30, owner request]** | Tracking health of everyone on duty now: `GET /tracking/status` (location.view or attendance.view, branch scope) with `state` ok / gps_off / permission_denied / tracking_lost / battery_optimized / old_app, last point and location, GPS / permission / battery from the newest heartbeat, state event or sync `deviceState`, app version, open incident. Thresholds `tracking.gpsOffAlertMin` (5), `tracking.silentAlertMin` (15), `tracking.minAppVersion` (off). Contract 1.58.0, ADR-076. | active | P1 | W | U I |
| FR-LOC-016 **[ADDED 2026-11-30, owner request]** | Day timeline of tracking gaps: `GET /tracking/gaps?userId&date` (same permissions, out of scope 404): GPS-off intervals (GPS off or permission denied → next gps_on / point / end of duty) and silent intervals (no point, heartbeat or state event for longer than `tracking.silentAlertMin`), on-duty time only; today live, closed days stored nightly (`tracking_gaps`). `AttendanceDay.gpsOffMin` / `silentMin` (null when not worked or unknown). Contract 1.58.0, ADR-076. | active | P1 | W | U I |
| FR-LOC-017 **[ADDED 2026-11-30, owner request; amends FR-LOC-010]** | Watchdog every 3 minutes (stateless, survives cron catch-up): on duty, not on a break, GPS off / permission denied ≥ `tracking.gpsOffAlertMin` → incident `gps_off`; no signal ≥ `tracking.silentAlertMin` → incident `tracking_lost`. One open incident per staff member and kind → one inbox item (`tracking.gps_off` / `tracking.lost`, branch office), a visible push to the staff member (`tracking.alert`: "GPS চালু করুন" / "অ্যাপ খুলুন", also inside quiet hours) and a data-only wake push (`tracking.wake`) at most every 10 minutes while open. Points resume → closed (GPS-off also by gps_on / permission granted; any when duty ends). Phones are the staff's own (no MDM): GPS cannot be forced on, so the system detects and alerts. Contract 1.58.0, ADR-076. | active | P1 | A M W | U I |
| FR-LOC-018 **[ADDED 2026-11-30, owner request]** | Nothing done without location: setting `tracking.requireLocationForActions` (default true, sent to the app) makes the staff app require GPS + permission before a visit, collection, promise or prospect. The server never refuses one (ADR-018): an app record without a location is kept with flag `no_location` and `geoUnavailableReason` — visits and collections as before, now also promises (new optional `geo`) and prospects. Contract 1.58.0, ADR-076. | active | P1 | A M | U I |
| FR-LOC-012 **[ADDED]** | Daily distance and time-in-field summary per staff (used in reports, fuel allowance). | proposed | P3 | A W | U I |

### 4.12 Notifications (module `notifications`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-NOT-001 | FCM device token registration per session; topic-free (send per token). | active | P1 | A M | I D |
| FR-NOT-002 | Notification types: promise reminder, handover pending/accepted/rejected, collection conflict, conflict resolved, deposit verified/rejected, cash limit, tag review, permission changed, announcement, app update. | active | P1 | A M W | I D |
| FR-NOT-003 | In-app notification center (app and admin bell) with read state; stored 90 days. | active | P1 | A M W | I E |
| FR-NOT-004 | Quiet hours (no push 21:00–08:00 except critical). | active | P1 | A | U |
| FR-NOT-005 **[ADDED]** | Broadcast announcements to a branch/role with optional "must acknowledge". 1.12.0: the sender sees who read it and when (`GET /broadcasts/{id}/recipients`); staff can tap "read" offline (sync mutation `broadcast_ack`). | active | P4 | A W M | I E |

### 4.13 Inbox, dashboard, search **[ADDED]** (module `inbox`, `dashboard`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-INB-001 **[ADDED]** | "Needs attention" inbox aggregating: collection conflicts, posting failures, over-limit cash, unverified deposits > 24 h, mock GPS, tracking stopped while on duty, late sync, pending handovers > 24 h, tag reviews, pin proposals, unassigned customers, ERP sync stale. Each item: severity, assignee (branch manager), resolve/snooze, link. | proposed | P1 | A W | I E |
| FR-DSH-001 | Overview dashboard: today's collected (cash/mobile), vs. target, visits, promises due/kept, present/late/absent, cash on hand total, conflicts open, ERP sync health; branch selector. | active | P1 | A W | I E |
| FR-DSH-002 **[ADDED 2026-11-23, owner request]** | Management dashboard in one call (`GET /dashboard/overview` with `from`/`to`): collections today / this month / previous month / range with a per-day series and method split, ERP posted vs pending in the field, visits per day and by outcome, promises due today and in the next 7/15 days with kept/broken rates and broken-without-follow-up, overdue customers, customers by pay state, top staff by collection and visits, attendance today (present/late/absent/on leave), pins waiting, cash in hand, co-work sessions and possible customers. Every number carries the list path and filter keys behind it (`link`). Scoped; `report.view`. | active | P1 | A W | I |
| FR-FLT-001 **[ADDED 2026-11-23, owner request]** | Date filters everywhere: `GET /inbox` and `GET /activity` accept `from`/`to` (inclusive Dhaka business dates); visits, co-work sessions, promises (future dates too, e.g. next 7 days) and collections accept `from`/`to` together with their staff filter; visit rows carry `businessDate` and `checkInLocalTime`. | active | P1 | A W | I |
| FR-ACT-002 **[ADDED 2026-11-22]** | Staff see who did what across the branch (owner request): every field staff member reads all visits, promises, collections (with amount) and pins of their branch, each with the staff member who did it (`userName`, `ownerName`/`createdByName`, `collector`, `proposer`/`decider`); the data reaches phones through sync (branch fan-out, 60-day snapshot, one resync). Writes (checkout, cancel, void, resolve) stay with the owner; other branches see nothing. Amends ADR-038 ("own only"). Contract 1.31.0. | active | P1 | A S | U I |
| FR-ACT-001 **[ADDED 2026-11-21]** | Staff activity feed for admins (owner request): every collection taken, visit recorded, promise made and map pin set or proposed by staff, newest first, with the person and the customer named, filtered by type and person, in the caller's branch scope; a per-user "seen" mark gives the bell its count of new lines. Lines are kept 45 days. Module `activity` (flag `module.activity`, off by default), permission `activity.view`. Contract 1.28.0. | active | P1 | A W | U I |
| FR-SRCH-001 **[ADDED]** | Global search (Ctrl/⌘+K) across customers (name, phone, ERP code), staff, receipts. | proposed | P1 | A W | I E |

### 4.14 Reports (module `reports`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-REP-001 | Staff performance daily and monthly: visits, unique customers visited, collections (count, amount by method), promise fulfilment rate, attendance (present, late, break), time in field, distance. | active | P3 | A W | U I E |
| FR-REP-002 | Branch overdue trend (daily snapshot of overdue count/amount, aging buckets 1–30, 31–60, 61–90, 90+) and collection trend. | active | P3 | A W | U I |
| FR-REP-003 | Bangla UI and reports, Asia/Dhaka time, Bangla digits optional; Bangla PDF with embedded font (owner approved building it 2026-11-17, OD-26 closed). | active | P3 | A W | E D |
| FR-REP-004 | Exports CSV/XLSX/PDF as async job, stored in object storage 7 days, download via signed URL, audited. | active | P3 | A W | I E |
| FR-REP-005 **[ADDED]** | Leaderboard (opt-in setting) and staff self-view of own monthly performance in app. Approved by the owner 2026-11-17; managers always see it, staff only when `reports.leaderboardVisibleToStaff` is on (OD-15). | active | P3 | A M W | I |
| FR-REP-006 **[ADDED]** | Scheduled email/push digest for managers (daily 20:00 summary). | proposed | P4 | A | I |
| FR-REP-007 **[ADDED 2026-11-21]** | Collection board (owner rule): everyone who collected, ranked by the money the ERP has accepted (pending money never counts), for a month or for all time, across every branch (`reports.leaderboardScope` = `all`, default) or per branch (`branch`). A manager or admin who collects is ranked by collections alone. Opened with report.view, or by anyone whose branch has `reports.leaderboardVisibleToStaff` on. `GET /reports/collection-board`, contract 1.26.0. | active | P1 | A W M | U I |

### 4.15 Audit (module `audit`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-AUD-001 | Append-only audit log for: money (collections, voids, resolutions, deposits), location edits (pin corrections, attendance corrections), handovers, tags, permission and role changes, settings and flag changes (incl. branch map points, `branch.location_set`), customer phone numbers added or removed in FOS (`customer.phone.added` / `customer.phone.removed`), photo deletions (`media.purged`, `attendance.photos_deleted`, 1.37.0), attendance day overrides (`attendance.override`, 1.60.0), map places (`place.created/edited/moved/move_requested/move_approved/move_rejected/deleted`, 1.38.0), requests (`request.created/commented/forwarded/assigned/resolved/reopened/closed`, 1.48.0), logins/failed logins, exports, device unbinds, tracking tokens issued and revoked (`auth.tracking_token_issued` / `auth.tracking_token_revoked`, 1.49.0). | active | P0 | A | U I |
| FR-AUD-002 | Entry: `actorId`, `actorRole`, `action`, `entity`, `entityId`, `branchId`, `before`, `after`, `reason`, `ip`, `userAgent`/`deviceId`, `at`, `requestId`, hash chain (`prevHash`) for tamper evidence. | active | P0 | A | U |
| FR-AUD-003 | Audit viewer with filters (actor, action, entity, date) and diff view. 1.48.0: `GET /audit` `from` / `to` also take inclusive Asia/Dhaka business dates (YYYY-MM-DD), combined with every other filter; a date-time is still an exact instant. | active | P1 | A W | I E |
| FR-AUD-004 | Audit log cannot be modified or deleted through the API; retention 8 years for money, 3 years other (OD-09). | active | P0 | A | I |

### 4.16 Sync (module `sync`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-SYNC-001 | Pull: `GET /sync/pull?cursor=` returns changed entities in the user's scope since cursor (customers, assignments, promises, notes, visits, tags, handovers, settings subset, permissions, cash position), with tombstones for removed scope; page ≤ 500 changes. | active | P1 | A M | I C |
| FR-SYNC-002 | Push: `POST /sync/push` with ordered mutations (each with `mutationId`); per-item result `applied | replayed | conflict | rejected`; partial success allowed; app retries only non-final items. | active | P1 | A M | U I |
| FR-SYNC-003 | Dependency order on device: visit → media → note/promise/collection referencing it; local ids mapped to server ids. | active | P1 | M | U |
| FR-SYNC-004 | Server time offset returned on every sync; app stores offset for clock-skew flags. | active | P1 | A M | U |
| FR-SYNC-005 | Sync center in app: queued count by type, last success, errors with human messages, retry; managers see per-device sync health in admin. | active | P1 | M W A | D E |
| FR-SYNC-006 | Initial sync for a fresh device ≤ 2 min on 3G for 500 assigned customers (compressed). | active | P1 | A M | D |

### 4.17 Microfinance (reserved, module `microfinance`)

| ID | Requirement | Status | Phase | Repos | Test |
|---|---|---|---|---|---|
| FR-MF-001 | Reserve module boundary `microfinance` with manifest, permission namespace `microfinance.*`, flag `module.microfinance` (default OFF, cannot be enabled until `settings.microfinance.legalApproved = true` set by super admin with document reference). No routes, no collections, no UI. | active | P0 | A W M | U |
| FR-MF-002 | Documented rule: microfinance data in separate collections with prefix `mf_` and preferably a separate database/cluster; separate permission set; MRA legal review before any implementation. | active | P0 | A | — |

## 5. Non-functional requirements

| ID | Requirement | Target / rule | Test |
|---|---|---|---|
| NFR-SEC-001 | HTTPS only (TLS 1.2+), HSTS, no plain HTTP. | — | I |
| NFR-SEC-002 | Least privilege: Laravel integration user has only integration endpoints; Mongo user per environment with role limited to its DB; S3 key limited to one bucket. | — | manual review |
| NFR-SEC-003 | Short-lived access tokens (15 min), rotating refresh tokens (30 days app, 12 h admin idle / 7 days absolute). | — | U I |
| NFR-SEC-004 | MongoDB Atlas: SCRAM auth, IP access list (API server egress IPs only), TLS, encryption at rest, no `0.0.0.0/0`. | — | checklist |
| NFR-SEC-005 | No secrets in repos; `.env.example` with names only; secret scanning in CI (gitleaks). | — | CI |
| NFR-SEC-006 | Input validation on every route (zod), output filtering by scope; rate limits (100 req/min/user default, auth 10/min/IP). | — | I |
| NFR-SEC-007 | Mobile: local DB encrypted (SQLCipher), tokens in Android Keystore via secure storage, screenshot blocking on money screens (FLAG_SECURE, setting), root/emulator signal. | — | D |
| NFR-SEC-008 | OWASP ASVS L2 checklist reviewed before go-live. | — | manual |
| NFR-PRIV-001 | Staff informed of tracking; location only during duty; versioned privacy notice acceptance stored. | — | D I |
| NFR-PRIV-002 | Location points retention TTL (configurable, default 90 d); retention jobs logged. | — | I |
| NFR-PERF-001 | API p95 < 300 ms for list/detail at 100 staff; sync push of 50 mutations < 2 s. | — | load test (k6) |
| NFR-PERF-002 | App cold start < 3 s on 2 GB RAM Android 9; list scroll 60 fps target, no jank > 100 ms; APK < 30 MB. | — | D |
| NFR-PERF-003 | All lists paginated (cursor); no unbounded queries; responses gzip/br. | — | I |
| NFR-PERF-004 | Weak network: requests time out at 20 s, retry with backoff; sync works on 2G (EDGE) for small batches. | — | D |
| NFR-REL-001 | Daily backups (Atlas continuous backup/snapshots) with **monthly tested restore** into staging; RPO ≤ 24 h (≤ 1 h with PITR), RTO ≤ 4 h. | — | runbook drill |
| NFR-REL-002 | Idempotent sync and ERP posting; outbox survives restarts. | — | I |
| NFR-REL-003 | Graceful degradation when Laravel is down: app and admin keep working with cached data; posting queues. | — | I E |
| NFR-REL-004 | Uptime target 99.5 % monthly for field-api. | — | monitoring |
| NFR-MNT-001 | Module boundaries enforced by lint (dependency-cruiser / eslint-plugin-boundaries / Dart import lint). | — | CI |
| NFR-MNT-002 | Contract tests against recorded Laravel responses; OpenAPI conformance tests for every endpoint. | — | C |
| NFR-MNT-003 | Mongo migrations versioned (migrate-mongo style), forward-only, idempotent. | — | I |
| NFR-MNT-004 | Feature flags for every non-core module, default OFF. | — | U |
| NFR-MNT-005 | Docs updated in the same PR as the change (CI check that `docs/CHANGELOG.md` changed when `src/` changed). | — | CI |
| NFR-OBS-001 **[ADDED]** | Structured JSON logs (pino) with requestId, userId, no PII in logs (phone masked); error tracking (Sentry-compatible); uptime + ERP lag alerts. | — | I |
| NFR-A11Y-001 | Bangla font (Noto Sans Bengali / Hind Siliguri) with correct conjuncts; English fallback Inter. | — | D E |
| NFR-A11Y-002 | Tap targets ≥ 48 dp (app), ≥ 40 px (web, 44 on touch). | — | D E |
| NFR-A11Y-003 | WCAG 2.2 AA contrast (4.5:1 text, 3:1 large text/icons) in light and dark themes; status never shown by colour alone. | — | E D |
| NFR-A11Y-004 | Font scaling to 130 % without layout breakage (app); keyboard navigation and visible focus (web). | — | D E |
| NFR-I18N-001 | Bangla default, English toggle; all strings in resource files; dates `১৫ নভেম্বর ২০২৬` / `15 Nov 2026`; currency `৳১২,৫০০` with Indian-style grouping (12,50,000). | — | U |

## 6. Traceability summary
The full FR → module → test matrix is in `07-test-plan.md §8`. Self-review results are in `08-decisions.md §4`.
