# Hazard alarm sound and push alerts: design

Date: 2026-12-02. Status: waiting for approval. Not committed (repo rule).

## Why

A validated hazard only helps if people notice it. Today both bells show a
badge and shake silently, and only while the page is open and visible. Staff
away from the screen, and residents with the site closed, don't hear about a
fire or flood until they happen to look. This adds:

1. an **alarm sound** in an open GeoAlert tab, and
2. free **Web Push**, so alerts reach people when GeoAlert isn't open.

## Goals

- Ring once when a live hazard alert arrives or a live zone is raised. Play a
  calm chime when a zone is resolved (ALL CLEAR) or withdrawn.
- A different sound for each severity.
- A background tab keeps checking (every 60 s), so a desktop tab still rings.
- Web Push for staff (linked to their account) and for residents (by the
  barangays and hazard types they pick). Free.
- A push never blocks or delays an alert. Pushes are sent only after the
  transaction commits, retried if the server restarts, failures are logged,
  and expired subscriptions are removed.

## Non-goals

- SMS, email, Messenger, Telegram or any paid service.
- Our own sound on a push: no browser supports it. A push plays the phone's
  normal notification sound.
- Offline caching or a full offline app.
- Staff choosing barangays or hazard types. Their reach stays as it is.
- Changing who gets bell notifications, except for the two additions in
  section 1: the Low-to-Moderate raise and the alarm marker on notices.

## Anti-goals (a failure even if it works)

- Ringing for something already seen, ringing twice for one alert, or ringing
  for predictions, history levels, approval requests or reminders.
- Any push problem delaying, blocking or rolling back an alert.
- Removing or changing anything either bell does today.
- The server posting to any address a visitor sends it. A fake "subscription"
  pointing at an internal address must be refused.
- Storing personal data about residents.

## Constraints

- Frontend: Create React App (react-scripts 5) on Vercel. Backend: Django on
  Render's free plan. There is no background worker, and the service sleeps
  when idle. The every-minute cron-job.org request to `/api/hazards/` keeps it
  awake and runs `release_overdue_quietly()`.
- API sign-in is Django sessions with CSRF. Every `/api/` request comes
  through Vercel (proxy secret middleware).
- Browsers block sound after every page load until the person taps or clicks
  the page, even when "sound on" is remembered.
- Phones freeze a background page soon after it is hidden or the screen
  locks. Only push reaches a phone then.
- iPhone and iPad get push only on iOS 16.4+, and only after "Add to Home
  Screen". Permission must be asked from a tap inside that Home Screen app.
- Each page renders its own `PublicNavbar`, so the bells remount on every
  navigation. Anything that must survive navigation (a ringing siren, the
  "already rang" memory) can't live in the bell components.
- New tables mean migrations on the shared database. Ask the user first, back
  up, and apply them before anything is pushed to `main` (Render deploys from
  `main` and never runs migrations).
- Backend tests run on a uniquely named test database (see the
  shared-test-database note). No commits.

## Approaches considered

How the server sends pushes was the only real choice:

1. **Thread right after the commit.** The simplest, with one table. A Render
   restart mid-send (a deploy, a crash, the free plan recycling) loses the
   remaining pushes silently, and nothing records how many devices were
   reached.
2. **Send log plus a thread after the commit, retried from the cron path
   (chosen by the user).** The alert and a "push to send" row are saved in
   one transaction. A thread sends after the commit and records the counts.
   The every-minute cron request retries anything unsent. A restart delays a
   push by a minute or two instead of losing it. Two tables, one migration.
3. **A job queue (Celery with Redis, or a hosted queue).** Ruled out: Render's
   free plan has no worker, and Redis costs money. Option 2 gets retries free
   from the cron job that already runs.

The rest had one sensible way and is decided below: the bells keep their
polling and gain ring logic; the service worker handles push only; the sounds
are generated in the browser.

## Decided with the user (2026-12-02)

- Both staff and residents get the alarm and pushes.
- All severities ring, each with its own sound.
- ALL CLEAR sends a push and plays a gentle chime.
- Residents choose barangays and hazard types. Staff keep their current reach.
- Part 2 is Web Push only. No SMS.
- Pushes are sent with a send log and retries (approach 2).

## Design

### 1. What rings, and what gets a push

| Event | Where it starts | Staff | Residents | Sound | Push |
|---|---|---|---|---|---|
| New alert | `issue_alert()`: report approval, second-officer approval, timed release, raise to Extreme (approved, timed out, or no second officer) | the alert's recipients | matching picks | by severity | yes |
| Raise Low to Moderate | `decide_views._attach` | recipients (**new:** this raise now calls `issue_alert`) | matching picks (the feed's key changes) | Moderate | yes |
| "Now covers your barangay" | `decide_views._attach` and the zone PATCH reshape | the newly told staff | residents who picked an added barangay | by severity | yes |
| ALL CLEAR | `all_clear()` (resolve, fire close) | everyone it tells | matching picks | calm chime | yes |
| Withdrawn while live | `HazardZoneRetractView`, zone was `Active` | the original recipients | matching picks | calm chime | yes |
| Withdrawn while waiting for approval | same view, zone was `Awaiting_Approval` | nothing: nobody was alerted | nothing | none | no |
| Approval requests and refusals, reminders, "still active?" nudges, report notices, predictions, history levels | | silent | silent | none | no |

The four sounds are generated with the Web Audio API, so there are no audio
files to license:

- **Extreme (Red):** a siren (rising and falling tone) that repeats for up to
  60 s or until Stop.
- **Moderate (Orange):** a two-tone alarm, about 5 s.
- **Low (Green):** one soft chime.
- **Clear:** a calm, falling two-note chime that can't be mistaken for an
  alarm.

If several events arrive together, the most serious sound plays once
(Red > Orange > Green > Clear), and the banner lists them all.

**Alarm key.** Every ringing event has a key: `<zone id>:<severity>` for an
alert, raise or "now covers" event, and `<zone id>:clear` for an all-clear or
withdrawal. The server builds the key, and the bell, the push and the browser
memory all use the same one. So someone who already heard a zone at Moderate
doesn't hear it again because a "now covers" notice followed. A raise to
Extreme is a new key, so it rings.

### 2. When an open tab rings

Every browser keeps a **rang** list in localStorage
(`geoalert.alarm.rang`): alarm key → time, pruned after 3 days. A key is
added before the sound starts, and only one tab can add it. That check runs
under `navigator.locks` where the browser has it; otherwise it is a plain
localStorage check, where a near-simultaneous double is possible but harmless.

**Staff (NotificationBell).** A notification rings when all of these hold:

- it has an alarm marker (new `alarm` field, section 4),
- it is unread,
- it was sent within the last 30 minutes,
- its key is not in the rang list.

Read notifications never ring. Older unread ones keep their badge but stay
silent, so opening the site in the morning doesn't set off last night's
alerts.

**Residents (ResidentAlertBell).** An alert rings when all of these hold:

- it matches the person's picks (or they picked nothing, which means every
  alert),
- its key is not in the bell's existing **seen** list,
- it is not in the rang list,
- it was alerted within the last 30 minutes (new `alerted_at` in the feed,
  section 5).

The check runs in the hook when new data arrives, before the bell's
"opening the panel marks everything seen" step, so an alert arriving while
the panel is open still rings.

An **all-clear for residents** rings (calm chime) when a zone this browser
was showing leaves the feed and the new ended-zones endpoint (section 5)
reports it as resolved or withdrawn, the zone matched the picks, and
`<id>:clear` is not in the rang list. The bell remounts on every page, so
"was showing" can't be remembered in the bell. The provider keeps the last
matching zone ids, and when they were seen, in localStorage
(`geoalert.alarm.showing`). It compares each new feed with that list and
asks the ended endpoint with `since` set to the last time it saw them.

**Nothing old rings when settings change.** Turning sound on, or changing
picks, adds every alert currently in the bell to the rang list without
ringing. Only events that arrive afterwards ring.

One gap is accepted. A resident who saw a zone in the list while it was
elsewhere doesn't get an in-page ring when it later grows into their
barangay, because it is already seen. The push does reach them, because the
server targets the added barangays.

### 3. The alarm in the page

**Where it lives.** An `AlarmProvider` in `App.jsx`, above the routes, so a
ringing siren and its banner survive page navigation. The bells and hooks
hand it events; it owns the sounds, the rang list and the banner.

**Sound setting.** `geoalert.alarm.sound` in localStorage is `on` or `off`,
and starts **off**. Turning it on is a click, which also unlocks audio, adds
the current alerts to the rang list and plays a short test chime so the
person knows it works.

**Blocked sound.** After a page load the browser blocks audio until the first
tap, click or key press anywhere. A ring that arrives while audio is blocked
is held as **pending**, and the banner offers to sound it. The first tap
anywhere unlocks audio. If a held ring is still under 2 minutes old, it plays
then. Opening the bell panel counts as seeing the alert: it cancels pending
rings and stops any ringing.

**Stop.** The banner has a Stop button. Escape also stops, and so does
opening the bell. Extreme stops by itself after 60 s.

**Other tabs.** A BroadcastChannel (`geoalert-alarm`) tells other open
GeoAlert tabs that a ring started, so they show the banner too, and that it
stopped, so Stop in any tab ends it everywhere. Only one tab makes sound.

**Sketches.** Each bell panel gains rows at the top. Everything below them
stays as it is.

```
┌ Hazard alerts ─────────────── Open the map ┐
│ 🔔 Alarm sound           [ Turn on ]        │  new
│ 📱 Alerts on this phone  [ Set up ]         │  new (hidden if push unsupported)
├─────────────────────────────────────────────┤
│ (existing list, unchanged)                  │
```

The alarm sound row has these states:

- `🔔 Alarm sound: On   [Turn off]`
- `🔇 Alarm sound paused: tap anywhere on the page to allow it`
- `This browser can't play the alarm sound.`

The banner, fixed to the top of the page while ringing or pending:

```
┌────────────────────────────────────────────────────────────────┐
│ ▲ EXTREME Fire alert · Bulacao, Lawaan I     [View]  [ Stop ]  │
└────────────────────────────────────────────────────────────────┘
┌────────────────────────────────────────────────────────────────┐
│ ▲ New EXTREME Fire alert. Tap to sound the alarm. [Sound] [×]  │
└────────────────────────────────────────────────────────────────┘
┌────────────────────────────────────────────────────────────────┐
│ ✓ ALL CLEAR: Fire in Bulacao has been resolved.        [ × ]   │
└────────────────────────────────────────────────────────────────┘
```

**Background tabs.** `useNotifications` and `useHazardAlerts` gain
`hiddenIntervalMs` (default 60 000). While the tab is hidden they poll at
that rate instead of skipping. Visible polling stays at 30 s, and the catch-up
when the tab comes back stays too. Only the bells use these hooks.

### 4. Push on the server

**Settings.** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`
come from the environment. The subject defaults to the site's https URL, not
a personal email. Without keys, push is off: the key endpoint says
`enabled: false`, the UI hides the push rows, and `queue_push` does nothing.
Nothing else changes, so the code can go live before the keys exist. A
management command `make_vapid_keys` prints a new pair for the user to put
into Render and the local `.env`. Library: `pywebpush` 2.x.

**New app `apps.push`, two tables in migration 0001:**

`push_subscription`

| Field | Notes |
|---|---|
| id | uuid |
| endpoint | text, unique; the browser's push address |
| p256dh, auth | the browser's keys |
| user | FK to User, null; set for staff, null for residents; CASCADE |
| barangay_ids | int[]; residents' picked barangays |
| all_city | bool; resident picked "All of Talisay City" |
| hazard_type_ids | int[]; empty means every type |
| failures | int; consecutive failed sends, reset on success |
| created_at, updated_at, last_sent_at | |

`push_message` (the send log)

| Field | Notes |
|---|---|
| id | uuid |
| kind | `alert`, `clear` or `test` |
| hazard_zone, hazard_alert | FKs, null, SET_NULL |
| payload | jsonb: title, body, url, tag, alarm `{sound, key}`, severity |
| user_ids | jsonb list; the staff recipients |
| barangay_ids | int[]; residents to reach |
| hazard_type_id | int, null |
| subscription | FK, null; only for a test push to one device |
| created_at, claimed_at, sent_at | |
| attempts, delivered, failed, removed | int |
| last_error | text |

**Notifications migration** (`notifications` 0004) adds `alarm`, a
CharField(10) that is blank by default. It holds `Red`, `Orange`, `Green` or
`clear`, and is set where the notice is written, as `category` already is:

- `issue_alert` sets the zone's severity.
- The two "now covers" notices set the zone's severity.
- `all_clear()` and the retract notices set `clear`.

`notify()` gains an `alarm=''` argument. The serializer adds
`alarm: {sound, key}` or null. Existing rows stay blank, so no old
notification ever rings.

**Queueing.** `apps/push/outbox.py` has
`queue_push(kind, zone, staff_users, barangays, hazard_type, payload, alert=None)`:

- It runs inside the caller's transaction and writes the `push_message` row
  inside its own savepoint. Any database error (for example, the table
  missing because the migration wasn't applied) is caught and logged, and the
  alert carries on.
- It registers `transaction.on_commit(start_sending(id))`. Outside a
  transaction (the resolve PATCH), `on_commit` runs straight away, which is
  still after the save.

Call sites:

- **`issue_alert()`:** kind `alert`, staff = its recipients, residents =
  affected barangays, plus the hazard type.
- **`decide_views._attach`, Low-to-Moderate raise:** now calls
  `issue_alert(zone, user, suffix=' Raised to Moderate.')`. It gets a
  `HazardAlert` row, bell notifications and a push, as raises to Extreme
  already do.
- **The "now covers" notices** (`_attach` and the PATCH reshape): staff = the
  newly told users, residents = only the added barangays.
- **`all_clear()`:** kind `clear`, staff = the users it tells, residents =
  affected barangays.
- **Retracting a live zone:** kind `clear`, staff = the original recipients,
  residents = affected barangays. Not when the zone was waiting for approval.

**Sending.** `start_sending(id)` starts a daemon thread that calls
`send_message(id)`:

1. Claim the row with one UPDATE: `sent_at` null and (`claimed_at` null or
   older than 2 minutes) → set `claimed_at`, `attempts + 1`. If nothing was
   claimed, stop. Two threads can't send one message.
2. Pick the targets:
   - Staff: subscriptions with `user_id` in `user_ids` and an active user.
   - Residents: subscriptions with no user, where (`all_city` or
     `barangay_ids` overlaps the message's) and (`hazard_type_ids` is empty
     or contains the message's type).
   - Test: the one subscription.
   - Staff subscriptions never get resident targeting, and resident ones
     never get staff targeting.
3. Send with `pywebpush`, 8 at a time, 10 s timeout each, TTL 12 h.
   Urgency is `high` for Red and Orange, `normal` otherwise.
4. Handle each result:
   - 2xx: delivered, and reset `failures`.
   - 404 or 410: delete the subscription (removed).
   - Anything else: failed. Add one to `failures`, and delete the
     subscription once `failures` reaches 20.
   - Log the message id, the endpoint's host and the status, never keys or
     the full endpoint.
5. Set `sent_at` and the counts. Close the thread's database connection.

While sending, the thread refreshes `claimed_at` after each batch, so a long
send to many devices isn't taken for a dead one and sent twice. Any exception
is caught and logged, and the row stays unsent for a retry. In tests,
sending runs inline instead of in a thread (a setting or a patch; the builder
picks).

**Retry.** `retry_unsent_pushes()` runs from `release_overdue_quietly()`,
which the map and bell requests (including the every-minute cron request)
already call, at most every 20 s. It starts `send_message` for rows unsent
2 minutes after they were made, with fewer than 5 attempts and less than 6 h
old. Past that it gives up and logs an error. A device can get a second copy
if the server died mid-send. The push `tag` (`geoalert-<zone id>`) makes the
phone replace the first copy instead of stacking it.

**Push text:**

- **Alert:** title `EXTREME Fire alert`, using the severity label. Body
  `Bulacao, Lawaan I. Tap to see the hazard zone and what to do.` Link
  `/map?zone=<id>`. Extreme pushes set `requireInteraction` (desktop Chrome
  and Edge keep them on screen). Raises set `renotify`.
- **All clear:** title `ALL CLEAR: Fire in Bulacao`, body
  `Resolved by DRRMO.` (or `the BFP`).
- **Withdrawn:** title `WITHDRAWN: Fire alert for Bulacao`, body
  `It was published in error.` The officer's reason is left out of the push.
  Staff see it in the bell; residents never saw reasons before either.

**API, at `/api/push/`:**

- `GET key/`, public: returns `{enabled, public_key}`.
- `POST subscriptions/`, public, throttled per IP:
  - Body: `{endpoint, keys: {p256dh, auth}, barangays, hazard_types, all_city}`.
  - The endpoint must be https on a known push service. The allowed hosts
    are `fcm.googleapis.com`, `*.push.services.mozilla.com`,
    `web.push.apple.com` and `*.notify.windows.com`. No IP addresses or
    other hosts are accepted, which is the guard against the server being
    made to post to internal addresses. The endpoint is at most 1000
    characters, the keys are checked as base64url, and the barangay and type
    ids must exist.
  - A resident needs at least one barangay or `all_city`.
  - Signed in: the subscription links to the account, and picks are ignored.
  - It upserts by endpoint, so a device can switch between resident and
    staff.
- `DELETE subscriptions/`, public: body `{endpoint}`. Knowing the endpoint
  is the permission.
- `POST subscriptions/test/`, public, throttled: body
  `{endpoint, delay_seconds 0–30}`. Queues a `test` message for that one
  device. The thread waits the delay first, which gives time to close the
  browser for the "site closed" check.

Signing out: the frontend deletes this device's staff subscription before
calling logout, so a shared office PC stops getting that person's alerts.
Pushes only ever go to active accounts.

### 5. Feed additions for residents

- The public map feed (`HazardZoneGeoSerializer`) gains three properties:
  - `barangay_ids` and `barangay_names`: every barangay the zone affects,
    from `affected_barangays()`.
  - `alerted_at`: when the zone's latest `HazardAlert` was made.

  Existing properties are unchanged. The body is already cached per map
  version, so the extra queries run once per change. Resident picks match on
  the full list. The resident bell's "In …" text uses it too, which is more
  accurate and adds rather than changes.
- **New public endpoint** `GET /api/hazards/ended/?since=<time>`, at most
  48 h back. For zones that left Active since then it returns
  `{id, type, severity, barangay_ids, barangay_names, outcome: resolved | withdrawn, ended_at}`.
  It never returns the withdrawal reason. `Resolved` and `Archived` map to
  `resolved`, with `resolved_at` as the end time. `Retracted` maps to
  `withdrawn`, with `retracted_at` as the end time. A zone withdrawn while
  still waiting for approval was never public, so it is left out. Such a zone
  has no `HazardAlert` row, which is how the endpoint tells. The
  resident hook calls this endpoint only when a zone it was showing
  disappears.

### 6. Push in the browser

- **`public/push-sw.js`:** handles push only, with no fetch handler and no
  caching.
  - On `push`: `showNotification` with the title, body, tag and
    `requireInteraction`, the icon, and `data: {url, alarm}`. Then
    `postMessage` the alarm to every open GeoAlert tab, so an open tab rings
    straight away (the rang list stops a second ring later).
  - On `notificationclick`: focus an open GeoAlert tab and go to the link,
    or open a new one.
  - It is registered when someone sets up alerts, and again on later page
    loads if a subscription exists.
- **`public/manifest.json`:**
  - name `GeoAlert Talisay`, short name `GeoAlert`
  - `start_url` `/`, `scope` `/`, `display: standalone`
  - icons at 192 and 512 made from `logo1.png` (300×300; the 512 is padded
    or upscaled)
  - `index.html` gains the manifest link, a 180 px apple-touch-icon and the
    Apple web-app meta tags.
- **`src/push/pushClient.js`:**
  - Detects support (service worker, PushManager, Notification).
  - Detects iPhone or iPad not running as a Home Screen app.
  - Detects the Facebook, Messenger and Instagram in-app browsers.
  - Subscribes: permission is asked inside the click, then the browser
    subscribes, then the subscription is POSTed. Also unsubscribes and reads
    the current state.
- **Resident setup**, in the resident bell panel:

```
┌ Alerts on this phone ─────────────── [Back] ┐
│ Barangays                                   │
│  [x] Bulacao   [x] Lawaan I   [ ] Tabunok … │
│  [ ] All of Talisay City                    │
│ Hazards   [x] Fire  [x] Flood  [x] Landslide│
│                                             │
│ [ Turn on alerts ]      Send a test alert   │
│ Louder sound on Android: Settings >         │
│ Notifications > Chrome > GeoAlert           │
└─────────────────────────────────────────────┘
```

  - Picks are also kept in localStorage (`geoalert.alertPicks`), so the
    in-page alarm follows them even without push.
  - Hazard types come from the public `/api/hazards/types/`, and barangays
    from the public barangays list.
- **Staff setup**, in NotificationBell: `Alerts on this device [Turn on]`,
  with no picks. It says they'll get the same alerts as their bell, and
  offers Turn off and Send a test alert.
- **Guides shown instead of the button:**
  - On an iPhone not added to the Home Screen: three steps (Share, then Add
    to Home Screen, then open GeoAlert from the icon and tap Turn on).
  - In an in-app browser: "Open this page in Chrome to get alerts."
  - When permission was denied: how to allow it in the browser's settings.

### 7. Failure handling

- A push can't break an alert. The row is written in a savepoint with errors
  caught; sending happens after the commit in a thread; every thread error is
  caught.
- Failures are logged under `apps.push`. Expired subscriptions (404/410) are
  deleted straight away, and ones that keep failing after 20 tries.
- With no keys set, push stays off and the alarm still works.

### 8. Testing

**Backend** (unique test database, `pywebpush` patched, no network):

- The row is written in the caller's transaction, and sending starts only on
  commit (`captureOnCommitCallbacks`). A rolled-back transaction leaves no row
  and sends nothing.
- If the row insert fails, the alert is still published.
- Every call site queues the right kind and targets: report approval,
  second-officer approval, timed release, each raise to Extreme, the
  Low-to-Moderate raise (now an alert with bell notifications), both "now
  covers" paths, resolve, fire close, retract of a live zone (pushes) and of a
  waiting zone (doesn't).
- Targeting: staff by account and only active accounts; residents by
  barangay overlap, all_city and hazard types; no crossover.
- The sender: delivered, removed on 404/410, failed and kept on 5xx or
  timeout, deleted after 20 failures; the claim stops double sends; retries
  give up after 5 attempts or 6 h.
- The API: the endpoint allowlist refuses http, unknown hosts, IP addresses
  and localhost; upsert; linking when signed in; delete; throttles; a test
  push reaches only its own device; the key endpoint says disabled without
  keys.
- `alarm` is set by every writer and the serializer gives the key. Old rows
  give null.
- The feed's new properties are present and the old ones unchanged. The ended
  endpoint is public, capped at 48 h, maps the outcome, and never shows a
  reason.

**Frontend** (jest):

- Resident rules: a new, unseen, matching alert rings; a seen one doesn't; a
  fresh unseen one on page load rings, or is held if audio is blocked; an old
  one doesn't; a raise rings; a non-matching one doesn't; turning sound on or
  changing picks rings nothing; an all-clear for a zone that was shown chimes.
- Staff rules: an unread alarm notification rings once; read, unmarked or
  over-30-minutes ones don't; the next poll doesn't repeat it.
- Two providers sharing storage (with locks mocked): one rings.
- Blocked audio holds the ring; a tap plays it; opening the bell cancels it;
  Stop and the 60 s limit work; BroadcastChannel stops other tabs.
- Hidden tabs poll every 60 s.
- A service worker message rings, and duplicates don't ring twice.
- The push panel: unsupported browser, iPhone guide, in-app browser tip,
  denied permission, subscribe sends the picks, unsubscribe.
- Every existing bell test still passes unchanged.

**Done means** (the user's definition):

1. Both suites pass.
2. The user hears the alarm ring in an open tab.
3. A push arrives on a real phone with the site closed.

The local backend's `.env` points at the live database, so making a test
hazard locally would notify real accounts. For steps 2 and 3 the plan uses:

- a throwaway demo database (never the live one) for a local run, and
- a free HTTPS tunnel (Cloudflare quick tunnel, no account) so the phone can
  reach the local site.

Each needs the user's OK when we get there. If the tunnel is refused,
step 3 can be done after go-live instead: "Send a test alert" on the live
site, with a 20 s delay to close the browser, reaches only that phone.

### 9. Go-live order

1. With the user's yes: back up the shared database, then apply `push` 0001
   and `notifications` 0004.
2. The user generates VAPID keys (`make_vapid_keys`) and adds them to
   Render's environment.
3. The user pushes to `main`. I don't commit.
4. Smoke test on the live site: a test push to the user's phone.

Until step 2, push stays off and the alarm works on its own.

## Left to the builder

- The exact sound shapes and volumes of the four sounds.
- Styling within the existing bell panel CSS; whether the resident setup is a
  sub-view of the panel or a small dialog.
- Making the icons from `logo1.png`.
- The thread pool size and throttle rates, within what's stated.
- Wording beyond the texts given here.

## Calls made in this design (not asked)

- A withdrawal of a live zone gets the calm chime and a push, like ALL CLEAR.
- "Now covers your barangay" notices ring and push.
- The Low-to-Moderate raise becomes a full alert through `issue_alert`, so it
  also gets a `HazardAlert` row.
- Only events from the last 30 minutes ring after a page load.
- The alarm sound starts off and is turned on once per browser.
- The withdrawal reason is left out of pushes.
- The public feed gains barangay ids and names plus `alerted_at`. There's a
  new public ended-zones endpoint.
- Signing out removes that device's staff subscription.
- A "Send a test alert" button, with up to 30 s delay.
- The VAPID subject is the site URL, not an email.
- The sounds are generated, not audio files. The service worker handles push
  only. The Extreme siren stops after 60 s.
- A new `alarm` column on notifications, set where each notice is written.
