# 09 — Progress and Roadmap (system-wide, field-api view)

Status legend: ☐ not started · ◐ in progress · ☑ done. Update this file in every PR that changes status.
Order of work across repos for every phase: **field-api contract (openapi.yaml) → field-api implementation → admin-web & staff-app in parallel** (clients can start against a Prism mock of the contract on day one).

Estimates assume one AI-assisted developer per repo; they are planning aids, not commitments.

## Current state (2026-12-14, contract 1.105.0)
**Live in the API** (`CONTRACT_VERSION` 1.105.0, 36 modules in `src/app/register-modules.ts`; module list in `04-architecture.md §3.1`):
- Phase 1 field operations, phase 2 location and phase 3 reports are built in the API (tables below). Screens in admin-web and staff-app follow at their own pace.
- Latest: "call manager" contacts `GET /collections/contacts` (1.105.0); Ashar Alo `GET /mf/maps/config` (1.104.0); collections list `?stage=posted|waiting|problem` and `status` as a comma list (1.103.0); API audit items 1–9 (1.102.0: nearest-first nearby, cut-off-safe promise job every 10 minutes from 00:30 to 02:50 Dhaka, keyset conflict queue, 400 for unreadable cursors, `X-Next-Cursor` / `X-Truncated` on `/assignments`, `/devices`, `/handovers`, map `truncated`); `GET /staff/{id}/day` and offline map rules (1.101.0); conflict hints and leave overlaps (1.100.0); `GET /hr/payroll` (1.99.0); `totalsByStage` (1.98.0); `GET /geocode/reverse` (1.97.0); GPS `pinCheck` (1.96.0); owner-chosen map providers `GET /maps/config` (1.95.0).
- Decided: F4 / ADR-087 (accepted 2026-12-13): a point taken with a collection, promise or prospect is kept at any time; background tracking off duty stays refused. OD-42 closed.

**Waiting on the owner:**
- OD-43 leave allowance: no `balanceDays` until the owner defines leave days per type (approvers see `takenDaysThisYear` and overlaps only).
- OD-44 / ADR-089 (proposed): audit chain under load (audit item 10, not built). Until decided, every audited write links to one chain head in its transaction.
- CLAUDE.md §2.12 wording for the ADR-087 exception (left unchanged until the owner decides).

## Phase 0 — Foundations (≈ 2–3 weeks)
| Item | Repo | Status |
|---|---|---|
| Repos created with CLAUDE.md, README, docs, CI, lint boundaries | all | ◐ (field-api ✅) |
| core: config, db, logger, errors, events, outbox, jobs, idempotency, clock | A | ✅ |
| Module loader + manifest validation + feature gate + permission catalog | A | ✅ |
| auth, rbac, users, branches (ERP mirror), settings, flags, audit | A | ✅ |
| erp-gateway with MockErpClient + mock-erp server + fixtures from this spec | A | ✅ |
| Admin shell: layout, login, RBAC-aware nav, users & roles, permissions matrix, settings, flags, audit viewer | W | ☐ |
| App shell: theme, Bangla fonts, login, PIN unlock, local DB, sync engine skeleton, version gate | M | ☐ |
| Design tokens v1.0 implemented in both clients | W M | ☐ |
| Staging environment (Atlas M10, storage, API, admin hosting) | ops | ☐ |

**Acceptance:** SA logs into admin, creates a field staff, toggles a permission per user with reason, sees audit diff; staff logs into app (Bangla), sets PIN, app shows correct permissions after sync; disabling a module flag hides it in both clients; CI enforces boundaries (a deliberate cross-module import fails the build).

## Phase 1 — MVP field operations (≈ 6–8 weeks)
| Item | FRs | Status |
|---|---|---|
| ERP read sync (customers/plans/schedule/payments), status derivation, freshness | FR-ERP-001..005, FR-CUS-001..007, FR-CUS-010 | ✅ API |
| Customer list/detail/map (both clients) | FR-CUS-* | ✅ API |
| Returned invoices hidden everywhere, customer kept (`returnedPlans`, `returnedPlanIds`; owner request 2026-11-26, contract 1.50.0) | FR-CUS-023 | ✅ API (ADR-068, amended by ADR-071); staff-app: delete plans named in `returnedPlanIds`; admin-web: nothing required |
| Returned invoices shown, never counted; `returnedInvoiceCount` / `onlyReturned` marker on list, map, search, sync (owner request 2026-11-26, contract 1.53.0) | FR-CUS-024 | ✅ API (ADR-071); staff-app + admin-web: show `returnedPlans` marked, never count them or `Payment.returned`; "returned product customer" marker, `onlyReturned` rows not opened |
| ERP HR attendance v2 + payroll v2: attendance sent to the ERP, ERP day results / summary / schedule / off-day plans / payslips / targets read back, webhooks (behind `erp.hrSync`, contract 1.59.0) | FR-HR-001..006 | ✅ API (ADR-077; ERP field names E-30..E-38 confirmed, OD-40 decided); staff-app + admin-web: ☐ |
| Admin day override: status + reason on any past day or today, wins every count, staff notified, audited, forwarded to the ERP with `erpSync` (owner request 2026-12-02, contract 1.60.0) | FR-ATT-017 | ✅ API (ADR-079; OD-41 default; ERP E-39 assumption); admin-web + staff-app: ☐ |
| Bootstrap `attendance_day` brings the caller's days since the 1st of the previous Dhaka month (past attendance on a new phone; owner report 2026-12-02, contract 1.60.1) | FR-SYNC-006, FR-ATT-015 | ✅ API; staff-app: nothing required |
| Readable admin catalogs: settings with bn/en label, help, group, unit and value in words (`GET /settings/catalog`); audit action labels and groups (`GET /audit/catalog`), readable audit entries (label, target, actor branch code, summary); `pnpm check:catalog` (staff-app admin tab overhaul, contract 1.61.0) | FR-SET-004, FR-AUD-005 | ✅ API; staff-app + admin-web: ☐ |
| Staff directory with branch codes (`GET /users/directory`, ETag/304), `User.homeBranch`, `branchCode` on live map / tracking / audit actor (contract 1.61.0) | FR-USER-004, NFR-PERF-005 | ✅ API; staff-app + admin-web: ☐ |
| Readable attention items: inbox `typeLabel` + `context` (customer, staff · branch, amount, date, breaks), richer broken-promise summary; `GET /reports/broken-promises`; promise lists with `customer.breakCount`, `owner.branchCode` (contract 1.62.0) | FR-INB-004, FR-PRM-008 | ✅ API; staff-app + admin-web: ☐ |
| Team ERP month in one ERP call (`GET /hr/performance`) and bulk ERP targets (`PUT /hr/targets`, ≤ 200) (contract 1.62.0) | FR-HR-012 | ✅ API; staff-app + admin-web: ☐ |
| ERP attendance corrections imported as overrides with `source: erp` (newest wins, never echoed), `erpCorrection`, `GET /attendance/overrides` (contract 1.63.0) | FR-ATT-018 | ✅ API; staff-app + admin-web: ☐ |
| Whole month on the staff app's attendance screen: `today` and `upcoming` (dates after today with working / weekly off / holiday / leave) on `GET /attendance/me/month` (contract 1.80.0) | FR-ATT-019 | ✅ API; staff-app ✅ |
| Secondary address: staff add once (offline, idempotent; concurrent add kept as a request), change/remove by request with reason and approval, office direct edit, history, inbox + notification (contract 1.65.0) | FR-CUS-025 | ✅ API (ADR-081); admin-web + staff-app: ☐ |
| Date-based customer status re-derived every 10 minutes until done for today (FR-CUS-026, owner report 2026-12-12) | ✅ 2026-12-12 integration test |
| Who promised from `promiseCycle.latest.maker`/`owner` (branch code); supersede across no-invoice promises; `GET /customers/{id}/promise-history` with collector and ERP employee per payment, per-month counters (contract 1.64.0) | FR-PRM-009 | ✅ API; admin-web: ◐ (FR-W-084); staff-app: ☐ |
| Admin hub counts `GET /admin/summary`; ETag/304 on dashboard, attendance days and reports; `Server-Timing` (contract 1.63.0) | FR-DSH-004, NFR-PERF-005 | ✅ API; staff-app: ☐ |
| Staff activity per day/month with drill-down (`GET /reports/staff-activity`, `/items`; ERP `/performance` gateway, cached with `erpFetchedAt`) (contract 1.62.0) | FR-REP-012 | ✅ API; staff-app + admin-web: ☐ |
| Assignments, areas, bulk assign | FR-ASG-* | ✅ API |
| Staff notified on new assignment (`customer.assigned` + sync nudge, 2026-12-09, contract 1.78.0) | FR-ASG-006 | ✅ API |
| Deactivated user / removed phone refused at the next request with `ACCOUNT_DISABLED` / `DEVICE_REVOKED`; removed phone needs approval again; money recorded in the disabled span held as `RECORDED_WHILE_DISABLED` (2026-12-09, contract 1.79.0) | FR-AUTH-011 | ✅ API (ADR-082); staff-app: sign-out with message, queue kept; admin-web: show the codes on login (optional) |
| Handovers incl. temporary cover | FR-HO-001..006 | ✅ API |
| Collections offline + idempotency + receipt blocks + ERP posting + conflicts | FR-COL-001..011, 013 | ✅ API |
| Cash on hand, limits, deposits, closing | FR-CASH-* | ✅ API |
| Visits + camera photos + media | FR-VIS-001..004, FR-VIS-006, FR-MED-001 | ✅ API (thumbnails pending); storage driver `db` for hosts without S3 (1.18.0, ADR-039); attendance sent before its photo, photo linked after (1.21.0, ADR-040); live map keeps rough indoor points and shows the work-in spot before the first point (1.22.0, ADR-041); outcome `runaway` / পলাতক (1.41.0); visit point with `fixAt`, customer pin and distance, off-duty points dropped (1.81.0, FR-VIS-007, ADR-083) |
| Notes, promises, reminders, nightly evaluation | FR-NOTE-001, FR-PRM-001..003 | ✅ API |
| Tags + suggestion + review | FR-TAG-* | ✅ API |
| Attendance + shifts + holidays + corrections | FR-ATT-001..007, FR-SET-002/003 | ✅ API (FR-ATT-007 geofence not built; leave FR-ATT-008 built early) |
| Sync push/pull/bootstrap + sync center | FR-SYNC-* | ✅ API (bootstrap snapshots customers plus today's working state: attendance day, visits, co-work sessions, open promises, pending pin proposals; later changes arrive by pull) |
| Notifications (FCM + center) | FR-NOT-001..004 | ✅ API (FCM HTTP v1 sender since 1.59.1, ADR-078, chosen when `FCM_PROJECT_ID` + `FCM_SERVICE_ACCOUNT_JSON` are set; health `push: fcm|log`; broadcasts FR-NOT-005 built early) |
| Inbox, dashboard, global search | FR-INB-001, FR-DSH-001, FR-SRCH-001 | ✅ API (inbox items for mock GPS / tracking stopped come with the location module; daily target is 0 until phase 3) |
| Pin corrections | FR-CUS-008 | ✅ API |
| Map pins: manager sets on the map, staff map pins, pinless customers applied at once (ADR-031, contract 1.11.0) | FR-CUS-011 | ✅ API |
| Office pin from the app applies at once (super admin / branch manager / anyone with `customer.location.approve` for the branch; mock map pin stays a proposal; added 2026-11-22, contract 1.39.0) | FR-CUS-020 | ✅ API (ADR-052); staff-app wording follows |
| Pin colour by payment state, invoice filters and invoice viewer data (ADR-035, contract 1.14.0) | FR-CUS-012, FR-CUS-013 | ✅ API; screens in admin-web |
| Staff see every customer of their branches, staff in several branches, branch on list rows (ADR-038, contract 1.19.0) | FR-CUS-015 | ✅ API |
| Phones from before branch-wide visibility reload once (resync floor); health shows the contract (ADR-038 addendum, contract 1.20.1) | FR-CUS-015, FR-SYNC-001 | ✅ API |
| Leave cancel and filters, holiday delete and branch filter, my shift, who read a notice, offline notice read, guarantor calls (ADR-032, contract 1.12.0) | FR-ATT-008, FR-SET-002/003, FR-NOT-005, FR-M-014 | ✅ API |
| Duty hours per branch with break windows, overtime, late absences, validated default shift (ADR-044, contract 1.25.0) | FR-ATT-010..012 | ✅ API |
| Collection board: verified money, every branch, month and all time, any role (ADR-045, contract 1.26.0) | FR-REP-007 | ✅ API |
| Cash in hand, collection by collection (contract 1.27.0) | FR-CASH-007 | ✅ API |
| Paid this month / not paid this month filter on the customer list and map (contract 1.29.0) | FR-CUS-019 | ✅ API; admin-web filter follows |
| Which collections a deposit covered; the promise behind every cash line (contract 1.30.0) | FR-CASH-008 | ✅ API; admin-web deposit drawer follows |
| Staff activity feed for admins: collections, visits, promises, pins, with a seen count (module `activity`, contract 1.28.0) | FR-ACT-001 | ✅ API |
| The office sees who voided/edited a collection; activity lines for withdraw, edit, deleted deposit (contract 1.33.0) | FR-COL-017, FR-ACT-001 | ✅ 2026-11-22 |
| Staff withdraw or correct their own cash collection until deposited; admin deletes a deposit; depositor notified; audited (contract 1.32.0) | FR-COL-016, FR-CASH-009 | ✅ API + admin-web; staff-app follows |
| Staff see who did what across the branch: names on visits, promises, collections, pins; branch fan-out and snapshot (contract 1.31.0) | FR-ACT-002 | ✅ API; staff-app follows |
| Extra phone numbers: add several at once, ERP / added marker, kept in FOS (ADR-042, contract 1.23.0) | FR-CUS-016 | ✅ API; screens in admin-web and staff-app follow; change a number: `PATCH /customers/{id}/phones/{number}` + sync `customer_phone_edit` ✅ 1.70.0 |
| This month on a customer (visited, paid, pending, promises) and invoice counts per row and per list (contract 1.24.0) | FR-CUS-017, FR-CUS-018 | ✅ API; screens in admin-web and staff-app follow |
| Devices binding/remote logout | FR-AUTH-006..008 | ✅ API |
| Login lock per account, not per office NAT; known device passes an IP lock; clear 423/403 bodies; idempotent device approve; `likelyReinstall` hint (contract 1.47.0, owner report 2026-11-24) | FR-AUTH-005, FR-AUTH-007 | ✅ API (ADR-064); staff-app and admin-web messages/badge follow |
| Role `area_manager`: every branch, catalog column, never user/role/password/flag/settings management (`neverFor`), not device-bound (contract 1.48.0, owner request 2026-11-24) | FR-USER-003 | ✅ API (ADR-065); admin-web user form, permissions matrix column and nav follow |
| Audit log `from` / `to` as Dhaka business dates (contract 1.48.0) | FR-AUD-003 | ✅ API; admin-web date pickers follow |
| Real ERP shape: plan = invoice, rolled lines, late fee, credit sales, ERP removals as reversed, warehouses, ERP employees picker, branch map point, real ERP posting rules (ADR-033, contract 1.13.0). Checked live against a sandbox copy of the ERP with the prototype API (1,441 customers, totals equal to the poisha) | FR-ERP-006, FR-BR-002 | ✅ API · ☐ ERP API installed in production (owner decision, erp-integration-spec v2 §8) |

**Acceptance (all must pass on staging with mock ERP, then with Laravel staging when available):**
1. J-1…J-8 and J-11, J-12 green (07-test-plan §5).
2. 50 collections recorded offline on a 2 GB Android 9 phone over a day sync with zero duplicates and zero loss; each shows `posted` or a visible conflict.
3. A conflict created by an office payment is visible to staff and manager within one sync cycle; resolution reaches the staff app.
4. Bad-customer suggestion matches a hand-calculated sample of 50 customers with varied plan lengths (3/5/6/12 months).
5. Cash position equals manual sum for 5 staff over 3 days.
6. Manager can run a full day (assign, handover, verify deposits, resolve conflicts) from a phone browser.
7. Pilot: 1 branch, 5 staff, 2 weeks, daily reconciliation report shows 0 unexplained mismatches.

## Phase 2 — Location (≈ 4–5 weeks)
| Item | FRs | Status |
|---|---|---|
| Spike: background location engine on 4 OEMs (Xiaomi, Samsung, Oppo/Realme, Vivo) | ADR-009 | ☐ |
| Duty-only adaptive tracking, filters, offline queue, heartbeat | FR-LOC-001..004, 010, 011 | ◐ server ✅ (ingest, duty check, filters, sampling config, heartbeat, tracking-stopped watchdog); app side in staff-app |
| Tracking that does not stop silently: device state events (`POST /location/state`, `states` on points), watchdog every 3 min with one incident per kind (inbox `tracking.lost` / `tracking.gps_off`, visible alert + data-only wake push to the phone), `GET /tracking/status`, `GET /tracking/gaps`, `AttendanceDay.gpsOffMin` / `silentMin`, `no_location` on promises and prospects, `tracking.requireLocationForActions` (owner request 2026-11-30, contract 1.58.0) | FR-LOC-014..018 | ✅ API (ADR-076) · ☐ staff-app: send state events (GPS/permission listeners, boot receiver, service start/stop, app-killed detection), handle `tracking.wake` (restart service) and `tracking.alert`, block actions without location per the setting, send `geo` on promises · ☐ admin-web: tracking status board, day gaps timeline, inbox types, attendance day columns, new settings |
| Live location while the app is closed: tracking token for the native service (`POST /location/tracking-token`, `Authorization: Tracking` on `/location/points`; owner report 2026-11-26, contract 1.49.0) | FR-LOC-013 | ✅ API (ADR-067); staff-app: issue/store/rotate the token, native service sends it |
| Bad-tag red border with a colour per reason in every list: `tag` summary (`state`, `severity`, `reasonCode`) on map pins and global-search customer hits (owner request 2026-11-26, contract 1.52.0) | FR-TAG-009 | ✅ API; admin-web and staff-app: border + colour per `reasonCode` on lists, pins and search |
| Phones already holding customers get `tag.reasonCode` once after deploy: tagged customers re-sent through the change feed (migration `customers/20261126-0002-refeed-tagged-customers`, no resync floor, owner request 2026-11-26) | FR-TAG-010 | ✅ API; staff-app: nothing to do (schema 20 stores it on the next pull) |
| Only the super admin uses the staff app on several phones; every other role is device-bound (`devices.multiDeviceRoles`, default `["super_admin"]`); logout ends only that phone's session and tracking token (owner request 2026-11-26, contract 1.51.0) | FR-AUTH-007 | ✅ API (ADR-069); admin-web: show the new setting; staff-app: no change needed |
| Mock-location detection | FR-LOC-005 | ◐ server ✅ (flag stored, inbox once per staff and day); detection itself in staff-app |
| Latest-location map, route history, stops | FR-LOC-006..008 | ✅ API (with visit/collection overlay, stop ↔ visit link, today's totals on the marker); screens in admin-web |
| Visit suggestion from dwell | FR-VIS-005 | ☐ |
| Retention TTL + daily summaries | FR-LOC-009, 012 | ✅ |
| Photos in Cloudinary (copied after upload, base store as fallback, signed 5-minute links); delete previous months' photos with a typed confirmation; delete one staff member's attendance photos of a day with a log (added 2026-11-22, contract 1.37.0) | FR-MED-002..004 | ✅ API (ADR-050; admin-web screens in admin-web) |
| Photos go to Cloudinary first: phone uploads pass through the API straight to Cloudinary, MongoDB as fallback, old S3 photos still readable (driver `cloudinary`, added 2026-11-22, contract 1.40.0) | FR-MED-005 | ✅ API (ADR-053; not yet tried against the real Cloudinary account) |
| Attendance survives a reinstall (today's events from `/attendance/me/today`); no photo at breaks by default; default shift 09:00–21:00 (added 2026-11-22, contract 1.36.0) | FR-ATT-001, FR-SET-003 | ✅ API |
| A collection goes to the ERP when it is deposited; one Deposit for everything in hand; deposits final (no verify, reject, delete); unlinked collectors posted by name (added 2026-11-22, contract 1.35.0) | FR-CASH-010 | ✅ API (ADR-049) |
| The office moves a map place from the staff app, also offline: sync mutation `place_edit` takes `location` for `place.manage` holders with the PATCH rules (added 2026-11-22, contract 1.43.0) | FR-PLC-003 | ✅ API (ADR-055); staff-app: offer the direct move to `place.manage` holders |
| Admin customer list: pages of 100/500/1000 and page jumps (`limit` ≤ 1000, `offset`), exact total, list projection and sort indexes (added 2026-11-23, contract 1.46.0) | FR-CUS-022 | ✅ API (ADR-062); admin-web: send `offset`, drop the cursor stitching |
| ERP sync with nobody logged in: delta sync every 2 min, GitHub schedule calls /api/cron, jobs catch up on missed slots inside a 40 s budget (added 2026-11-23, contract 1.45.0) | FR-ERP-009 | ✅ API (ADR-058); owner: set CRON_SECRET in Vercel and GitHub, optional pinger |
| ERP changes at once: signed ERP webhook (fetch + change feed + data-only `sync` push), `/changes` catch-up, scoped force sync + status, fresh customer and pull-to-refresh (added 2026-11-30, contract 1.56.0) | FR-ERP-010..012 | ✅ API (ADR-074) · ☐ ERP webhook + `/changes` (separate ERP session) · ☐ owner: `ERP_WEBHOOK_SECRET` in Vercel and the ERP · ☐ staff-app (`fresh=true`, `sync` push) · ☐ admin-web (status, scoped button) |
| Staff app photos upload again: `capturedAt` without an offset accepted (fixed 2026-11-23, contract 1.45.0) | FR-MED-006 | ✅ API; staff-app should send UTC |
| Management dashboard: one call with ranges, series, splits, top staff, now-figures, links to the lists (added 2026-11-23, contract 1.45.0) | FR-DSH-002 | ✅ API; admin-web home page to build |
| Date filters on inbox and activity; visit rows with Dhaka date and time (added 2026-11-23, contract 1.45.0) | FR-FLT-001 | ✅ API |
| Promise follow-ups: linked chain, broken-without-follow-up filter and inbox alert, office promises audited (added 2026-11-23, contract 1.45.0) | FR-PRM-006 | ✅ API (ADR-059); staff-app and admin-web screens to build |
| Customer promise cycle, "promise broken" list (filter, map, search, dashboard, sync), promise history, grace 0 (added 2026-11-30, contract 1.54.0) | FR-PRM-007 | ✅ API (ADR-072); staff-app + admin-web: broken list, row marker per 05-api-contract §3.9p, history page |
| Possible customers (module `prospects`): offline capture, office list/edit/convert/re-open (added 2026-11-23, contract 1.45.0) | FR-PRO-001..003 | ✅ API (ADR-061, flag `module.prospects` off until the owner switches it on) |
| Requests / tickets (module `requests`): staff → area manager / super admin queues, forward, assign, comment, resolve, reopen, close; append-only timeline; offline create and comment; notifications, inbox, dashboard counts (added 2026-11-24, contract 1.48.0) | FR-REQ-001..006 | ✅ API (ADR-066, flag `module.requests` off until the owner switches it on); staff-app and admin-web screens follow |
| Small and big late: `lateKind`, `halfDay` per day, month deductions (3 small = 1 day, big = 0.5), own month for the staff app, dashboard half days (added 2026-11-30, contract 1.55.0) | FR-ATT-015 | ✅ API (ADR-073); staff-app: show late kind / half day on today and `GET /attendance/me/month`; admin-web: day rows, summary columns, settings, dashboard half days |
| Why attendance has no location / photo: event `source`, `geoUnavailableReason`, `selfieState`, `receivedAt`, `appVersion`; `selfiePending` with stuck-upload alert; per-user device health (added 2026-11-30, contract 1.57.0) | FR-ATT-016 | ✅ API (ADR-075); staff-app: send `selfiePending`, `deviceState` on push (and pull query), keep X-Client; admin-web: day drawer reasons, stuck badge, device health panel |
| GPS and pin quality: accuracy-aware `pinCheck` on visits and collections, fake GPS not counted as travel, far map pins reviewed (`customer.pin_far`, optional `customers.mapPinAutoApplyMaxDistanceM`), approximate-location flag, ingest `retry` hint (added 2026-12-13, contract 1.96.0) | FR-VIS-008, FR-CUS-027, FR-LOC-019 | ✅ API (ADR-086; ADR-087 pending owner); staff-app: send `precise`, re-send `retry` points, show `pinCheck`; admin-web: show `pinCheck`, `customer.pin_far` inbox items, `precise` on tracking status |
| API audit 2026-12-13, items 1–9: nearest-first nearby, cut-off-safe promise job, keyset conflict queue, literal audit filter, 400 for bad cursors, list-order indexes, photo-delete timeouts, list truncation headers, map `truncated` (contract 1.102.0) | NFR | ✅ API; item 10 (audit chain) waits for the owner (ADR-089, OD-44); admin-web: read `X-Next-Cursor` on /assignments, /devices, /handovers and show `truncated` on the map |
| Day timeline `GET /staff/{id}/day`; offline map rules in `MapConfig.offline` (added 2026-12-13, contract 1.101.0) | FR-LOC-020, FR-SET-005 | ✅ API; admin-web: staff day page; staff-app: follow `downloadUrl` / `maxTiles` / rate / `refreshDays` when saving maps |
| Conflict `resolutionHint` / `notifiedAt`; leave `overlapsWith[]` and `takenDaysThisYear` for approvers (added 2026-12-13, contract 1.100.0) | FR-SYNC-007, FR-ATT-020 | ✅ API; staff-app: translate the hint codes, show overlaps to approvers; balance waits for OD-43 |
| Team payroll in one call `GET /hr/payroll` (added 2026-12-13, contract 1.99.0); team performance was already one call (`GET /hr/performance`, 1.62.0) | FR-HR-013 | ✅ API; admin-web: payroll page reads one call per month |
| Collections list totals by ERP stage `totalsByStage` (added 2026-12-13, contract 1.98.0) | FR-COL-018 | ✅ API; admin-web: show posted / waiting / problem above the list |
| Collections list `?stage=posted\|waiting\|problem` (same rows `totalsByStage` counts), `status` as a comma list (added 2026-12-13, contract 1.103.0) | FR-COL-018 | ✅ API; admin-web: stage tabs above the list |
| Owner chooses the map service per client (`map.providers`, secret `map.keys`, `map.offline`), `GET /maps/config` with OSM fallback, `POST /maps/test-key`; sensitive settings hidden in the audit log (added 2026-12-13, contract 1.95.0) | FR-SET-005 | ✅ API (ADR-085); admin-web + staff-app: draw `provider`, fall back to `fallback` |
| Read one broadcast `GET /broadcasts/{id}`; broadcasts in the phone bootstrap (last 60 days) (contract 1.93.0) | FR-NOT-005 | ✅ API |
| `GET /visits/{id}` and `GET /promises/{id}` answer the list-row shape (contract 1.92.0) | — | ✅ API |
| Server-changed attendance days (finalize, approved leave, holidays) reach the phone; `exempt` on my month (contract 1.94.0) | — | ✅ API |
| Jobs health `GET /system/jobs` (1.88.0); inbox alert `system.scheduler_stale` when jobs stop for 20 minutes (1.89.0) | FR-SYS-001, FR-SYS-002 | ✅ API; admin-web: System page |
| Money of the day per branch and collector `GET /reports/money-day` (1.90.0); stuck items `GET /reports/stuck-items` (1.91.0) | FR-REP-013, FR-REP-014 | ✅ API |
| Refresh rotation atomic with a 60 s grace and `REFRESH_RACE` (1.86.0); failed pushes retried through the outbox, broadcast `clientId` (1.87.0) | FR-AUTH-002, FR-NOT-001/005 | ✅ API |
| Address suggestions at a pin through Barikoi, key server-side, cached (added 2026-12-13, contract 1.97.0) | FR-SET-006 | ✅ API (ADR-088); staff-app / admin-web: call `GET /geocode/reverse` after a pin is placed, hide when `available: false` |
| No attendance for the super admin: `attendance.exempt`, `attendanceRequired` (added 2026-11-23, contract 1.45.0) | FR-ATT-014 | ✅ API (ADR-060); staff-app hides attendance when false |
| ERP pull finishes: progress saved per page, budget per customer, unreadable rows skipped and reported, failed branches counted; `pnpm coverage:report` (fixed 2026-11-23, contract 1.44.0) | FR-ERP-002, FR-ERP-007, FR-ERP-008 | ✅ API (ADR-056; setting `erp.customerScope` default `all`, cash invoices shown never due, ADR-057; empty JSON body accepted, the app's reload works); owner: run "Sync from ERP" until `partial` is false, then `pnpm coverage:report` |
| Who did this month's work: `activity.visitedBy` / `paidBy` / `promisedBy`, `openPromise.createdByName` on list rows (added 2026-11-23, contract 1.44.0) | FR-CUS-021 | ✅ API; staff-app: show the names on customer details and the home list |
| Map places are shared by every branch: no branch needed to add one, everyone sees all places, `place.manage` works on any place, move requests go to every `place.manage` holder (added 2026-11-22, contract 1.42.0) | FR-PLC-001..005 | ✅ API (ADR-054); clients: drop the branch picker, expect other branches' places |
| Map places: text markers with an icon and note that any staff member adds at once; own places edited; move requests approved by the office; office list, move, delete; offline sync (module `places`, flag off by default, added 2026-11-22, contract 1.38.0) | FR-PLC-001..006 | ✅ API (ADR-051); admin-web and staff-app screens follow |
| Co-work: invitees are told when a request is cancelled (`cowork.cancelled`, added 2026-11-22, contract 1.37.1) | FR-CW-007 | ✅ API |
| Co-work: a request is cancelled when the asker leaves and nobody is working; the office ends a session with a reason (added 2026-11-22, contract 1.34.0) | FR-CW-006 | ✅ API (ADR-048) |
| Co-work: requests, joint visits, manager view, single / co-work statistics with credit weight (added 2026-11-16) | FR-CW-001..005 | ✅ API (ADR-029); screens in staff-app and admin-web |
| Staff tasks: admin gives a task with a note, staff resolve request, admin verifies (added 2026-11-18) | FR-TASK-001..005 | ✅ API (contract 1.20.0, ADR-037, flag `module.tasks`); screens in admin-web and staff-app |

**Acceptance:** 9-hour duty day on a mid-range phone uses ≤ 12 % battery for tracking (bike + walking mix); no points outside duty; ≥ 90 % of 5-minute customer stops detected and matched; mock GPS app is flagged within one batch; route history renders a day in < 2 s on admin.

## Phase 3 — Reports (≈ 3 weeks)
| Item | FRs | Status |
|---|---|---|
| daily_metrics + overdue_snapshots jobs | FR-REP-001/002 | ◐ overdue snapshots ✅; daily_metrics not needed yet (ADR-028, reports aggregate live) |
| Staff performance (daily/monthly), branch trends, promise fulfilment | FR-REP-001/002, FR-PRM-004 | ✅ |
| Exports CSV/XLSX/PDF (Bangla) | FR-REP-003/004 | ✅ CSV + XLSX + PDF (async, 7 days, signed link, audited, bn/en headers; PDF shaped with HarfBuzz and embedded Noto fonts, ADR-030); data-quality export added |
| Reconciliation report, data-quality report, targets, leaderboard | FR-COL-014/015, FR-CUS-009, FR-REP-005 | ✅ API (contract 1.10.0, owner approval 2026-11-17): reconciliation; daily targets with branch defaults and history; target achievement in performance and dashboard; leaderboard (staff view behind a setting); own performance for the app; data-quality summary, items and export. Screens in admin-web and staff-app |

**Acceptance:** report numbers equal raw-query numbers for a sampled month; Bangla PDF renders conjuncts correctly; export of 10k rows < 60 s.

## Phase 4 — Premium & hardening (as approved)
SMS receipts (FR-COL-012), broadcasts (FR-NOT-005), leave (FR-ATT-008), staff-initiated handover (FR-HO-007), manager digest (FR-REP-006), offline map packs, Bluetooth printing, payment verification module, ASVS L2 review, performance tuning to 200 staff.

**2026-11-18 (contract 1.17.0):** delete a map pin (FR-CUS-014) and the "Sync from ERP" button (FR-ERP-007) are done in the API, ADR-036; admin-web screens follow in its own PR.

**Test hosting:** Vercel serverless test deployment ready (ADR-034, README "Test deployment on Vercel"); production host still OD-08.

**Go-live checklist (before any production branch):** ASVS L2 review done · restore drill passed · secrets rotated from staging · Atlas IP list = API egress only · privacy notice approved by counsel · staff trained (Bangla quick guide) · rollback plan (flags OFF) rehearsed.

**2026-12-04 (contract 1.66.0):** Ashar Alo (microfinance) MF-1: A1 core refactor merged (1.65.1, token audience, store parameters, core/push, shared/domain); A2 contract published (139 `/mf/*` operations, 118 `Mf*` schemas); A3 module skeleton next. CLAUDE.md rule 11 updated (ADR-MF-015).

**2026-12-04:** Ashar Alo A3 module skeleton (identity, RBAC, branches, users, settings, flags, devices, audit chain, isolation suite) implemented; flag OFF on every environment until the owner turns it on in staging.

**2026-12-04:** Ashar Alo A4 (customers and loans) implemented behind `mf.module.customers`; MF-2 acceptance 1–4 covered by integration tests.

**2026-12-05 (contract 1.77.0):** Ashar Alo samity (cluster) per branch: samities API, staff `samityIds`, member `samityId`, samity-limited scope across members, loans, collections, promises, visits, pins, reports and sync (FR-MF-230).

**2026-12-09 (contract 1.81.0):** every visit carries where it was recorded: point with `fixAt`, the customer pin and the distance; a point taken off duty is dropped with reason `off_duty`, the visit kept (FR-VIS-007, ADR-083).
