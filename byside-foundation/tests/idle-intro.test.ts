import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdleIntroLoop } from '../original-ui/idle-intro.mjs';

function holdPlayback() {
  const turns: { signal: AbortSignal; finish: () => void }[] = [];
  function play(signal: AbortSignal, onStart: () => void) {
    return new Promise<void>(resolve => {
      turns.push({ signal, finish: resolve });
      signal.addEventListener('abort', () => resolve(), { once: true });
      onStart();
    });
  }
  return { turns, play };
}

test('an explicit exit starts one intro and repeats only after playback plus the interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { turns, play } = holdPlayback();
  const phases: string[] = [];
  const intro = createIdleIntroLoop(play, phase => phases.push(phase), 300);
  intro.setAvailable(true);
  t.mock.timers.tick(1000);
  assert.equal(turns.length, 0, 'an idle page does not announce itself on load');

  intro.start();
  intro.start();
  assert.equal(turns.length, 1);
  assert.equal(phases.at(-1), 'playing');
  t.mock.timers.tick(1000);
  assert.equal(turns.length, 1, 'a long clip cannot cause overlapping playback');
  turns[0].finish();
  await Promise.resolve();
  t.mock.timers.tick(299);
  assert.equal(turns.length, 1);
  t.mock.timers.tick(1);
  assert.equal(turns.length, 2);

  intro.stop();
  assert.equal(turns[1].signal.aborted, true);
  assert.equal(phases.at(-1), 'off');
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(turns.length, 2, 'an interrupted clip cannot restart an ended loop');
});

test('busy tabletop or voice playback interrupts the intro and waits before resuming', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { turns, play } = holdPlayback();
  const intro = createIdleIntroLoop(play, () => {}, 300);
  intro.start();
  assert.equal(turns.length, 0, 'wait for confirmation that the desk is idle');
  intro.setAvailable(true);
  assert.equal(turns.length, 1);
  intro.setAvailable(false);
  assert.equal(turns[0].signal.aborted, true);
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(turns.length, 1);
  intro.setAvailable(true);
  t.mock.timers.tick(299);
  assert.equal(turns.length, 1);
  t.mock.timers.tick(1);
  assert.equal(turns.length, 2);
  intro.stop();
});

test('a failed clip stops the timer and can be retried with another click', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const phases: string[] = [];
  const intro = createIdleIntroLoop(async () => {
    attempts++;
    throw new Error('media unavailable');
  }, phase => phases.push(phase), 300);
  intro.setAvailable(true);
  intro.start();
  await Promise.resolve();
  assert.equal(phases.at(-1), 'error');
  t.mock.timers.tick(1000);
  assert.equal(attempts, 1);
  intro.start();
  assert.equal(attempts, 2);
  intro.stop();
});
