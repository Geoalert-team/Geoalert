import React, { useEffect, useRef, useState } from "react";
import { pushApi } from "../api/pushApi";
import { barangaysApi } from "../api/barangaysApi";
import { hazardsApi } from "../api/hazardsApi";
import { useAlarm } from "../alarm/AlarmContext";
import { readPicks, writePicks } from "../alarm/memory";
import { matchesPicks } from "../alarm/ringRules";
import { alertKey } from "../utils/hazardAlerts";
import {
  currentSubscription, pushSupport, sendTestPush, serverStatus, turnOffPush, turnOnPush,
} from "./pushClient";
import "./PushSetup.css";

/**
 * "Alerts on this phone": Web Push setup, under the alarm sound row in both
 * bells. Residents choose barangays and hazards; staff just turn it on and
 * get the same alerts as their bell. Renders nothing while the server has push
 * switched off.
 *
 * For residents, `alerts` are the alerts the bell shows now: after the picks
 * change, the ones the new picks now cover are marked as rung (their keys come
 * from `alertKey`) so they don't sound right after saving. Staff pass nothing.
 */
const DENIED_TEXT = "Notifications are blocked for this site. Allow them in your browser's site settings, then try again.";
const DISMISSED_TEXT = "The browser didn't show the notification request, or it was closed. Tap the icon at the left of the address bar, open Permissions, allow Notifications, then tap Turn on alerts again.";

// A failed turn-on says which side refused, so a phone that didn't register can be told apart
function failText(result, start) {
  if (result.step === "browser") return `${start}: this browser wouldn't set up alerts (${result.detail}). Please try again.`;
  if (result.step === "server") return `${start}: GeoAlert didn't save it (${result.detail}). Please try again.`;
  return `${start}. Please try again.`;
}

const asList = (data) => (Array.isArray(data) ? data : data?.results || []);

function blockedNow() {
  try {
    return typeof Notification !== "undefined" && Notification.permission === "denied";
  } catch {
    return false;
  }
}

function Guide({ support }) {
  if (support === "ios-needs-install") {
    return (
      <ol className="push-steps">
        <li>1. Tap Share</li>
        <li>2. Tap Add to Home Screen</li>
        <li>3. Open GeoAlert from the new icon and tap Turn on alerts</li>
      </ol>
    );
  }
  if (support === "in-app-browser") return <p className="push-note">Open this page in Chrome to get alerts.</p>;
  return <p className="push-note">This browser can't receive alerts when GeoAlert is closed.</p>;
}

export default function PushSetup({ audience, alerts = [] }) {
  const resident = audience === "resident";
  const panelAudience = resident ? "resident" : "staff";
  const { seed } = useAlarm();
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [support, setSupport] = useState(() => pushSupport());
  const [on, setOn] = useState(false);
  // Asking the server whether this browser's subscription is really saved
  const [checking, setChecking] = useState(false);
  const [denied, setDenied] = useState(blockedNow);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [barangays, setBarangays] = useState([]);
  const [types, setTypes] = useState([]);
  const [pickedBarangays, setPickedBarangays] = useState(() => readPicks()?.barangayIds || []);
  const [allCity, setAllCity] = useState(() => Boolean(readPicks()?.allCity));
  // Empty means every hazard type, so the boxes start all ticked
  const [storedTypes] = useState(() => readPicks()?.hazardTypeIds || []);
  const [pickedTypes, setPickedTypes] = useState(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    pushApi.key()
      .then((data) => { if (!cancelled) setEnabled(Boolean(data?.enabled)); })
      .catch(() => { if (!cancelled) setEnabled(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!enabled || support !== "supported") return undefined;
    let cancelled = false;
    setChecking(true);
    (async () => {
      const sub = await currentSubscription();
      const status = sub ? await serverStatus(sub) : null;
      if (cancelled) return;
      // "On" only when the server confirms it has this panel's own subscription:
      // a resident's has no account; staff's is linked to the account signed in
      // now (Turn on links a resident's made before signing in)
      const confirmed = Boolean(status && status.subscribed)
        && (panelAudience === "resident" ? !status.staff : Boolean(status.yours));
      setOn(confirmed);
      if (sub && !status) setMessage("Couldn't check with GeoAlert whether alerts are on. Please try again later.");
      setChecking(false);
    })().catch(() => { if (!cancelled) setChecking(false); });
    return () => { cancelled = true; };
  }, [enabled, support, panelAudience]);

  useEffect(() => {
    if (!enabled || !open || !resident) return undefined;
    let cancelled = false;
    barangaysApi.list()
      .then((geo) => {
        if (cancelled) return;
        setBarangays((geo?.features || [])
          .map((f) => ({ id: f.id ?? f.properties?.id, name: f.properties?.name }))
          .filter((b) => b.id != null && b.name)
          .sort((a, b) => a.name.localeCompare(b.name)));
      })
      .catch(() => {});
    hazardsApi.types()
      .then((data) => { if (!cancelled) setTypes(asList(data)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled, open, resident]);

  if (!enabled) return null;

  const allTypeIds = types.map((t) => t.id);
  const ticked = pickedTypes || (storedTypes.length ? storedTypes : allTypeIds);
  const typeChoice = () => (ticked.length >= allTypeIds.length ? [] : ticked);
  // "All of Talisay City" and the barangay boxes move together: the whole city
  // ticks every barangay, and every barangay ticked is the whole city
  const allBarangayIds = barangays.map((b) => b.id);
  const everyBarangay = allBarangayIds.length > 0 && allBarangayIds.every((id) => pickedBarangays.includes(id));
  const wholeCity = allCity || everyBarangay;
  const ready = !resident || ((pickedBarangays.length > 0 || wholeCity) && ticked.length > 0);

  function toggleWholeCity() {
    setAllCity(!wholeCity);
    if (wholeCity) setPickedBarangays([]);
  }

  function toggleBarangay(id) {
    const current = wholeCity ? allBarangayIds : pickedBarangays;
    const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    setPickedBarangays(next);
    setAllCity(allBarangayIds.length > 0 && allBarangayIds.every((x) => next.includes(x)));
  }

  function currentPicks() {
    return { barangayIds: pickedBarangays, allCity: wholeCity, hazardTypeIds: typeChoice() };
  }

  function keepPicks() {
    const before = readPicks();
    const picks = currentPicks();
    writePicks(picks);
    // What the new picks now cover must not ring just because the picks changed
    seed(alerts.filter((a) => matchesPicks(a, picks) && !matchesPicks(a, before)).map(alertKey));
    return picks;
  }

  async function turnOn() {
    setBusy(true);
    setMessage("");
    const picks = resident ? keepPicks() : null;
    const result = await turnOnPush(picks);
    if (!alive.current) return;
    setBusy(false);
    if (result.ok) {
      setOn(true);
      setDenied(false);
      setMessage(resident ? "Alerts are on for this phone." : "Alerts are on for this device.");
    } else if (result.reason === "denied") {
      setDenied(true);
    } else if (result.reason === "dismissed") {
      setMessage(resident ? DISMISSED_TEXT : DISMISSED_TEXT.replace("Turn on alerts", "Turn on"));
    } else if (result.reason === "unsupported") {
      setSupport("unsupported");
    } else if (result.reason === "disabled") {
      setMessage("Alerts on this phone aren't available right now.");
    } else {
      setMessage(failText(result, "Couldn't turn on alerts"));
    }
  }

  async function save() {
    setBusy(true);
    setMessage("");
    const picks = keepPicks();
    const result = await turnOnPush(picks);
    if (!alive.current) return;
    setBusy(false);
    setMessage(result.ok ? "Saved." : failText(result, "Saved here, but couldn't update this phone's alerts"));
  }

  // No push here (iPhone outside the Home Screen, an in-app browser, blocked
  // notifications): the picks still choose what the alarm rings for in the page
  function savePicksOnly() {
    keepPicks();
    setMessage("Saved. The alarm on this page now follows these choices.");
  }

  async function turnOff() {
    setBusy(true);
    setMessage("");
    await turnOffPush();
    if (!alive.current) return;
    setBusy(false);
    setOn(false);
    setMessage("Alerts are off.");
  }

  async function sendTest() {
    setBusy(true);
    setMessage("");
    try {
      await sendTestPush(20);
      if (alive.current) setMessage("Sent. Close the browser now: the test arrives in about 20 seconds.");
    } catch (err) {
      // sendTestPush says why (e.g. the hourly limit and when to try again)
      if (alive.current) setMessage((err && err.message) || "Couldn't send the test alert. Please try again.");
    }
    if (alive.current) setBusy(false);
  }

  const noun = resident ? "this phone" : "this device";

  return (
    <div className="push-setup">
      <div className="alarm-sound-row push-row">
        <span>
          <span aria-hidden="true">📱</span> Alerts on {noun}
          {on && <span className="push-state"> · On</span>}
        </span>
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Back" : resident ? "Set up" : on ? "Manage" : "Turn on"}
        </button>
      </div>

      {open && (
        <div className="push-view">
          {resident && (
            <>
              <fieldset className="push-group">
                <legend>Barangays</legend>
                <div className="push-list">
                  {barangays.map((b) => (
                    <label key={b.id} className="push-check">
                      <input
                        type="checkbox"
                        checked={wholeCity || pickedBarangays.includes(b.id)}
                        onChange={() => toggleBarangay(b.id)}
                      />
                      {b.name}
                    </label>
                  ))}
                </div>
                <label className="push-check">
                  <input type="checkbox" checked={wholeCity} onChange={toggleWholeCity} />
                  All of Talisay City
                </label>
              </fieldset>
              <fieldset className="push-group">
                <legend>Hazards</legend>
                <div className="push-list push-types">
                  {types.map((t) => (
                    <label key={t.id} className="push-check">
                      <input
                        type="checkbox"
                        checked={ticked.includes(t.id)}
                        onChange={() => setPickedTypes(
                          ticked.includes(t.id) ? ticked.filter((x) => x !== t.id) : [...ticked, t.id],
                        )}
                      />
                      {t.name}
                    </label>
                  ))}
                </div>
              </fieldset>
            </>
          )}
          {!resident && <p className="push-note">You'll get the same alerts as your bell.</p>}

          {denied ? (
            <p className="push-note push-warn">{DENIED_TEXT}</p>
          ) : support !== "supported" ? (
            <Guide support={support} />
          ) : checking ? (
            <p className="push-note">Checking whether alerts are on…</p>
          ) : (
            <div className="push-actions">
              {on ? (
                <>
                  {resident && (
                    <button type="button" className="push-primary" disabled={busy || !ready} onClick={save}>Save</button>
                  )}
                  <button type="button" disabled={busy} onClick={turnOff}>
                    {resident ? "Turn off alerts" : "Turn off"}
                  </button>
                  <button type="button" className="push-link" disabled={busy} onClick={sendTest}>Send a test alert</button>
                </>
              ) : (
                <button type="button" className="push-primary" disabled={busy || !ready} onClick={turnOn}>
                  {resident ? "Turn on alerts" : "Turn on"}
                </button>
              )}
            </div>
          )}

          {resident && (denied || support !== "supported") && (
            <div className="push-actions">
              <button type="button" className="push-primary" disabled={!ready} onClick={savePicksOnly}>Save</button>
            </div>
          )}

          {support === "supported" && !denied && (
            <p className="push-tip">
              A closed site can only sound the phone's normal notification tone. For a louder one on
              Android: press and hold a GeoAlert notification, tap Settings, then set Sound to a loud ringtone.
            </p>
          )}
          <p className="push-message" role="status">{message}</p>
        </div>
      )}
    </div>
  );
}
