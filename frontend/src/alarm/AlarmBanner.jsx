import React from "react";
import { Link } from "react-router-dom";
import { useAlarm } from "./AlarmContext";
import { loudest } from "./sounds";
import "./AlarmBanner.css";

/**
 * Fixed to the top of the page while the alarm rings or a ring is held
 * (audio still blocked). Ringing lists every event with a View link and one
 * Stop button; held shows the loudest event and offers to sound it.
 */
const icon = (sound) => (sound === "clear" ? "✓" : "▲");

// The event whose sound is the loudest of the list
function loudestEvent(events) {
  const sound = loudest(events.map((e) => e.sound));
  return events.find((e) => e.sound === sound) || events[0];
}

function classes(events, pending) {
  const clear = loudest(events.map((e) => e.sound)) === "clear";
  return ["alarm-banner", pending && "alarm-banner--pending", clear && "alarm-banner--clear"]
    .filter(Boolean)
    .join(" ");
}

export default function AlarmBanner() {
  const { ringing, pending, stop, seenNow, soundPending } = useAlarm();

  if (ringing && ringing.length > 0) {
    return (
      <div role="alert" className={classes(ringing, false)}>
        <ul className="alarm-banner-list">
          {ringing.map((event) => (
            <li key={event.key} className="alarm-banner-item">
              <span className="alarm-banner-icon" aria-hidden="true">{icon(event.sound)}</span>
              <span className="alarm-banner-text">
                <strong>{event.headline}</strong>
                {event.detail ? `${event.sound === "clear" ? ": " : " · "}${event.detail}` : null}
              </span>
              {event.link && (
                // Going to look counts as seeing it, as opening the bell does
                <Link to={event.link} className="alarm-banner-view" onClick={stop}>View</Link>
              )}
            </li>
          ))}
        </ul>
        <button type="button" className="alarm-banner-btn" onClick={stop}>Stop</button>
      </div>
    );
  }

  if (pending && pending.length > 0) {
    const top = loudestEvent(pending);
    return (
      <div role="alert" className={classes(pending, true)}>
        <div className="alarm-banner-item">
          <span className="alarm-banner-icon" aria-hidden="true">{icon(top.sound)}</span>
          <span className="alarm-banner-text">{`New ${top.headline}. Tap to sound the alarm.`}</span>
          <button type="button" className="alarm-banner-btn" onClick={soundPending}>Sound</button>
          {/* On pointer down, before the page-wide tap handler would sound the held ring */}
          <button
            type="button"
            className="alarm-banner-close"
            aria-label="Dismiss"
            onPointerDown={seenNow}
            onClick={seenNow}
          >
            ×
          </button>
        </div>
      </div>
    );
  }

  return null;
}
