// Alarm sounds made with the Web Audio API, so no audio files ship with the app.
// An alert's sound repeats until someone presses Stop or opens a bell, and
// ends by itself after ALARM_MAX_MS; the all-clear chime plays once.
export const ALARM_MAX_MS = 3 * 60 * 1000;
export const SOUND_ORDER = ['Red', 'Orange', 'Green', 'clear'];

export function loudest(sounds) {
  const ranked = sounds.filter((s) => SOUND_ORDER.includes(s));
  if (!ranked.length) return 'clear';
  return ranked.reduce((a, b) => (SOUND_ORDER.indexOf(b) < SOUND_ORDER.indexOf(a) ? b : a));
}

const NOOP = { stop() {}, done: Promise.resolve() };
const LEVEL = 0.4;

// Each sound: one round (ms), the silence after it (gap, ms), whether it
// repeats, and a function that schedules one round's pitch from `t`.
const SOUNDS = {
  Red: { ms: 1200, gap: 0, repeats: true, build: (osc, t) => {
    // Rising and falling siren, 1.2 s a round, with no gap: one long wail
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(600, t);
    osc.frequency.linearRampToValueAtTime(1100, t + 0.6);
    osc.frequency.linearRampToValueAtTime(600, t + 1.2);
  } },
  Orange: { ms: 5000, gap: 2000, repeats: true, build: (osc, t) => {
    // Two alternating tones, half a second each.
    osc.type = 'square';
    for (let i = 0; i < 10; i += 1) osc.frequency.setValueAtTime(i % 2 ? 660 : 880, t + i * 0.5);
  } },
  Green: { ms: 1000, gap: 2000, repeats: true, build: (osc, t) => {
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
  } },
  clear: { ms: 1200, gap: 0, repeats: false, build: (osc, t) => {
    // Calm falling pair.
    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, t);
    osc.frequency.setValueAtTime(523, t + 0.6);
  } },
};

// How many rounds a sound plays, and for how long in all (ms)
export function soundLength(sound, { once = false } = {}) {
  const spec = SOUNDS[sound];
  if (!spec) return { rounds: 0, ms: 0 };
  const rounds = spec.repeats && !once
    ? Math.max(1, Math.floor((ALARM_MAX_MS + spec.gap) / (spec.ms + spec.gap)))
    : 1;
  return { rounds, ms: rounds * spec.ms + (rounds - 1) * spec.gap };
}

export function createSoundPlayer({ AudioContextClass } = {}) {
  const Ctor = AudioContextClass === undefined
    ? (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null
    : AudioContextClass;
  let ctx = null;
  if (Ctor) {
    try { ctx = new Ctor(); } catch { ctx = null; }
  }

  const state = () => {
    if (!ctx) return 'unsupported';
    return ctx.state === 'running' ? 'ready' : 'blocked';
  };

  const unlock = async () => {
    if (!ctx) return false;
    try { await ctx.resume(); } catch { /* still blocked */ }
    return state() === 'ready';
  };

  // `once` plays a single round, as the chime that turning the sound on gives
  const play = (sound, { once = false } = {}) => {
    const spec = SOUNDS[sound];
    if (!spec || state() !== 'ready') return NOOP;
    const { rounds, ms } = soundLength(sound, { once });
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    // Every round scheduled up front on the audio clock, so a hidden tab's
    // slowed timers can't stretch the gaps. Short fades so a tone doesn't click;
    // with no gap (the siren) only the first and last fade.
    gain.gain.setValueAtTime(0, t0);
    for (let i = 0; i < rounds; i += 1) {
      const start = t0 + (i * (spec.ms + spec.gap)) / 1000;
      const end = start + spec.ms / 1000;
      spec.build(osc, start);
      if (spec.gap > 0 || i === 0) {
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(LEVEL, start + 0.03);
      }
      if (spec.gap > 0 || i === rounds - 1) {
        gain.gain.setValueAtTime(LEVEL, end - 0.05);
        gain.gain.linearRampToValueAtTime(0, end);
      }
    }
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + ms / 1000);

    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    let timer = setTimeout(() => finish(), ms);
    const stop = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      try { osc.stop(); } catch { /* already stopped */ }
      try { osc.disconnect(); gain.disconnect(); } catch { /* ignore */ }
      finish();
    };
    done.then(() => { timer = null; });
    return { stop, done };
  };

  return { state, unlock, play };
}
