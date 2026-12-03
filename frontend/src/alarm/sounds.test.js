import { createSoundPlayer, loudest, soundLength, SOUND_ORDER, ALARM_MAX_MS } from './sounds';

function makeFake(initial = 'suspended') {
  class FakeAudioContext {
    constructor() {
      this.state = initial;
      this.currentTime = 0;
      this.destination = {};
      this.oscillators = [];
      this.resume = jest.fn(async () => { this.state = 'running'; });
      FakeAudioContext.last = this;
    }
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: { value: 0, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn() },
        connect: jest.fn(), start: jest.fn(), stop: jest.fn(), disconnect: jest.fn(),
      };
      this.oscillators.push(osc);
      return osc;
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn() },
        connect: jest.fn(), disconnect: jest.fn(),
      };
    }
  }
  return FakeAudioContext;
}

const advance = async (ms) => { jest.advanceTimersByTime(ms); await Promise.resolve(); await Promise.resolve(); };

afterEach(() => { jest.useRealTimers(); });

test('unsupported without Web Audio', async () => {
  const player = createSoundPlayer({ AudioContextClass: null });
  expect(player.state()).toBe('unsupported');
  expect(await player.unlock()).toBe(false);
  await expect(player.play('Red').done).resolves.toBeUndefined();
});

test('blocked while suspended, ready after unlock', async () => {
  const Fake = makeFake('suspended');
  const player = createSoundPlayer({ AudioContextClass: Fake });
  expect(player.state()).toBe('blocked');
  // A blocked context plays nothing.
  await player.play('Green').done;
  expect(Fake.last.oscillators).toHaveLength(0);
  expect(await player.unlock()).toBe(true);
  expect(Fake.last.resume).toHaveBeenCalled();
  expect(player.state()).toBe('ready');
});

test('an alert keeps sounding up to 3 minutes, and stop ends it sooner', async () => {
  jest.useFakeTimers();
  const Fake = makeFake('running');
  const player = createSoundPlayer({ AudioContextClass: Fake });

  const capped = player.play('Red');
  let cappedDone = false;
  capped.done.then(() => { cappedDone = true; });
  expect(Fake.last.oscillators.length).toBeGreaterThan(0);
  await advance(ALARM_MAX_MS - 1);
  expect(cappedDone).toBe(false);
  await advance(1);
  expect(cappedDone).toBe(true);

  for (const sound of ['Red', 'Orange', 'Green']) {
    const stopped = player.play(sound);
    let stoppedDone = false;
    stopped.done.then(() => { stoppedDone = true; });
    await advance(60000);
    expect(stoppedDone).toBe(false);
    stopped.stop();
    await advance(0);
    expect(stoppedDone).toBe(true);
    expect(Fake.last.oscillators[Fake.last.oscillators.length - 1].stop).toHaveBeenCalled();
  }
});

test('Moderate and Low repeat their round with a pause; the all clear plays once', async () => {
  // Orange: 5 s of beeps then 2 s quiet; Green: a 1 s chime then 2 s quiet
  expect(soundLength('Red')).toEqual({ rounds: 150, ms: ALARM_MAX_MS });
  expect(soundLength('Orange')).toEqual({ rounds: 26, ms: 26 * 5000 + 25 * 2000 });
  expect(soundLength('Green')).toEqual({ rounds: 60, ms: 60 * 1000 + 59 * 2000 });
  expect(soundLength('clear')).toEqual({ rounds: 1, ms: 1200 });
  ['Red', 'Orange', 'Green'].forEach((s) => expect(soundLength(s).ms).toBeLessThanOrEqual(ALARM_MAX_MS));

  // Every round is scheduled on the oscillator: Green sets its pitch once a round
  const Fake = makeFake('running');
  const player = createSoundPlayer({ AudioContextClass: Fake });
  player.play('Green').stop();
  expect(Fake.last.oscillators[0].frequency.setValueAtTime).toHaveBeenCalledTimes(60);
  expect(Fake.last.oscillators[0].stop).toHaveBeenCalledWith(178);
});

test('once plays a single round: the chime that turning the sound on gives', async () => {
  jest.useFakeTimers();
  const player = createSoundPlayer({ AudioContextClass: makeFake('running') });
  for (const [sound, ms] of [['Green', 1000], ['Orange', 5000], ['Red', 1200], ['clear', 1200]]) {
    let done = false;
    player.play(sound, { once: true }).done.then(() => { done = true; });
    await advance(ms - 1);
    expect(done).toBe(false);
    await advance(1);
    expect(done).toBe(true);
  }
  let clearDone = false;
  player.play('clear').done.then(() => { clearDone = true; });
  await advance(1200);
  expect(clearDone).toBe(true);
});

test('loudest picks Red over Orange over Green over clear', () => {
  expect(SOUND_ORDER).toEqual(['Red', 'Orange', 'Green', 'clear']);
  expect(loudest(['clear', 'Green', 'Orange'])).toBe('Orange');
  expect(loudest(['Green', 'clear'])).toBe('Green');
  expect(loudest(['clear', 'Red', 'Green'])).toBe('Red');
  expect(loudest(['clear'])).toBe('clear');
});
