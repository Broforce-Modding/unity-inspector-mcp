import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

process.env.CLAUDE_SESSION_ID = 'check-test-session';
const { checkCommand } = await import('../lib/check/command.js');

const PLAN = { sequence: [{ wait: 100 }] };

async function validate(t, steps, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-command-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.check.json');
  await fs.writeFile(file, JSON.stringify({
    check: 'recorded',
    description: 'a play with a record',
    plays: [{ id: 'p', steps }],
    compare: [{ play: 'p', pair: ['head', 'base'], expected: 'match' }],
    ...extra,
  }));
  const out = path.join(dir, 'out');
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  let code;
  try {
    code = await checkCommand([file, '--out', out]);
  } finally {
    process.stderr.write = write;
  }
  const lines = written.join('').split('\n').filter((line) => line !== '');
  return { code, lines: lines.map((line) => line.replace(`${file}: `, '')), out };
}

test('a record\'s invalid setting is refused for each side before any build or launch, and nothing is written to --out', async (t) => {
  const { code, lines, out } = await validate(t, [{ command: 'simulate_input', params: PLAN, record: { name: 'r', seconds: 0.5 } }]);
  assert.equal(code, 2);
  const message = '"record.seconds" must be a number of seconds from 1 to 30 that makes whole frames at 30 a second, got 0.5';
  assert.deepEqual(lines, [`play p on head: step 1: ${message}`, `play p on base: step 1: ${message}`]);
  await assert.rejects(fs.access(out), 'a run that reached the builds or the launches would have made the folder');
});

test('a record whose seconds is a saved value is checked for its other settings and not for the seconds', async (t) => {
  const { code, lines } = await validate(t, [
    { command: 'execute_code', params: { code: 'return 3;' }, save: 'len' },
    { command: 'simulate_input', params: PLAN, record: { name: 'r', seconds: '{{len}}', box: 0.5 } },
  ]);
  assert.equal(code, 2);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^play p on (head|base): step 2: "record\.box" must be a half-size from 1 to 256/);
});

test('a play step loading capture_animations passes the check file\'s validation, which stops only at the step\'s own problem', async (t) => {
  const { code, lines } = await validate(t, [
    { command: 'execute_script', params: { path: 'capture_animations', args: { outDir: '/tmp/out', statesFile: '/tmp/states.json', player: '0' } } },
    { command: 'unload_script', params: { path: 'capture_animations' } },
    { command: 'simulate_input', params: PLAN, record: { name: 'r', seconds: 0.5 } },
  ]);
  assert.equal(code, 2);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^play p on (head|base): step 3: "record\.seconds" must be/);
});

test('a play step\'s misspelled tool or argument is refused with the check file\'s other problems, before any build or launch', async (t) => {
  const record = { command: 'simulate_input', params: PLAN, record: { name: 'r', seconds: 0.5 } };
  for (const [step, problem] of [
    [{ command: 'go_to_levle', params: { levelIndex: 0 } }, /step 1: "go_to_levle" is not a tool/],
    [{ command: 'swap_bro', params: { bro: 'Rambro', nextSpwan: true } }, /step 1: .*nextSpwan/],
  ]) {
    const { code, lines } = await validate(t, [step, record]);
    assert.equal(code, 2);
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, problem);
  }
});

test('a "notLoaded" naming no role or side of the check or a build with no DLL, or on a play that starts no game, is refused with the check file\'s other problems', async (t) => {
  const steps = [{ command: 'ping' }];
  const { code, lines } = await validate(t, steps, {
    builds: { bro: { folder: '.', into: 'BroMaker_Storage/Bro' }, off: { mask: true, into: 'Mods/Off' }, pin: { folder: '.', into: 'Config/Pin' } },
    notLoaded: ['bro', 'head.bro', 'bor', 'off', 'base.pin', 'haed.bro'],
    plays: [
      { id: 'p', steps, notLoaded: ['bro'] },
      { id: 'q', steps, notLoaded: ['bor'] },
      { id: 'r', steps, start: 'quit', notLoaded: [] },
    ],
  });
  assert.equal(code, 2);
  assert.deepEqual(lines, [
    '$.notLoaded[2]: "bor" is no role of this check',
    '$.notLoaded[3]: "off" is a mask or goes into Config/, and holds no DLL the game loads',
    '$.notLoaded[4]: "pin" is a mask or goes into Config/, and holds no DLL the game loads',
    '$.notLoaded[5]: "haed" is no side of this check (head, base)',
    '$.plays[0].notLoaded: goes only on a play that starts its own game, one with "start" or the first of a chain',
    '$.plays[1].notLoaded[0]: "bor" is no role of this check',
  ]);
});
