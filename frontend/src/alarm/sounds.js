// Alarm sounds made with the Web Audio API, so no audio files ship with the app.
export const SIREN_MAX_MS = 60000;
export const SOUND_ORDER = ['Red', 'Orange', 'Green', 'clear'];

export function loudest(sounds) {
  const ranked = sounds.filter((s) => SOUND_ORDER.includes(s));
  if (!ranked.length) return 'clear';
  return ranked.reduce((a, b) => (SOUND_ORDER.indexOf(b) < SOUND_ORDER.indexOf(a) ? b : a));
}

const NOOP = { stop() {}, done: Promise.resolve() };

// Each sound: a length in ms and a function that schedules its oscillator from `t0`.
const SOUNDS = {
  Red: { ms: SIREN_MAX_MS, build: (osc, t0) => {
    // Rising and falling siren, 1.2 s a cycle, scheduled for the whole cap up front.
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(600, t0);
    for (let t = 0; t < SIREN_MAX_MS / 1000; t += 1.2) {
      osc.frequency.linearRampToValueAtTime(1100, t0 + t + 0.6);
      osc.frequency.linearRampToValueAtTime(600, t0 + t + 1.2);
    }
  } },
  Orange: { ms: 5000, build: (osc, t0) => {
    // Two alternating tones, half a second each.
    osc.type = 'square';
    for (let i = 0; i < 10; i += 1) osc.frequency.setValueAtTime(i % 2 ? 660 : 880, t0 + i * 0.5);
  } },
  Green: { ms: 1000, build: (osc, t0) => {
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t0);
  } },
  clear: { ms: 1200, build: (osc, t0) => {
    // Calm falling pair.
    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, t0);
    osc.frequency.setValueAtTime(523, t0 + 0.6);
  } },
};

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

  const play = (sound) => {
    const spec = SOUNDS[sound];
    if (!spec || state() !== 'ready') return NOOP;
    const t0 = ctx.currentTime;
    const seconds = spec.ms / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    spec.build(osc, t0);
    // Short fade in and out so the tone does not click.
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.4, t0 + 0.03);
    gain.gain.setValueAtTime(0.4, t0 + seconds - 0.05);
    gain.gain.linearRampToValueAtTime(0, t0 + seconds);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + seconds);

    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    let timer = setTimeout(() => finish(), spec.ms);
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
