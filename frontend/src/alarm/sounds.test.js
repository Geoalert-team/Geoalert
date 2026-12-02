import { createSoundPlayer, loudest, SOUND_ORDER, SIREN_MAX_MS } from './sounds';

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

test('Red keeps playing up to 60 s and stop ends it', async () => {
  jest.useFakeTimers();
  const Fake = makeFake('running');
  const player = createSoundPlayer({ AudioContextClass: Fake });

  const capped = player.play('Red');
  let cappedDone = false;
  capped.done.then(() => { cappedDone = true; });
  expect(Fake.last.oscillators.length).toBeGreaterThan(0);
  await advance(SIREN_MAX_MS - 1);
  expect(cappedDone).toBe(false);
  await advance(1);
  expect(cappedDone).toBe(true);

  const stopped = player.play('Red');
  let stoppedDone = false;
  stopped.done.then(() => { stoppedDone = true; });
  await advance(5000);
  expect(stoppedDone).toBe(false);
  stopped.stop();
  await advance(0);
  expect(stoppedDone).toBe(true);
  expect(Fake.last.oscillators[Fake.last.oscillators.length - 1].stop).toHaveBeenCalled();
});

test('Orange lasts about 5 s, Green about 1 s', async () => {
  jest.useFakeTimers();
  const player = createSoundPlayer({ AudioContextClass: makeFake('running') });
  for (const [sound, ms] of [['Orange', 5000], ['Green', 1000], ['clear', 1200]]) {
    let done = false;
    player.play(sound).done.then(() => { done = true; });
    await advance(ms - 1);
    expect(done).toBe(false);
    await advance(ms);
    expect(done).toBe(true);
  }
});

test('loudest picks Red over Orange over Green over clear', () => {
  expect(SOUND_ORDER).toEqual(['Red', 'Orange', 'Green', 'clear']);
  expect(loudest(['clear', 'Green', 'Orange'])).toBe('Orange');
  expect(loudest(['Green', 'clear'])).toBe('Green');
  expect(loudest(['clear', 'Red', 'Green'])).toBe('Red');
  expect(loudest(['clear'])).toBe('clear');
});
