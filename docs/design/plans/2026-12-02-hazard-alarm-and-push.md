# Hazard Alarm Sound and Web Push Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ring an alarm in an open GeoAlert tab for live hazard alerts (and a calm chime for all-clears and withdrawals), and deliver the same events by free Web Push when the site is closed.

**Architecture:** The server marks which notifications ring (`Notification.alarm`) and writes a `push_message` row in the same transaction as each alert. A thread sends it after the commit, and the cron path retries it. An app-level React `AlarmProvider` owns the sounds, the "already rang" memory and the banner. The two bells feed it events from their existing polling. A push-only service worker shows pushes and tells open tabs to ring.

**Tech Stack:** Django 5.2 + DRF + PostGIS (`ArrayField`), `pywebpush` 2.x; React 18 (CRA 5, jest), Web Audio, Push API, BroadcastChannel, Web Locks.

**Spec:** `docs/design/specs/2026-12-02-hazard-alarm-and-push-design.md`. Read it first: section numbers below refer to it.

## Global Constraints

- **Never commit** (repo rule). A task ends when its tests pass. Leave everything uncommitted.
- **Never touch the shared database:**
  - Migrations are written and tested here, but applying them to the shared database waits for the user's yes and a backup (spec §9).
  - Never create hazards or alerts with the local `backend/.env`: it points at the LIVE database.
- **Backend tests run on a database named `test_geoalert_alarm_push`.**
  - Once, create `%TEMP%\geoalert_alarm_test\alarm_test_settings.py` containing:
    `from config.settings.development import *` and
    `DATABASES["default"]["TEST"] = {"NAME": "test_geoalert_alarm_push"}`.
  - Run from `backend/` in PowerShell:
    `$env:PYTHONPATH="$env:TEMP\geoalert_alarm_test"; $env:DJANGO_SETTINGS_MODULE="alarm_test_settings"; .\venv\Scripts\python.exe manage.py test <labels> --noinput *> $env:TEMP\geoalert_alarm_test\last.log; Get-Content $env:TEMP\geoalert_alarm_test\last.log -Tail 40`
  - Keep whole logs; never filter out tracebacks.
- **Frontend tests:** from `frontend/`: `$env:CI="true"; npx react-scripts test --watchAll=false <path>`.
- **Keep both bells and everything they do now.** Every existing test in `ResidentAlertBell.test.js`, `PublicNavbar.test.js`, `AuthContext.test.js` and the backend suite must still pass unchanged.
- **Alarm keys** are exactly `<zone id>:<Red|Orange|Green>` or `<zone id>:clear`.
- **Severity order** for "loudest": `Red > Orange > Green > clear`.
- **Timings:**
  - freshness window after a page load: 30 min
  - a held ring plays if under 2 min old
  - Extreme siren cap: 60 s; Moderate alarm about 5 s
  - hidden-tab poll: 60 s; visible poll: 30 s (unchanged)
  - rang memory pruned after 3 days
- **Push sending:**
  - 8 parallel, 10 s timeout, TTL 12 h
  - Urgency `high` for Red and Orange, `normal` otherwise
  - delete on 404 or 410, and after 20 consecutive failures
- **Push retry:** after 2 min unsent; at most 5 attempts; gives up after 6 h.
- **Push service host allowlist:** `fcm.googleapis.com`, `*.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com`. https only, no IP addresses, endpoint at most 1000 characters.
- **Logs:** never log push keys or full endpoints, only the endpoint's host.
- **No personal data for residents.** A subscription stores only the endpoint, keys and picks.
- **VAPID subject** defaults to the site's https URL, never an email.

## Review Focus

1. **The first tap after a reload lands on the bell button while an Extreme ring is held.** Opening the bell counts as seeing it: no sound at all, not a blip. *Test in Task 11.*
2. **localStorage is blocked** (private window, blocked site data). The alert still rings once per page session, not on every poll, using an in-memory fallback. *Test in Task 9.*
3. **The same alert arrives through a push message and then the next poll.** One ring, since they share the key. *Test in Task 11.*
4. **A zone with no known barangay** (empty `barangay_ids`). It reaches every resident, both in-page and by push, as "Talisay City" does in the text. *Tests in Tasks 5 and 10.*
5. **The device clock is wrong by more than 30 minutes.** An alert arriving while the page is open still rings. The 30-minute window applies only to the first data a page session loads. *Test in Task 10.*

---

### Task 1: Notifications that ring carry an alarm marker

**Files:**
- Modify: `backend/apps/notifications/models.py` (field, constants, `alarm_key`)
- Create: `backend/apps/notifications/migrations/0004_notification_alarm.py` (makemigrations)
- Modify: `backend/apps/notifications/serializers.py` (`alarm` field)
- Modify: `backend/apps/hazards/alerts.py` (`notify(..., alarm='')`, `issue_alert`, `all_clear`)
- Modify: `backend/apps/hazards/views.py` (the reshape "now covers" notify, about line 357; the retract `bulk_create`, about line 515)
- Modify: `backend/apps/reports/decide_views.py` (the attach "now covers" notify, about line 230)
- Test: `backend/tests/test_notification_alarm.py`

**Interfaces:**
- Produces:
  - `Notification.alarm` is a CharField(max_length=10, blank=True, default='', db_column='notf_alarm'), with choices `''`, `'Red'`, `'Orange'`, `'Green'`, `'clear'`.
  - `Notification.CLEAR = 'clear'`.
  - `alarm_key(zone_id, sound: str) -> str` in `apps/notifications/models.py` returns `f'{zone_id}:{sound}'`.
  - `notify(users, content, zone=None, category=Notification.HAZARD, alarm='')`.
  - The serializer field `alarm` is `None` or `{'sound': str, 'key': str, 'type': str | None}`. `type` is the zone's hazard type name. The zone is `hazard_alert.hazard_zone` when there is an alert, else `hazard_zone`. It is `None` when `alarm` is blank or there is no zone.

- [ ] **Step 1: Write the failing tests** in `tests/test_notification_alarm.py`, using `FireSetupMixin` and `TestCase`. Use the `force_authenticate` + `as_view()` request style of `tests/test_fire_decide_view.py`.
  - `test_an_alert_rings_at_its_zone_severity`: `issue_alert(self.zone(self.near), issued_by=self.officer)`. Every Notification has `alarm == 'Orange'`, and the serialized `alarm == {'sound': 'Orange', 'key': f'{zone.id}:Orange', 'type': 'Fire'}`.
  - `test_all_clear_rings_clear`: after `issue_alert`, call `all_clear(zone, self.officer)`. The ALL CLEAR rows have `alarm == 'clear'` and key `f'{zone.id}:clear'`.
  - `test_withdrawing_a_live_zone_rings_clear`: `issue_alert`, then POST `HazardZoneRetractView` as `self.officer` with `{'reason': 'Published in error'}` on a non-fire zone (`hazard_type=self.flood` is BFP's, so make a `Landslide` type). The `WITHDRAWN` rows have `alarm == 'clear'`.
  - `test_reshape_now_covers_rings_at_severity`: zone at `severity='Orange'`, `hazard_type` = Landslide. PATCH `HazardZoneDetailView` as the officer with `{'geometry': json.loads(MultiPolygon(box(-400, -400, 1400, 400), srid=4326).geojson)}`. `self.neighbour`'s new notice has `alarm == 'Orange'`.
  - `test_attach_now_covers_rings_at_severity`: mirror `test_fire_decide_view.py`'s attach setup, deciding as a BFP account (`self.firefighter()`) as that file does, with a live fire zone at `self.near` and a fire report at `self.far` (`action='attach'`). `self.neighbour`'s "now covers" notice has `alarm == zone.severity`.
  - `test_other_notices_stay_silent`:
    - `request_raise(zone, self.officer)` leaves rows with `alarm == ''`.
    - `notify([self.reporter], 'REMINDER: ...', zone)` leaves `alarm == ''`.
    - The serialized `alarm` is `None` for both.
  - `test_old_rows_never_ring`: a Notification created without `alarm` serializes `alarm` as `None`.

- [ ] **Step 2: Run them and see them fail.** Labels: `tests.test_notification_alarm`. Expected: they fail with an unexpected keyword or a missing attribute `alarm`.

- [ ] **Step 3: Implement.**
  - Add the field, then run `python manage.py makemigrations notifications --name notification_alarm`.
  - `issue_alert` sets `alarm=zone.severity` on each row.
  - `all_clear` passes `alarm=Notification.CLEAR`.
  - The retract `bulk_create` sets `alarm=Notification.CLEAR`.
  - Both "now covers" notifies pass `alarm=zone.severity`.

- [ ] **Step 4: Run them and see them pass,** plus `tests.test_notification_category tests.test_fire_decide_view tests.test_bfp_role`. Expected: OK.

---

### Task 2: A Low-to-Moderate raise sends a full alert

**Files:**
- Modify: `backend/apps/reports/decide_views.py:254-257` (the `else:` branch of the raise in `_attach`)
- Test: `backend/tests/test_fire_decide_view.py` (add to `FireDecideViewTests`)

**Interfaces:**
- Consumes: `issue_alert(zone, issued_by, manual_ids=None, suffix='')` (unchanged signature).
- Produces: the branch now calls `issue_alert(zone, user, suffix=' Raised to Moderate.')` after `zone.save()`, when `report_level == 'Orange'`. The level wording comes from `SEVERITY_LABEL[report_level]`.

- [ ] **Step 1: Write the failing test** `test_attach_raising_low_to_moderate_sends_an_alert`:
  - Use a flood. Give `self.near` 3 flood history records, as `test_a_flood_is_pushed_at_its_flood_history_level` does, so a flood report there comes out `'Orange'`. Set up a live flood zone at `self.near` with `severity='Green'` and a flood report at `self.near`.
  - Attach it.
  - Assert `zone.severity == 'Orange'`.
  - Assert one new `HazardAlert` for the zone with `severity == 'Orange'`.
  - Assert the recipients' new notifications contain `'Raised to Moderate.'` and have `alarm == 'Orange'`.

- [ ] **Step 2: Run it and see it fail.** Label: `tests.test_fire_decide_view`. Expected: no HazardAlert found.

- [ ] **Step 3: Implement** the one-line change described under Produces.

- [ ] **Step 4: Run it and see it pass,** with the whole `tests.test_fire_decide_view`.

---

### Task 3: The public feed tells residents enough to match and to hear all-clears

**Files:**
- Modify: `backend/apps/hazards/serializers.py` (`HazardZoneGeoSerializer`)
- Modify: `backend/apps/hazards/views.py` (annotate `latest_alert_at` in `HazardZoneListView`; add `HazardZoneEndedView`)
- Modify: `backend/apps/hazards/urls.py` (add `path('ended/', ...)` before `<uuid:pk>/`)
- Modify: `frontend/src/api/hazardsApi.js` (`ended(since)`)
- Test: `backend/tests/test_resident_feed.py`

**Interfaces:**
- Produces, in the feed properties:
  - `barangay_ids: int[]` and `barangay_names: str[]`, from `affected_barangays(obj)`, computed once per object.
  - `hazard_type_id: int | None`.
  - `alerted_at: ISO | None`, from the latest `HazardAlert.created_at`. Use the annotation when present (`Max('hazardalert__created_at')`), else query.
- Produces, `GET /api/hazards/ended/?since=<ISO>`:
  - Public (`AllowAny`).
  - `since` is clamped to at most 48 h ago, and defaults to 48 h ago.
  - Returns `{'results': [{'id', 'type', 'hazard_type_id', 'severity', 'barangay_ids', 'barangay_names', 'outcome', 'ended_at'}]}`.
  - `outcome` is `'resolved'` for Resolved or Archived, using `resolved_at`, and `'withdrawn'` for Retracted, using `retracted_at`.
  - Only zones that have at least one `HazardAlert`.
  - No `retraction_reason` anywhere.
- Produces, `hazardsApi.ended(since: string) -> Promise<{results: [...]}>`, sent as a `BACKGROUND` request.

- [ ] **Step 1: Write the failing tests** in `tests/test_resident_feed.py` (FireSetupMixin):
  - `test_feed_lists_every_affected_barangay_and_when_it_was_alerted`:
    - A zone with geometry `box(-400, -400, 1400, 400)` (both barangays), alerted via `issue_alert`.
    - The public list feature has `barangay_ids == [home.id, next.id]` (sorted), `barangay_names` matching, `hazard_type_id == fire.id`, and `alerted_at` set.
    - The old properties (`barangay_name`, `severity`, `activated_at`, `pins`) are still present.
  - `test_ended_reports_resolved_and_withdrawn_without_reasons`:
    - One alerted zone set to `Resolved` with `resolved_at` now, and one alerted zone `Retracted` with reason `'secret'`.
    - Outcomes are `{'resolved', 'withdrawn'}`, and `'secret'` is not in the response text.
  - `test_ended_leaves_out_zones_that_were_never_public`: a `Retracted` zone with no HazardAlert is absent.
  - `test_ended_looks_back_at_most_48_hours`: a zone resolved 3 days ago is absent even with `since` 5 days ago.
  - `test_ended_is_public`: an anonymous GET returns 200.

- [ ] **Step 2: Run them and see them fail.** Label: `tests.test_resident_feed`.

- [ ] **Step 3: Implement** as in Produces. Add `hazard_type_id`, `barangay_ids`, `barangay_names` and `alerted_at` to `Meta.fields`.

- [ ] **Step 4: Run them and see them pass,** plus `tests.test_map_version tests.test_barangay_listing tests.test_hazard_geometry`.

---

### Task 4: The push app, its tables, and the keys

**Files:**
- Create: `backend/apps/push/__init__.py`, `apps.py` (`label = 'push'`), `models.py`, `migrations/0001_initial.py` (makemigrations), `config.py`, `management/__init__.py`, `management/commands/__init__.py`, `management/commands/make_vapid_keys.py`
- Modify: `backend/config/settings/base.py` (add `'apps.push'` to `LOCAL_APPS`; add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` and `PUSH_SEND_INLINE`, all from env)
- Modify: `backend/requirements/base.txt` (`pywebpush==2.5.0`, with a comment on what it's for)
- Modify: `backend/.env.example` (the three VAPID names, empty)
- Test: `backend/tests/test_push_setup.py`

**Interfaces:**
- Produces, the models (fields as in spec §4, tables `push_subscription` and `push_message`):
  - `PushSubscription`: `endpoint` (TextField, unique), `p256dh`, `auth`, `user` (FK to User, null, CASCADE, related_name='push_subscriptions'), `barangay_ids` (ArrayField(IntegerField), default list), `all_city` (bool), `hazard_type_ids` (ArrayField, default list), `failures` (int, 0), `created_at`, `updated_at`, `last_sent_at` (null).
  - `PushMessage`: `kind` (choices `alert`, `clear`, `test`), `hazard_zone` (FK, null, SET_NULL), `hazard_alert` (FK, null, SET_NULL), `payload` (JSONField), `user_ids` (JSONField, default list), `barangay_ids` (ArrayField, default list), `hazard_type_id` (int, null), `subscription` (FK PushSubscription, null, CASCADE), `created_at`, `claimed_at`, `sent_at` (null), `attempts`, `delivered`, `failed`, `removed` (int, 0), `last_error` (text, blank).
- Produces, in `apps/push/config.py`:
  - `push_enabled() -> bool`: both VAPID keys are non-empty.
  - `vapid_subject() -> str`: `settings.VAPID_SUBJECT` or `settings.SITE_URL`, whichever exists. Check which site URL setting base.py already has, and use it.
- Produces: `manage.py make_vapid_keys` prints `VAPID_PUBLIC_KEY=<urlsafe b64 raw public key>` and `VAPID_PRIVATE_KEY=<urlsafe b64 raw private key>`, using `py_vapid`. It writes no files.
- `settings.PUSH_SEND_INLINE` (bool, default False): when True, sending runs inline instead of in a thread. The test settings set it.

- [ ] **Step 1: Write the failing tests** in `tests/test_push_setup.py`:
  - `test_push_is_off_without_keys`: with `override_settings(VAPID_PUBLIC_KEY='', VAPID_PRIVATE_KEY='')`, `push_enabled()` is False.
  - `test_make_vapid_keys_prints_a_usable_pair`: run `call_command('make_vapid_keys', stdout=out)`. Both lines are present, and the public key decodes to 65 bytes starting with `0x04`.
  - `test_a_subscription_endpoint_is_unique`: two creates with the same endpoint raise `IntegrityError`.

- [ ] **Step 2: Run them and see them fail.** Label: `tests.test_push_setup`.

- [ ] **Step 3: Implement.** Install with `.\venv\Scripts\pip install pywebpush==2.5.0`, then run `makemigrations push`.

- [ ] **Step 4: Run them and see them pass.** Then, from `backend/`, run `python manage.py makemigrations --check --dry-run`. Expected: "No changes detected".

---

### Task 5: Queue a push in the alert's transaction and send it after commit

**Files:**
- Create: `backend/apps/push/outbox.py`
- Test: `backend/tests/test_push_outbox.py`

**Interfaces:**
- Consumes: the Task 4 models, `push_enabled()`, `vapid_subject()` and `settings.PUSH_SEND_INLINE`.
- Produces:
  - `queue_push(kind: str, payload: dict, *, zone=None, alert=None, staff_users=(), barangays=(), hazard_type=None, subscription=None) -> PushMessage | None`
    - Returns None and does nothing when push is off.
    - Writes the row inside `transaction.atomic()` (a savepoint) and catches `DatabaseError`: log it, return None.
    - Stores `user_ids = [str(u.id) for u in staff_users]` and `barangay_ids = [b.id for b in barangays]`.
    - Registers `transaction.on_commit(lambda: start_sending(msg.id))`.
  - `start_sending(message_id) -> None`: runs `send_message` inline if `PUSH_SEND_INLINE`, else in a daemon `threading.Thread`.
  - `send_message(message_id) -> None`: the claim, targets, send and results of spec §4, steps 1–5.
    - It refreshes `claimed_at` after each batch.
    - It catches every exception and logs it on `logging.getLogger('apps.push')`.
    - In the thread path, it calls `django.db.connection.close()` at the end.
  - `targets(message) -> QuerySet[PushSubscription]`:
    - Staff: `user_id__in=message.user_ids`, `user__is_active=True`.
    - Residents: `user__isnull=True`, plus a barangay match and a type match.
      - The barangay match is `Q(all_city=True) | Q(barangay_ids__overlap=message.barangay_ids)`. When `message.barangay_ids` is empty, every resident subscription matches (Review Focus 4).
      - The type match is `Q(hazard_type_ids=[]) | Q(hazard_type_ids__contains=[message.hazard_type_id])`.
    - Test: only `message.subscription`.
  - `send_one(subscription, message) -> str`: returns `'delivered'`, `'removed'` or `'failed'`. It calls `pywebpush.webpush(subscription_info=..., data=json.dumps(payload), vapid_private_key=settings.VAPID_PRIVATE_KEY, vapid_claims={'sub': vapid_subject()}, ttl=43200, headers={'Urgency': ...}, timeout=10)`.
  - Constants in `outbox.py`: `RETRY_AFTER = timedelta(minutes=2)`, `MAX_ATTEMPTS = 5`, `GIVE_UP_AFTER = timedelta(hours=6)`, `MAX_FAILURES = 20`, `PARALLEL = 8`.

- [ ] **Step 1: Write the failing tests** in `tests/test_push_outbox.py`:
  - Use FireSetupMixin and TestCase, with `override_settings(VAPID_PUBLIC_KEY='pub', VAPID_PRIVATE_KEY='priv', PUSH_SEND_INLINE=True)`.
  - Patch `apps.push.outbox.webpush`.
  - Helpers: `resident(barangays=(), all_city=False, types=())` and `staff(user)`, which create subscriptions on `https://fcm.googleapis.com/fcm/send/<n>`.
  - Tests:
    - `test_nothing_is_sent_before_commit`: inside `self.captureOnCommitCallbacks() as callbacks:`, `queue_push('alert', {...}, staff_users=[self.reporter])` with a staff subscription. `webpush` is not called until the callbacks run, then it is called once.
    - `test_a_rolled_back_alert_queues_nothing`: queue inside `transaction.atomic()`, then raise. No PushMessage, no send.
    - `test_a_broken_push_table_never_breaks_the_alert`: patch `PushMessage.objects.create` to raise `DatabaseError`. `queue_push` returns None, the outer atomic block still commits a Notification created next to it, and `assertLogs('apps.push', 'ERROR')`.
    - `test_push_off_queues_nothing`: with empty keys, it returns None and creates no row.
    - `test_staff_get_it_by_account_and_only_while_active`: a deactivated user's subscription isn't sent to.
    - `test_residents_get_it_by_barangay_all_city_and_type`: the subscriptions are `[home]`, `[next]`, `all_city`, `[home]` + types `[flood]`. A fire message for `[home]` reaches the first and third only.
    - `test_staff_and_resident_targeting_never_cross`: a staff subscription with `barangay_ids=[home]` isn't reached by a resident-targeted message.
    - `test_a_zone_with_no_known_barangay_reaches_every_resident`: `barangay_ids=[]` reaches `[home]`, `[next]` and `all_city`.
    - `test_results_are_counted_and_dead_subscriptions_removed`:
      - `webpush` succeeds once, raises `WebPushException` with `response.status_code=410` once, and with 500 once.
      - The message has `delivered=1, removed=1, failed=1` and `sent_at` set.
      - The 410 subscription is deleted; the 500 one has `failures == 1`.
      - The logs contain the host `fcm.googleapis.com`, but neither the full endpoint nor `p256dh`.
    - `test_twenty_failures_delete_a_subscription`: with `failures=19`, a 500 deletes it.
    - `test_a_claimed_message_is_not_sent_twice`: set `claimed_at = now` on an unsent row; `send_message` sends nothing and `attempts` stays the same.

- [ ] **Step 2: Run them and see them fail.** Label: `tests.test_push_outbox`.

- [ ] **Step 3: Implement** `outbox.py` per Produces. The claim is one `UPDATE … WHERE id=%s AND sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < now - RETRY_AFTER)`, done with `PushMessage.objects.filter(...).update(claimed_at=now, attempts=F('attempts') + 1)`. It returns the count.

- [ ] **Step 4: Run them and see them pass.**

---

### Task 6: Retry unsent pushes from the cron path

**Files:**
- Modify: `backend/apps/push/outbox.py` (`retry_unsent_pushes`)
- Modify: `backend/apps/hazards/alerts.py` (`release_overdue_quietly` calls it, inside its own try/except)
- Test: `backend/tests/test_push_outbox.py` (a new class `RetryTests`)

**Interfaces:**
- Produces: `retry_unsent_pushes(now=None) -> int`.
  - It starts `start_sending` for rows with `sent_at` null, `created_at <= now - RETRY_AFTER`, `created_at > now - GIVE_UP_AFTER` and `attempts < MAX_ATTEMPTS`.
  - It logs one ERROR per row past `GIVE_UP_AFTER` or `MAX_ATTEMPTS`, and marks those rows `sent_at=now` with `last_error='gave up'` so they stop being looked at.
  - It returns how many sends it started.

- [ ] **Step 1: Write the failing tests:**
  - `test_an_unsent_message_is_retried_after_two_minutes`: a row from 3 min ago is sent (patched `webpush` is called); one from 1 min ago is not.
  - `test_retries_give_up_after_five_attempts_or_six_hours`: a row with `attempts=5`, and a row from 7 h ago. Neither is sent; both get `last_error == 'gave up'`, with ERROR logs.
  - `test_the_map_request_runs_the_retry`: with `retry_unsent_pushes` patched, `release_overdue_quietly()` calls it once. When it raises, `release_overdue_quietly()` still returns normally.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass,** plus `tests.test_alert_jobs`.

---

### Task 7: Every ringing event queues its push

**Files:**
- Create: `backend/apps/push/payloads.py`
- Modify: `backend/apps/hazards/alerts.py` (`issue_alert`, `all_clear`)
- Modify: `backend/apps/hazards/views.py` (reshape "now covers"; retract, only when the zone was `Active`)
- Modify: `backend/apps/reports/decide_views.py` (attach "now covers")
- Test: `backend/tests/test_push_call_sites.py`

**Interfaces:**
- Consumes: `queue_push` (Task 5), `alarm_key` (Task 1), `SEVERITY_LABEL` in `alerts.py`.
- Produces, in `payloads.py`:
  - `alert_payload(zone, barangays, raised=False) -> dict`:
    - `title`: `f'{SEVERITY_LABEL[sev].upper()} {type} alert'`
    - `body`: `f'{places}. Tap to see the hazard zone and what to do.'`
    - `url`: `f'/map?zone={zone.id}'`
    - `tag`: `f'geoalert-{zone.id}'`
    - `severity`: `sev`
    - `alarm`: `{'sound': sev, 'key': alarm_key(zone.id, sev)}`
    - `require_interaction`: `sev == 'Red'`
    - `renotify`: `raised`
  - `clear_payload(zone, barangays, outcome: 'resolved'|'withdrawn', by: str) -> dict`:
    - resolved: title `f'ALL CLEAR: {type} in {places}'`, body `f'Resolved by {by}.'`
    - withdrawn: title `f'WITHDRAWN: {type} alert for {places}'`, body `'It was published in error.'`
    - The same `url` and `tag` as an alert, `alarm` `{'sound': 'clear', 'key': alarm_key(zone.id, 'clear')}`, `severity` `zone.severity`.
  - `places(barangays) -> str`: at most 3 names, then `' and N more'`. With no barangays, `'Talisay City'`.
- Call sites, all inside the existing code paths:
  - `issue_alert`: `queue_push('alert', alert_payload(zone, barangays, raised='Raised' in suffix), zone=zone, alert=alert, staff_users=recipients, barangays=barangays, hazard_type=zone.hazard_type)`.
  - The "now covers" notices: `queue_push('alert', alert_payload(zone, added), zone=zone, staff_users=<the notified users>, barangays=added, hazard_type=zone.hazard_type)`.
  - `all_clear`: `queue_push('clear', clear_payload(zone, affected, 'resolved', by), zone=zone, staff_users=users, barangays=affected, hazard_type=zone.hazard_type)`.
  - Retract, when not `was_awaiting`: `queue_push('clear', clear_payload(zone, affected, 'withdrawn', ''), zone=zone, staff_users=recipients, barangays=affected, hazard_type=zone.hazard_type)`.

- [ ] **Step 1: Write the failing tests** in `tests/test_push_call_sites.py`:
  - Use FireSetupMixin and TestCase, with push on and `PUSH_SEND_INLINE=True`, and patch `apps.push.outbox.webpush`.
  - Assert on `PushMessage` rows (kind, `user_ids`, `barangay_ids`, `payload['alarm']`):
    - `test_issue_alert_queues_an_alert_for_its_recipients_and_barangays`
    - `test_second_officer_approval_queues_one_alert`: use `HazardZoneApproveView`, as in the existing approval tests.
    - `test_timed_release_queues_one_alert`: use `release_overdue_approvals()` with an `Awaiting_Approval` zone aged 30 min.
    - `test_raise_to_extreme_queues_a_raised_alert`: `apply_raise(zone, approver=self.second)`; `payload['renotify']` is True and `require_interaction` is True.
    - `test_low_to_moderate_raise_queues_an_alert`: the Task 2 path.
    - `test_now_covers_queues_only_the_added_barangays`: reshape as in Task 1; `barangay_ids == [next.id]`, `user_ids == [str(neighbour.id)]`.
    - `test_all_clear_queues_a_clear` and `test_fire_close_queues_a_clear`: use `FireCloseView`, as in its existing tests.
    - `test_withdrawing_a_live_zone_queues_a_clear_without_the_reason`: the reason text isn't in the payload JSON.
    - `test_withdrawing_a_held_alert_queues_nothing`.
    - `test_a_long_barangay_list_is_shortened`: `places` of 5 barangays → `'A, B, C and 2 more'`.
  - Store `user_ids` as strings of the UUIDs, consistently in queue and targets.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement** the call sites.

- [ ] **Step 4: Run them and see them pass,** plus `tests.test_notification_alarm tests.test_fire_decide_view tests.test_bfp_role tests.test_alert_jobs`.

---

### Task 8: The push API

**Files:**
- Create: `backend/apps/push/serializers.py`, `views.py`, `urls.py`
- Modify: `backend/config/urls.py` (`path('api/push/', include('apps.push.urls'))`)
- Create: `frontend/src/api/pushApi.js`
- Test: `backend/tests/test_push_api.py`

**Interfaces:**
- Produces, the endpoints (all `AllowAny` and `SessionAuthentication`):
  - `GET /api/push/key/` returns `{'enabled': bool, 'public_key': str}`. The key is `''` when off.
  - `POST /api/push/subscriptions/`, body `{endpoint, keys: {p256dh, auth}, barangays: int[], hazard_types: int[], all_city: bool}`:
    - 201 on create, 200 on update, 400 on invalid input, 503 when push is off.
    - Signed in: `user=request.user`, and the picks are stored empty.
  - `DELETE /api/push/subscriptions/`, body `{endpoint}`: 204 even when unknown.
  - `POST /api/push/subscriptions/test/`, body `{endpoint, delay_seconds: 0..30}`:
    - 202 on success, 404 for an unknown endpoint.
    - It queues `kind='test'` with `subscription=` and payload title `'GeoAlert test alert'`, body `'Alerts are working on this device.'`, `alarm` `{'sound': 'Green', 'key': f'test:{uuid4}'}`.
    - The thread sleeps `delay_seconds` first. Inline mode skips the sleep.
- Validation in `serializers.py`:
  - `valid_push_endpoint(url) -> bool`: https; the host matches the allowlist exactly or as a `*.` suffix; not an IP address; at most 1000 characters.
  - The keys must be base64url: `p256dh` decodes to 65 bytes, `auth` to 16.
  - Barangay and hazard type ids must exist.
  - A resident needs a non-empty `barangays` or `all_city=True`.
- Throttling: DRF `ScopedRateThrottle`. Scope `push-subscribe` is `30/hour`, scope `push-test` is `6/hour`. Add both to `REST_FRAMEWORK['DEFAULT_THROTTLE_RATES']`. Tests run with `LOCMEM` caches, as the existing throttle tests do.
- Produces, `pushApi` in `frontend/src/api/pushApi.js`: `key()`, `subscribe(body)`, `unsubscribe(endpoint)`, `test(endpoint, delaySeconds)`. Each resolves `r.data`, in the style of `hazardsApi`.

- [ ] **Step 1: Write the failing tests** in `tests/test_push_api.py`:
  - `test_key_says_disabled_without_keys`
  - `test_resident_subscribes_with_picks`
  - `test_signed_in_staff_subscription_links_to_the_account_and_drops_picks`
  - `test_same_endpoint_updates_instead_of_duplicating`: resident to staff to resident again.
  - `test_refuses_endpoints_off_the_allowlist`: each is a 400 and creates no row:
    - `http://fcm.googleapis.com/x`
    - `https://evil.example/x`
    - `https://127.0.0.1/x`
    - `https://localhost/x`
    - `https://[::1]/x`
    - `https://fcm.googleapis.com.evil.example/x`
    - a 1001-character URL
  - `test_refuses_bad_keys_and_unknown_barangays`
  - `test_resident_needs_a_barangay_or_all_city`
  - `test_delete_removes_the_subscription`
  - `test_test_push_reaches_only_that_device`: inline mode with patched `webpush`; it is called with that endpoint only.
  - `test_subscribing_is_throttled`: the 31st call returns 429.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass.** Then run the whole backend suite: `tests apps` (the same labels as CI). Expected: OK.

---

### Task 9: Sounds and the browser's alarm memory

**Files:**
- Create: `frontend/src/alarm/sounds.js`, `frontend/src/alarm/memory.js`
- Test: `frontend/src/alarm/sounds.test.js`, `frontend/src/alarm/memory.test.js`

**Interfaces:**
- Produces, in `sounds.js`:
  - `createSoundPlayer({ AudioContextClass } = {}) -> { state(): 'ready'|'blocked'|'unsupported', unlock(): Promise<boolean>, play(sound): { stop(): void, done: Promise<void> } }`.
  - `sound` is `'Red'`, `'Orange'`, `'Green'` or `'clear'`.
  - Red repeats a rising-and-falling siren for `SIREN_MAX_MS = 60000`; Orange is a two-tone alarm of about 5000 ms; Green is one chime of about 1 s; clear is a calm falling two-note chime.
  - `state()` is `'blocked'` while the AudioContext is `'suspended'`.
  - Export `SOUND_ORDER = ['Red', 'Orange', 'Green', 'clear']` and `loudest(sounds: string[]) -> string`.
- Produces, in `memory.js`. Each function has an in-memory fallback when storage throws:
  - `RANG_KEY = 'geoalert.alarm.rang'`, `SOUND_KEY = 'geoalert.alarm.sound'`, `SHOWING_KEY = 'geoalert.alarm.showing'`, `PICKS_KEY = 'geoalert.alertPicks'`, `KEEP_MS = 3 * 24 * 3600 * 1000`.
  - `hasRung(key) -> boolean`
  - `markRung(keys: string[], now = Date.now()) -> void`: prunes entries older than `KEEP_MS`.
  - `claim(key, now = Date.now()) -> Promise<boolean>`: under `navigator.locks.request('geoalert-alarm-rang', …)` when available. True only for the first caller for a key.
  - `readSoundOn() -> boolean` and `writeSoundOn(on: boolean)`. The default is false.
  - `readShowing() -> { ids: string[], at: number } | null` and `writeShowing(ids, at)`.
  - `readPicks() -> { barangayIds: number[], allCity: boolean, hazardTypeIds: number[] } | null` and `writePicks(picks | null)`.

- [ ] **Step 1: Write the failing tests:**
  - `memory.test.js`:
    - `claim returns true once per key`
    - `two claims at the same time give one true`: mock `navigator.locks.request` to run the callbacks one after another.
    - `entries older than three days are pruned`
    - `with storage blocked, a key still rings only once per page session`: make `Storage.prototype.getItem` and `setItem` throw; `claim('a')` gives true then false (Review Focus 2).
    - `sound is off until turned on, and remembered`
    - `picks round-trip and clear`
  - `sounds.test.js`, with a fake AudioContext class recording `createOscillator`, `resume` and `state`:
    - `unsupported without Web Audio`
    - `blocked while suspended, ready after unlock`
    - `Red keeps playing up to 60 s and stop ends it`: use jest fake timers; `done` resolves at 60 000 ms or on `stop()`.
    - `loudest picks Red over Orange over Green over clear`

- [ ] **Step 2: Run them and see them fail.** Path: `src/alarm`.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass.**

---

### Task 10: Who rings: the ring rules

**Files:**
- Create: `frontend/src/alarm/ringRules.js`
- Modify: `frontend/src/utils/hazardAlerts.js` (`activeAlerts` also maps `barangayIds`, `hazardTypeId` and `alertedAt`, and uses `barangay_names` for `barangays` when present, otherwise `[barangay_name]` as before)
- Test: `frontend/src/alarm/ringRules.test.js`, plus additions to `frontend/src/utils/hazardAlerts.test.js` (create it if missing)

**Interfaces:**
- Consumes: `alertKey`, `placesText` and `SEVERITY_LABEL`.
- Produces:
  - `FRESH_MS = 30 * 60 * 1000`.
  - `AlarmEvent` is `{ key, sound, headline, detail, link }`.
  - `matchesPicks(alert, picks) -> boolean`:
    - True when `picks` is null, or when it has no barangays and `allCity` is false.
    - True when `alert.barangayIds` is empty (Review Focus 4).
    - Otherwise it needs (`allCity` or a shared barangay) and (empty `hazardTypeIds` or the alert's type is in it).
  - `staffRingEvents(notifications, { now, hasRung, firstLoad }) -> AlarmEvent[]`:
    - Keep `n.alarm && !n.is_read && !hasRung(n.alarm.key)`, plus `now - Date.parse(n.sent_at) <= FRESH_MS` only when `firstLoad`.
    - `headline`: for an alert sound, `` `${SEVERITY_LABEL[sound].toUpperCase()} ${n.alarm.type || 'Hazard'} alert` ``. For clear, `'WITHDRAWN'` if the content starts with `WITHDRAWN`, else `'ALL CLEAR'`.
    - `detail`: `n.content`. `link`: `n.link`.
  - `residentRingEvents(alerts, { now, seenKeys, picks, hasRung, firstLoad }) -> AlarmEvent[]`:
    - Keep alerts that match the picks, are not seen, and are not rung, plus `alertedAt || activatedAt` within `FRESH_MS` only when `firstLoad`.
    - `headline`: `` `${LABEL} ${type} alert` ``. `detail`: `` `In ${placesText(barangays)}.` ``. `link`: `` `/map?zone=${id}` ``.
  - `endedRingEvents(ended, { now, showingIds, picks, hasRung }) -> AlarmEvent[]`:
    - First map each entry to `{ barangayIds: e.barangay_ids, hazardTypeId: e.hazard_type_id }` for `matchesPicks`.
    - Keep entries whose id is in `showingIds`, that match the picks, are not rung under `${id}:clear`, and have `ended_at` within `FRESH_MS`.
    - `headline`: `'ALL CLEAR'` or `'WITHDRAWN'`.
    - `detail`: `` `${type} in ${places} has been resolved.` `` or `` `The ${type} alert for ${places} was published in error and withdrawn.` ``.
  - `pushRingEvent(message) -> AlarmEvent`, from the service worker's `{alarm, title, body, url}`: `{ key: alarm.key, sound: alarm.sound, headline: title, detail: body, link: url }`.

- [ ] **Step 1: Write the failing tests** in `ringRules.test.js`:
  - `staff: an unread alarm notification rings; read, silent or rung ones don't`
  - `staff: on the first load only the last 30 minutes ring`
  - `staff: an arrival during the session rings whatever its timestamp`: `firstLoad: false` and `sent_at` 2 h old still rings (Review Focus 5).
  - `resident: a new unseen matching alert rings; a seen one doesn't`
  - `resident: a raise is a new key and rings`
  - `resident: picks filter by barangay and type; all-city and no picks ring for everything`
  - `resident: a zone with no known barangay matches every pick`
  - `ended: a resolved zone that was showing chimes once; one never shown doesn't; one ended over 30 min ago doesn't`
  - `hazardAlerts.test.js`: `activeAlerts` maps `barangayIds`, `hazardTypeId` and `alertedAt`, prefers `barangay_names`, and still works with only `barangay_name`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass,** plus `src/components/Navbar` (the existing bell tests must stay green).

---

### Task 11: AlarmProvider, banner, and the sound row

**Files:**
- Create: `frontend/src/alarm/AlarmContext.jsx`, `frontend/src/alarm/AlarmBanner.jsx`, `frontend/src/alarm/AlarmBanner.css`, `frontend/src/alarm/AlarmSoundRow.jsx`
- Modify: `frontend/src/App.jsx` (inside `BrowserRouter`: `<AlarmProvider><AlarmBanner /><AppRoutes /></AlarmProvider>`)
- Test: `frontend/src/alarm/AlarmContext.test.js`

**Interfaces:**
- Consumes: Task 9 (`createSoundPlayer`, `loudest`, memory) and Task 10 (`pushRingEvent`).
- Produces:
  - `AlarmProvider({ children, player?, channelName = 'geoalert-alarm' })`.
  - `useAlarm()` returns:
    - `soundOn: boolean`
    - `audioState: 'ready'|'blocked'|'unsupported'`
    - `ringing: AlarmEvent[] | null`
    - `pending: AlarmEvent[] | null`
    - `turnOn(currentKeys: string[]): Promise<void>`: a click handler. It unlocks, `markRung(currentKeys)`, writes the setting and plays `'Green'` once as a test.
    - `turnOff(): void`
    - `offer(events: AlarmEvent[]): Promise<void>`: does nothing while sound is off. It claims each key, and plays only the claimed ones (`loudest`) or holds them as pending if blocked.
    - `stop(): void`
    - `seenNow(): void`: cancels pending and stops.
    - `seed(keys: string[]): void`, which is `markRung`.
    - `firstLoad(audience: 'staff'|'resident'): boolean`: true until `loaded(audience)` is called once per provider lifetime.
    - `loaded(audience): void`
  - The provider listens for:
    - `pointerdown`, `keydown` and `touchend` on `window`: unlock, then play a pending ring under 2 min old **on the next tick** (`setTimeout(…, 0)`), so a click that opens the bell can call `seenNow()` first.
    - `Escape`: stop.
    - BroadcastChannel `{type: 'ringing', events}`: show the banner without sound. `{type: 'stop'}`: stop.
    - `navigator.serviceWorker` `message` with `data.type === 'geoalert-alarm'`: `offer([pushRingEvent(data)])`.
  - `AlarmBanner`: `role="alert"`. While ringing: the headline, the detail, a `View` link (react-router `Link` to `event.link`) and a `Stop` button. While pending: `` `New ${headline}. Tap to sound the alarm.` ``, a `Sound` button and a `×`. The clear sound shows `✓` instead of `▲`. The class names are `alarm-banner`, `alarm-banner--pending` and `alarm-banner--clear`.
  - `AlarmSoundRow({ currentKeys })`: the states of spec §3. Turn on, `On · Turn off`, `Alarm sound paused: tap anywhere on the page to allow it`, and `This browser can't play the alarm sound.`

- [ ] **Step 1: Write the failing tests** in `AlarmContext.test.js`. Inject a fake player with `state`, `unlock` and `play` mocks, and give `BroadcastChannel` a mock.
  - `sound is off by default: offers make no sound`
  - `turning on plays a test chime and seeds the current keys so they never ring`
  - `an offered event plays once; offering the same key again stays silent`: the push message, then the poll (Review Focus 3).
  - `the loudest of several events plays and the banner lists them all`
  - `blocked audio holds the ring; the next tap plays it`
  - `a first tap that opens the bell cancels the held ring with no sound`: dispatch `pointerdown`, then call `seenNow()` in the same tick. `play` is never called (Review Focus 1).
  - `a held ring older than two minutes is dropped on the next tap`
  - `Stop and Escape end the ring and tell other tabs`: a `{type: 'stop'}` message is posted.
  - `another tab's ringing message shows the banner without sound`
  - `a service worker alarm message rings`

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement,** then mount it in `App.jsx`.

- [ ] **Step 4: Run them and see them pass,** plus all of `src`.

---

### Task 12: The bells ring and keep checking in the background

**Files:**
- Modify: `frontend/src/hooks/useNotifications.js`, `frontend/src/hooks/useHazardAlerts.js`
- Modify: `frontend/src/components/Navbar/NotificationBell.jsx`, `frontend/src/components/Navbar/ResidentAlertBell.jsx`
- Test: `frontend/src/hooks/usePolling.test.js` (new), and new tests appended to `frontend/src/components/Navbar/ResidentAlertBell.test.js` and `frontend/src/components/Navbar/NotificationBell.test.js` (create it if missing)

**Interfaces:**
- Consumes: `useAlarm` (Task 11), the ring rules (Task 10), memory (Task 9) and `hazardsApi.ended` (Task 3).
- Produces:
  - Both hooks take `hiddenIntervalMs = 60000`. The timer keeps ticking at `intervalMs`. While hidden, a tick runs only if at least `hiddenIntervalMs` has passed since the last refresh. The catch-up on visible is unchanged.
  - `useHazardAlerts({ enabled, intervalMs, hiddenIntervalMs, onData })`: `onData(alerts)` is called synchronously inside `refresh`, before `setAlerts`, when new data arrives.
  - **NotificationBell:**
    - An effect on `notifications` calls `offer(staffRingEvents(notifications, { now: Date.now(), hasRung, firstLoad: firstLoad('staff') }))`, then `loaded('staff')`.
    - Opening the panel calls `seenNow()`.
    - `<AlarmSoundRow currentKeys={unread alarm keys} />` goes at the top of the panel body, above the tabs.
  - **ResidentAlertBell:**
    - `onData`:
      1. Compute `residentRingEvents` with `seenKeys = readSeen()` and `picks = readPicks()`, and offer them.
      2. Compare `readShowing()` ids with the currently matching ids. If any are missing, call `hazardsApi.ended(new Date(showing.at).toISOString())`, then offer `endedRingEvents`.
      3. `writeShowing(currentMatchingIds, Date.now())`, then `loaded('resident')`.
    - Opening the panel calls `seenNow()`.
    - `<AlarmSoundRow currentKeys={alerts.map(alertKey)} />` goes under the existing header.

- [ ] **Step 1: Write the failing tests:**
  - `usePolling.test.js`, with jest fake timers and `document.visibilityState` stubbed:
    - `a hidden tab still refreshes every 60 s`
    - `a visible tab refreshes every 30 s`
    - `coming back refreshes at once`
  - `ResidentAlertBell.test.js` additions. Render inside `AlarmProvider` with a fake player and sound turned on in storage.
    - `a new alert arriving on the next poll rings`
    - `alerts already seen don't ring on load`
    - `an alert arriving while the panel is open still rings`
    - `a zone that ends while shown chimes ALL CLEAR`: mock `hazardsApi.ended`.
    - `the existing badge and list behave as before with the alarm on`
  - `NotificationBell.test.js`, with `notificationsApi.list` mocked:
    - `an unread alert notification rings once across polls`
    - `report and approval notices never ring`
    - `opening the panel stops the alarm`

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass,** plus all of `src`. Every existing test must pass unchanged.

---

### Task 13: Service worker, manifest, and the push client

**Files:**
- Create: `frontend/public/push-sw.js`, `frontend/public/manifest.json`, `frontend/public/icons/icon-192.png`, `frontend/public/icons/icon-512.png`, `frontend/public/icons/apple-touch-icon.png` (from `src/assets/images/logo1.png`, padded onto a square background with Pillow; the command goes in the task notes, not the repo)
- Modify: `frontend/public/index.html`: `<link rel="manifest" href="/manifest.json">`, `<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">`, `<meta name="apple-mobile-web-app-capable" content="yes">` and `<meta name="theme-color" …>`
- Create: `frontend/src/push/pushClient.js`
- Test: `frontend/src/push/pushClient.test.js`, `frontend/src/push/pushSw.test.js`

**Interfaces:**
- Produces, `push-sw.js` (plain script, no imports, no fetch handler, no caching):
  - On `push`: `self.registration.showNotification(p.title, { body, tag, renotify, requireInteraction: p.require_interaction, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url, alarm } })`. Then for each `clients.matchAll({ type: 'window', includeUncontrolled: true })` client, `postMessage({ type: 'geoalert-alarm', alarm, title, body, url })`.
  - On `notificationclick`: close the notification. Focus a client whose URL is on the origin, and call `client.navigate(url)` if it differs; otherwise `clients.openWindow(url)`.
- Produces, `manifest.json`: name `GeoAlert Talisay`, short_name `GeoAlert`, `start_url` `/`, `scope` `/`, `display` `standalone`, the 192 and 512 icons, and theme and background colours taken from the navbar CSS.
- Produces, in `pushClient.js`:
  - `pushSupport(env = { window, navigator }) -> 'supported'|'unsupported'|'ios-needs-install'|'in-app-browser'`.
    - `in-app-browser`: the UA contains `FBAN`, `FBAV`, `FB_IAB`, `Instagram` or `Messenger`.
    - `ios-needs-install`: iPhone, iPad or iPod (or an iPad that reports itself as a Mac with touch) and not standalone (`navigator.standalone` or `matchMedia('(display-mode: standalone)')`).
    - `unsupported`: `serviceWorker`, `PushManager` or `Notification` is missing.
  - `urlBase64ToUint8Array(s) -> Uint8Array`.
  - `currentSubscription() -> Promise<PushSubscription | null>`. When `Notification.permission === 'granted'`, it registers `/push-sw.js` again; this is harmless and lets the browser pick up a new version. `PushSetup` calls it on mount, which covers the spec's "again on later page loads".
  - `turnOnPush(picks | null) -> Promise<{ ok: true } | { ok: false, reason: 'denied'|'disabled'|'unsupported'|'error' }>`. In this order:
    1. Call `Notification.requestPermission()` first, inside the caller's click.
    2. `pushApi.key()`: when disabled, stop with `'disabled'`.
    3. `navigator.serviceWorker.register('/push-sw.js')`.
    4. `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`.
    5. `pushApi.subscribe({ endpoint, keys, barangays, hazard_types, all_city })`.
  - `turnOffPush() -> Promise<void>`: the browser unsubscribes, then `pushApi.unsubscribe(endpoint)`. Both are attempted, and errors are swallowed.
  - `sendTestPush(delaySeconds = 20) -> Promise<void>`.
  - `forgetStaffPush() -> Promise<void>`: the same as `turnOffPush`, for logout. It never throws.

- [ ] **Step 1: Write the failing tests:**
  - `pushClient.test.js`:
    - `in-app browsers are detected`
    - `an iPhone outside the Home Screen needs install; inside it is supported`
    - `missing PushManager is unsupported`
    - `urlBase64ToUint8Array decodes a VAPID key to 65 bytes`
    - `turnOnPush asks permission, subscribes and sends the picks`
    - `turnOnPush reports denied permission and does not subscribe`
    - `turnOnPush reports disabled when the server has no keys`
    - `turnOffPush unsubscribes in the browser and on the server even if one fails`
  - `pushSw.test.js`: load `public/push-sw.js` into a fake `self` (with `registration`, `clients` and `addEventListener` capturing handlers) using `new Function`.
    - `a push shows the notification and tells open tabs`
    - `a click focuses an open tab or opens the link`

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement,** and make the icons.

- [ ] **Step 4: Run them and see them pass.** Then run `npm run build`; it must succeed, and `build/push-sw.js` and `build/manifest.json` must exist.

---

### Task 14: Push setup in both bells, and sign-out

**Files:**
- Create: `frontend/src/push/PushSetup.jsx`, `frontend/src/push/PushSetup.css`
- Modify: `frontend/src/components/Navbar/ResidentAlertBell.jsx` and `NotificationBell.jsx` (render `<PushSetup audience=… />` under the sound row)
- Modify: `frontend/src/components/Navbar/PublicNavbar.jsx` (`handleLogout` calls `forgetStaffPush()` without awaiting, before `logout()`)
- Test: `frontend/src/push/PushSetup.test.js`, plus a `PublicNavbar.test.js` addition

**Interfaces:**
- Consumes: `pushClient` (Task 13), `pushApi.key` (Task 8), `barangaysApi.list`, `hazardsApi.types`, memory `readPicks` and `writePicks` (Task 9), and `useAlarm().seed` (Task 11).
- Produces: `PushSetup({ audience: 'resident' | 'staff', currentKeys: string[] })`.
  - It renders nothing when `pushApi.key()` says disabled.
  - Otherwise it shows the row `📱 Alerts on this phone [Set up]` (staff: `Alerts on this device [Turn on]`) and, when opened, the view sketched in spec §6.
  - **Resident view:** a barangay checklist, `All of Talisay City`, hazard type checkboxes (all ticked by default), `Turn on alerts` / `Save` / `Turn off`, `Send a test alert`, and the Android tip line.
    - Saving calls `writePicks` and `seed(currentKeys matching the new picks)`, and when push is on, calls `turnOnPush(picks)` again to update the server.
  - **Staff view:** "You'll get the same alerts as your bell", `Turn on` / `Turn off`, and `Send a test alert`.
  - **Guides replace the button when `pushSupport` is:**
    - `ios-needs-install`: steps `1. Tap Share` / `2. Tap Add to Home Screen` / `3. Open GeoAlert from the new icon and tap Turn on alerts`.
    - `in-app-browser`: `Open this page in Chrome to get alerts.`
    - `unsupported`: `This browser can't receive alerts when GeoAlert is closed.`
    - When the permission is denied: `Notifications are blocked for this site. Allow them in your browser's site settings, then try again.`
  - **The test alert** shows `Sent. Close the browser now: the test arrives in about 20 seconds.`

- [ ] **Step 1: Write the failing tests** in `PushSetup.test.js`, with `pushClient` and the APIs mocked:
  - `hidden when the server has push off`
  - `resident turns on alerts with picked barangays and types`
  - `a resident must pick a barangay or all of Talisay City`: the button is disabled until one is picked.
  - `saving new picks seeds current alerts so they don't ring`
  - `iPhone outside the Home Screen sees the install steps instead of the button`
  - `in-app browser sees the open-in-Chrome tip`
  - `denied permission shows how to allow it`
  - `staff turn on without picks`
  - `test alert shows the close-the-browser message`
  - `PublicNavbar.test.js`: `logging out forgets this device's staff push`. `forgetStaffPush` is called, and logout still proceeds when it rejects.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them and see them pass.** Then run the whole frontend suite (`npm test -- --watchAll=false`) and `npm run build`.

---

### Task 15: Whole-suite check and hand-over notes

**Files:**
- Modify: `deploy/FREE_HOSTING.md`: a short "Push alerts" section. It covers running `make_vapid_keys`, putting the two keys and an optional `VAPID_SUBJECT` into Render's Environment, and noting that push stays off until then.
- Modify: `docs/CODEBASE_GUIDE.md`: one row each for `apps/push` and `src/alarm`, in the existing table style.

- [ ] **Step 1: Run the whole backend suite** with labels `tests apps` on `test_geoalert_alarm_push`. Expected: OK, with the same count as before plus the new tests.

- [ ] **Step 2: Run `python manage.py makemigrations --check --dry-run`.** Expected: "No changes detected".

- [ ] **Step 3: Run the whole frontend suite and `npm run build`.** Expected: all pass, and the build succeeds.

- [ ] **Step 4: Write the docs** above. Then stop and report to the user. The remaining steps each need the user's yes (spec §8–9):
  - the throwaway demo database and HTTPS tunnel for hearing the alarm and a phone push;
  - backing up the shared database and applying `push` 0001 and `notifications` 0004;
  - the VAPID keys in Render;
  - the user pushing to `main`.
