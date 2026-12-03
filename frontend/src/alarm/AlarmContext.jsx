import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import { createSoundPlayer, loudest, SOUND_ORDER } from "./sounds";
import { claim, hasRung, markRung, readSoundOn, SOUND_KEY, writeSoundOn } from "./memory";
import { ALARM_SEEN_PARAM, pushRingEvent, seenAlarmKey } from "./ringRules";
import { markSeen } from "../push/pushClient";

/**
 * The alarm for the whole app. It sits in App.jsx above the routes because
 * every page renders its own navbar, so the bells remount on each navigation
 * while a ringing siren and its banner must carry on. The bells hand it
 * events; it owns the sounds, the "already rang" memory, held rings and the
 * banner (AlarmBanner.jsx).
 */

// A ring held while audio is blocked still plays on the first tap if it is younger than this
export const HELD_MS = 2 * 60 * 1000;
const GESTURES = ["pointerdown", "keydown", "touchend"];

const noop = () => {};

// Without a provider (a bell rendered on its own, as in its tests) nothing rings
const SILENT = {
  soundOn: false,
  audioState: "unsupported",
  ringing: null,
  pending: null,
  turnOn: async () => {},
  turnOff: noop,
  offer: async () => {},
  stop: noop,
  seenNow: noop,
  soundPending: noop,
  seed: noop,
  firstLoad: () => true,
  loaded: noop,
};

const AlarmContext = createContext(SILENT);

// The list plus any events whose key it doesn't have yet
function addEvents(list, events) {
  const out = [...(list || [])];
  for (const event of events) {
    if (!out.some((e) => e.key === event.key)) out.push(event);
  }
  return out;
}

// Held events each keep the time they were held, since holds merge across tabs
function addHeld(held, events, at) {
  const out = [...(held || [])];
  for (const event of events) {
    if (!out.some((h) => h.event.key === event.key)) out.push({ event, at });
  }
  return out;
}

// The key a tapped push left in the address (already marked as rung), taken
// out again with a replace navigation so the router's location stays in step
function DropSeenParam() {
  const location = useLocation();
  const navigate = useNavigate();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    const params = new URLSearchParams(location.search);
    if (!params.has(ALARM_SEEN_PARAM)) return;
    params.delete(ALARM_SEEN_PARAM);
    const search = params.toString();
    navigate(
      { pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [location, navigate]);
  return null;
}

// Only this tab may ring the key. A failed lock must not silence an alert:
// fall back to the plain check, as browsers without locks do.
async function claimKey(key) {
  try {
    return await claim(key);
  } catch {
    if (hasRung(key)) return false;
    markRung([key]);
    return true;
  }
}

export function AlarmProvider({ children, player: injected, channelName = "geoalert-alarm" }) {
  // A tapped push opened this page: that alert was seen on the lock screen.
  // Marked as rung here, while the provider first renders, before any bell
  // can offer it.
  const [seenKey] = useState(() => {
    const key = typeof window !== "undefined" ? seenAlarmKey(window.location.search) : null;
    if (key) markRung([key]);
    return key;
  });
  const inRouter = useInRouterContext();
  // One player for the app's lifetime; tests pass their own
  const [player] = useState(() => injected || createSoundPlayer());
  const [soundOn, setSoundOn] = useState(readSoundOn);
  const [audioState, setAudioState] = useState(() => player.state());
  const [ringing, setRinging] = useState(null);
  const [pending, setPending] = useState(null);

  // Copies the window, channel and worker handlers read, since they outlive a render
  const soundOnRef = useRef(soundOn);
  const audioRef = useRef(audioState);
  const ringingRef = useRef(null);
  const heldRef = useRef(null); // [{ event, at }], never empty
  const playingRef = useRef(null); // { sound, handle }
  const channelRef = useRef(null);
  const tapTimer = useRef(null);
  const loadedRef = useRef(new Set());

  const showRinging = useCallback((events) => {
    ringingRef.current = events;
    setRinging(events);
  }, []);

  const hold = useCallback((held) => {
    const next = held && held.length > 0 ? held : null;
    heldRef.current = next;
    setPending(next ? next.map((h) => h.event) : null);
  }, []);

  const refreshAudio = useCallback(() => {
    const next = player.state();
    if (next === audioRef.current) return;
    audioRef.current = next;
    setAudioState(next);
  }, [player]);

  const stopSound = useCallback(() => {
    const playing = playingRef.current;
    playingRef.current = null;
    if (playing) playing.handle.stop();
  }, []);

  // The loudest of the new events, unless something louder is still sounding
  const sound = useCallback((events) => {
    const next = loudest(events.map((e) => e.sound));
    const playing = playingRef.current;
    if (playing && SOUND_ORDER.indexOf(playing.sound) < SOUND_ORDER.indexOf(next)) return;
    stopSound();
    const entry = { sound: next, handle: player.play(next) };
    playingRef.current = entry;
    entry.handle.done.then(() => {
      if (playingRef.current === entry) playingRef.current = null;
    });
  }, [player, stopSound]);

  // Only this tab makes the sound; the others show the banner
  const ring = useCallback((events) => {
    sound(events);
    showRinging(addEvents(ringingRef.current, events));
    if (channelRef.current) channelRef.current.postMessage({ type: "ringing", events });
  }, [sound, showRinging]);

  // Ends the sound, the banner and any held ring. Tells the other tabs,
  // unless the stop came from one of them. A stop here (Stop, or opening a
  // bell) means the person has seen what rang, so this device's reminder
  // pushes for it stop too.
  const end = useCallback((tellOthers) => {
    clearTimeout(tapTimer.current);
    const showing = ringingRef.current || heldRef.current;
    if (tellOthers && showing) {
      markSeen([...(ringingRef.current || []), ...(heldRef.current || []).map((h) => h.event)].map((e) => e.key));
    }
    stopSound();
    if (ringingRef.current) showRinging(null);
    if (heldRef.current) hold(null);
    if (tellOthers && showing && channelRef.current) channelRef.current.postMessage({ type: "stop" });
  }, [stopSound, showRinging, hold]);

  const stop = useCallback(() => end(true), [end]);

  // Opening a bell counts as seeing its alerts: the ring stops, and the
  // alerts it shows (`keys`, their alarm keys) send this device no more
  // reminders. A pointer or key handler passes its event, not keys.
  const seenNow = useCallback((keys) => {
    end(true);
    if (Array.isArray(keys) && keys.length > 0) markSeen(keys);
  }, [end]);

  // Held events still fresh ring (the loudest plays); stale ones are dropped without a sound
  const playHeld = useCallback(() => {
    const held = heldRef.current;
    if (!held) return;
    const now = Date.now();
    const fresh = held.filter((h) => now - h.at < HELD_MS);
    if (fresh.length < held.length) hold(fresh);
    if (fresh.length === 0 || player.state() !== "ready") return;
    hold(null);
    ring(fresh.map((h) => h.event));
  }, [player, hold, ring]);

  const offer = useCallback(async (events) => {
    if (!soundOnRef.current || !events || events.length === 0) return;
    const claimed = [];
    for (const event of events) {
      if (await claimKey(event.key)) claimed.push(event);
    }
    if (claimed.length === 0) return;
    if (player.state() === "blocked") {
      hold(addHeld(heldRef.current, claimed, Date.now()));
      // This tab won the claim but can't sound it: a ready tab can
      if (channelRef.current) channelRef.current.postMessage({ type: "pending", events: claimed });
    } else {
      ring(claimed);
    }
  }, [player, hold, ring]);

  // Another tab holds a ring it can't sound. A ready tab sounds it, and the
  // relay claim lets only one ready tab do so. A blocked tab holds it too,
  // so a tap in any tab plays it.
  const takeOver = useCallback(async (events) => {
    if (!soundOnRef.current) return;
    const state = player.state();
    if (state === "blocked") {
      hold(addHeld(heldRef.current, events, Date.now()));
      return;
    }
    if (state !== "ready") return;
    const won = [];
    for (const event of events) {
      if (await claimKey(`relay:${event.key}`)) won.push(event);
    }
    if (won.length > 0) ring(won);
  }, [player, hold, ring]);

  // Another tab is sounding these: show them here silently, and never ring them again from a hold
  const othersRinging = useCallback((events) => {
    const keys = new Set(events.map((e) => e.key));
    if (heldRef.current) hold(heldRef.current.filter((h) => !keys.has(h.event.key)));
    showRinging(addEvents(ringingRef.current, events));
  }, [hold, showRinging]);

  // A click handler: the click is what lets the browser start audio
  const turnOn = useCallback(async (currentKeys = []) => {
    try {
      await player.unlock();
    } catch {
      // still blocked; the first tap on the page unlocks it
    }
    // What the bell shows now is already known, so none of it rings
    markRung(currentKeys);
    writeSoundOn(true);
    soundOnRef.current = true;
    setSoundOn(true);
    refreshAudio();
    // One chime to show it works; alerts themselves repeat until Stop
    player.play("Green", { once: true });
  }, [player, refreshAudio]);

  const turnOff = useCallback(() => {
    writeSoundOn(false);
    soundOnRef.current = false;
    setSoundOn(false);
    end(true);
  }, [end]);

  // The banner's Sound button. A screen reader's click comes without a
  // pointerdown, so the button plays the held ring itself.
  const soundPending = useCallback(async () => {
    try {
      await player.unlock();
    } catch {
      // still blocked
    }
    refreshAudio();
    playHeld();
  }, [player, refreshAudio, playHeld]);

  const seed = useCallback((keys) => markRung(keys), []);
  const firstLoad = useCallback((audience) => !loadedRef.current.has(audience), []);
  const loaded = useCallback((audience) => { loadedRef.current.add(audience); }, []);

  // Any tap, click or key press unlocks audio. A held ring waits for the next
  // tick, so a click that opens the bell can call seenNow() first and nothing plays.
  useEffect(() => {
    function onGesture(e) {
      if (e.type === "keydown" && e.key === "Escape") {
        end(true);
        return;
      }
      // Audio is only woken for someone who turned the sound on
      const unlocking = (soundOnRef.current && player.state() === "blocked"
        ? player.unlock() : Promise.resolve()).catch(noop);
      unlocking.then(refreshAudio);
      if (!heldRef.current) return;
      clearTimeout(tapTimer.current);
      tapTimer.current = setTimeout(() => { unlocking.then(playHeld); }, 0);
    }
    GESTURES.forEach((type) => window.addEventListener(type, onGesture));
    return () => {
      GESTURES.forEach((type) => window.removeEventListener(type, onGesture));
      clearTimeout(tapTimer.current);
    };
  }, [player, end, refreshAudio, playHeld]);

  // The sound setting is one for the whole browser: turning it on or off in
  // another tab changes it here too, and turning it off ends a ring here
  useEffect(() => {
    function onStorage(e) {
      if (e.key !== SOUND_KEY && e.key !== null) return;
      const on = e.key === SOUND_KEY ? e.newValue === "on" : readSoundOn();
      if (on === soundOnRef.current) return;
      soundOnRef.current = on;
      setSoundOn(on);
      if (!on) end(false);
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [end]);

  // Other GeoAlert tabs: a ring there shows the banner here, silently; a ring
  // held there is sounded or held here; Stop anywhere ends it everywhere
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    let channel;
    try {
      channel = new BroadcastChannel(channelName);
    } catch {
      return undefined;
    }
    channelRef.current = channel;
    channel.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "ringing" && Array.isArray(msg.events)) {
        othersRinging(msg.events);
      } else if (msg.type === "pending" && Array.isArray(msg.events)) {
        takeOver(msg.events);
      } else if (msg.type === "stop") {
        end(false);
      }
    };
    return () => {
      channelRef.current = null;
      channel.close();
    };
  }, [channelName, othersRinging, takeOver, end]);

  // The push worker tells open tabs about a push, so they ring straight away
  useEffect(() => {
    const worker = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!worker || typeof worker.addEventListener !== "function") return undefined;
    function onMessage(e) {
      const data = e.data;
      if (!data || data.type !== "geoalert-alarm" || !data.alarm || typeof data.alarm !== "object") return;
      offer([pushRingEvent(data)]);
    }
    worker.addEventListener("message", onMessage);
    return () => worker.removeEventListener("message", onMessage);
  }, [offer]);

  // Nothing keeps sounding once the app is gone
  useEffect(() => stopSound, [stopSound]);

  const value = useMemo(() => ({
    soundOn,
    audioState,
    ringing,
    pending,
    turnOn,
    turnOff,
    offer,
    stop,
    seenNow,
    soundPending,
    seed,
    firstLoad,
    loaded,
  }), [soundOn, audioState, ringing, pending, turnOn, turnOff, offer, stop, seenNow, soundPending, seed, firstLoad, loaded]);

  return (
    <AlarmContext.Provider value={value}>
      {inRouter && seenKey && <DropSeenParam />}
      {children}
    </AlarmContext.Provider>
  );
}

export function useAlarm() {
  return useContext(AlarmContext);
}
