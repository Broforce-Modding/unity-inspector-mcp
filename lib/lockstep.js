import { LEVEL_SEED_RUN_CLOCK_END_CODE } from './script-include.js';
import { LOCKSTEP_MAX_ADVANCE_FRAMES } from './unity-client.js';

export const LOCKSTEP_FPS = 30;
export const MAX_FRAME_RATE = 512;
const ADVANCE_TARGET_MS = 400;
export const FIRST_ADVANCE_FRAMES = 4;

export const framesOf = (ms, rate = LOCKSTEP_FPS) => Math.round((ms * rate) / 1000);

export const lacksLockstep = (err) => /Unknown method: lockstep/.test(err.message);

export async function letRunClockGo(client, hold) {
  if (!hold.runClock) return;
  hold.runClock = false;
  let problem;
  try {
    const ended = await client.sendCommand('execute_code', { code: LEVEL_SEED_RUN_CLOCK_END_CODE });
    problem = ended?.success === false ? `The run's real clock was not let go, so its frame rate was not checked: ${ended.error ?? 'execute_code failed'}`
      : ended?.result === hold.rate ? null : `The game ran at a capture frame rate of ${JSON.stringify(ended?.result ?? null)}, not the run's ${hold.rate}, so the run did not hold its frame rate`;
  } catch (err) {
    problem = `The run's real clock was not let go, so its frame rate was not checked: ${err.message}`;
  }
  if (problem) hold.clockProblem = problem;
}

export async function lockstep(client, action, params = {}) {
  const reply = await client.sendCommand('lockstep', { action, ...params });
  if (reply?.success !== true) throw new Error(`lockstep ${action} was refused: ${reply?.error ?? 'the mod answered no success'}`);
  return reply;
}

// The mod runs no other connection's command until an advance answers, the shutdown teardown's included
export function advancePace(now = Date.now) {
  let size = FIRST_ADVANCE_FRAMES;
  let started = 0;
  return {
    frames(left) {
      started = now();
      return Math.max(1, Math.min(left, size));
    },
    ran() {
      const took = now() - started;
      size = took > ADVANCE_TARGET_MS ? Math.max(1, Math.floor(size / 2)) : Math.min(LOCKSTEP_MAX_ADVANCE_FRAMES, size * 2);
    },
  };
}

export async function advanceFrames(client, frames, pace = advancePace(), ended = null) {
  for (let left = frames; left > 0;) {
    const step = pace.frames(left);
    await lockstep(client, 'advance', { frames: step });
    pace.ran();
    left -= step;
    if (await ended?.()) return;
  }
}
