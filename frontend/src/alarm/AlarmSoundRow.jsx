import React from "react";
import { useAlarm } from "./AlarmContext";
import "./AlarmBanner.css";

/**
 * The alarm sound row at the top of each bell panel. `currentKeys` are the
 * alarm keys the bell shows now: turning the sound on marks them rung, so
 * only alerts that arrive afterwards ring.
 */
export default function AlarmSoundRow({ currentKeys = [] }) {
  const { soundOn, audioState, turnOn, turnOff } = useAlarm();

  if (audioState === "unsupported") {
    return <div className="alarm-sound-row">This browser can't play the alarm sound.</div>;
  }

  if (!soundOn) {
    return (
      <div className="alarm-sound-row">
        <span><span aria-hidden="true">🔔</span> Alarm sound</span>
        <button type="button" onClick={() => turnOn(currentKeys)}>Turn on</button>
      </div>
    );
  }

  // Browsers block sound after each page load until the first tap
  if (audioState === "blocked") {
    return (
      <div className="alarm-sound-row">
        <span><span aria-hidden="true">🔇</span> Alarm sound paused: tap anywhere on the page to allow it</span>
      </div>
    );
  }

  return (
    <div className="alarm-sound-row">
      <span><span aria-hidden="true">🔔</span> Alarm sound</span>
      <span className="alarm-sound-row-state">
        On · <button type="button" onClick={turnOff}>Turn off</button>
      </span>
    </div>
  );
}
