import './support/session.js';
import { answerRunTestScript, answerStartState, answerTool, serverStarts, toolCalls } from './support/fake-game-server.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import diagnostics from 'diagnostics_channel';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { until } from './support/until.js';

process.env.CLAUDE_SESSION_ID = 'check-test-session';
const { checkCommand } = await import('../lib/check/command.js');
const { REPLY_MAX_CHARS } = await import('../lib/reply-bound.js');
const { setEndedWait } = await import('../lib/check/archive.js');
const { judgeIdentity } = await import('../lib/check/identity.js');

const { SCAN_MARK } = await import('../lib/check/runner.js');

const digestLine = (count, fill) => `patches ${count} ${fill.repeat(64)}`;
const playOf = (args) => /[/\\]plays[/\\]([^/\\]+)[/\\]/.exec(args.script)[1];
const passed = { success: true, passed: true, totalSteps: 1, successfulSteps: 1, results: [{ step: 1, command: 'ping', success: true, result: 5 }] };
const failedWith = (step) => ({ success: true, passed: false, totalSteps: 1, successfulSteps: 0, results: [{ step: 1, command: 'execute_code', success: false, ...step }] });
const REFUSAL = 'Nothing was run, since the clip cannot be recorded: a still is wider than the screen';

let logged = '';

async function checkDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-runner-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function runChecks(t, checks, flags = [], { dir: given = null } = {}) {
  const dir = given ?? await checkDir(t);
  const files = [];
  for (const check of checks) {
    files.push(path.join(dir, `${check.check}.check.json`));
    await fs.writeFile(files.at(-1), JSON.stringify(check));
  }
  const out = path.join(dir, 'out');
  const write = process.stderr.write;
  logged = '';
  process.stderr.write = (text) => {
    logged += text;
    return true;
  };
  let code;
  try {
    code = await checkCommand([...files, '--out', out, ...flags]);
  } finally {
    process.stderr.write = write;
  }
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  const tried = (play, side) => toolCalls.filter((call) => call.name === 'run_test_script' && playOf(call.args) === play && call.args.script.includes(`${path.sep}${side}${path.sep}`)).length;
  return { summary, out, tried, code };
}

const runCheck = (t, plays, flags) => runChecks(t, [{ check: 'c', description: 'runner retries', plays }], flags);

const rows = (summary, play) => summary.plays.filter((row) => row.play === play).map(({ side, take, status, tries, reason }) => ({ side, take, status, tries, reason }));

test('a try the server refuses as unchanging is not tried again', async (t) => {
  answerRunTestScript(() => ({ error: REFUSAL, passed: false, refused: true }));
  const { summary, tried } = await runCheck(t, [{ id: 'p', steps: [{ command: 'ping' }] }], ['--tries', '3']);

  for (const side of ['head', 'base']) assert.equal(tried('p', side), 1, `${side} ran one try`);
  assert.deepEqual(rows(summary, 'p').map(({ tries, status }) => [tries, status]), [[1, 'incomplete'], [1, 'incomplete']]);
});

test('a try whose failed step did not compile is not tried again, the error in its error text or its compiler errors', async (t) => {
  answerRunTestScript((args) => (playOf(args) === 'text'
    ? failedWith({ error: 'Compilation failed:\n(1,9): error CS1525: Unexpected symbol `}\'' })
    : failedWith({ error: 'Compilation failed', result: { compilerErrors: ['(2,4): error CS0103: The name `x\' does not exist in the current context'] } })));
  const { tried } = await runCheck(t, [{ id: 'text', steps: [{ command: 'ping' }] }, { id: 'list', steps: [{ command: 'ping' }] }], ['--tries', '3']);

  for (const play of ['text', 'list']) {
    for (const side of ['head', 'base']) assert.equal(tried(play, side), 1, `${play} on ${side} ran one try`);
  }
});

test('two tries whose errors differ only in their numbers, a decimal against a whole one included, end the take\'s tries', async (t) => {
  let calls = 0;
  answerRunTestScript(() => failedWith({ error: `the recorder had written 7 of 30 frames at ${calls++ % 2 === 0 ? 28 : 28.41} real frames a second` }));
  const { summary } = await runCheck(t, [{ id: 'p', steps: [{ command: 'ping' }] }], ['--tries', '4']);
  assert.deepEqual(rows(summary, 'p').map(({ tries }) => tries), [2, 2]);
});

test('once a take could not change, the play\'s later takes on that side are not run and its other plays are', async (t) => {
  answerRunTestScript((args) => (playOf(args) === 'p' ? { error: REFUSAL, passed: false, refused: true } : passed));
  const { summary, tried } = await runCheck(t, [{ id: 'p', steps: [{ command: 'ping' }], repeat: 2 }, { id: 'q', steps: [{ command: 'ping', save: 'x' }] }]);

  const reason = `take 1 was refused: ${REFUSAL}`;
  for (const side of ['head', 'base']) {
    assert.equal(tried('p', side), 1, `p on ${side} ran only its first take`);
    assert.deepEqual(rows(summary, 'p').filter((row) => row.side === side), [
      { side, take: 1, status: 'incomplete', tries: 1, reason: null },
      { side, take: 2, status: 'not run', tries: 0, reason },
      { side, take: 3, status: 'not run', tries: 0, reason },
    ]);
  }
  assert.deepEqual(rows(summary, 'q').map(({ status }) => status), ['complete', 'complete']);
});

test('--only leaves an expect item reading a play the run left out unjudged', async (t) => {
  answerRunTestScript(() => passed);
  const against = { on: '*', path: 'saved.x', op: 'equals', to: { play: 'q', path: 'saved.x' } };
  const { summary, out } = await runCheck(t, [
    { id: 'p', steps: [{ command: 'ping', save: 'x' }], expect: [against] },
    { id: 'q', steps: [{ command: 'ping', save: 'x' }] },
  ], ['--only', 'c/p']);

  for (const side of ['head', 'base']) {
    const play = JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', 'p', side, 'take1', 'try1', 'play.json'), 'utf8'));
    assert.deepEqual(play.expected, [{ text: 'saved.x equals to q:saved.x', holds: null, seen: null, reason: 'play "q" was left out of the run by --only' }]);
  }
  assert.deepEqual(summary.expected, { held: 0, failed: 0 });
});

test('a server whose first game_state finds its target pending on the launcher is asked again and plays once it names its instance', async (t) => {
  answerRunTestScript(() => passed);
  const reason = "the configured launcher did not answer `--help` (it did not finish within 60s), so whether it can run that instance is unknown";
  answerStartState(() => ({ success: false, message: 'This server has no target yet', instance: null, instanceReason: reason, instancePending: { retryInMs: 0 } }));
  answerTool('game_state', ({ dir }) => ({ instance: { root: dir } }));
  const { summary } = await runCheck(t, [{ id: 'p', steps: [{ command: 'ping' }] }]);

  assert.deepEqual(rows(summary, 'p').map(({ status }) => status), ['complete', 'complete']);
});

test("a failed identity check's note reads the whole log read from a server started with uncut replies, its oldest lines included", async (t) => {
  const loadError = '[FixtureMod] [Error] Failed to load assembly FixtureMod.dll';
  const content = [loadError, ...Array.from({ length: 400 }, (_, i) => `[FixtureMod] Loaded texture ${i} of the fixture's sprite sheets`)].join('\n');
  assert.ok(JSON.stringify({ success: true, content }).length > REPLY_MAX_CHARS, 'the log read passes the reply limit');

  answerRunTestScript(() => passed);
  const entry = { kind: 'Mods', name: 'Fixture Mod', source: 'stage', path: null, buildId: null, builtAt: null, masked: false, role: 'mod', record: null,
    dlls: [{ path: 'FixtureMod.dll', sha256: 'a'.repeat(64), mvid: '00000000-0000-0000-0000-000000000001' }] };
  answerTool('launch_game', ({ id, dir: instanceDir }) => {
    mkdirSync(path.join(instanceDir, 'launches', '1'), { recursive: true });
    writeFileSync(path.join(instanceDir, 'launches', '1', 'ended'), `${JSON.stringify({ endedAt: new Date().toISOString(), how: 'stop', logs: 'missing:player,umm,output' })}\n`);
    writeFileSync(path.join(instanceDir, 'composed'), `${JSON.stringify({ composed: 0, stage: null, buildSet: null, launch: 1 })}\n${JSON.stringify(entry)}\n`);
    return { success: true, instance: { seq: 1 }, runningInstances: [{ id, host: os.hostname() }] };
  });
  const loaded = { assemblies: [], modEntries: [{ folder: 'Fixture Mod', id: 'FixtureMod', path: 'Mods/Fixture Mod', assemblyName: 'FixtureMod.dll', enabled: true }] };
  answerTool('execute_code', ({ args }) => (args.code.includes('LoadedBuilds.Read()') ? { success: true, result: `${digestLine(1, 'a')}\n${JSON.stringify(loaded)}` } : undefined));
  answerTool('read_log', () => ({ success: true, content }));
  const { out } = await runCheck(t, [{ id: 'p', steps: [{ command: 'ping' }] }]);

  assert.ok(serverStarts.length > 0 && serverStarts.every((options) => options.uncutReplies === true && options.keepInstance === true), JSON.stringify(serverStarts));

  const identity = JSON.parse(await fs.readFile(path.join(out, 'launches', '1', 'identity.json'), 'utf8'));
  assert.deepEqual(identity.mismatches.map(({ file, problem }) => ({ file, problem })), [
    { file: 'Mods/Fixture Mod/FixtureMod.dll', problem: `not loaded; Unity Mod Manager's log: ${loadError}` },
  ]);
});

const checkOf = (args) => /[/\\]checks[/\\]([^/\\]+)[/\\]/.exec(args.script)[1];
const ping = [{ command: 'ping' }];

test('a Windows-build launch accounts its game output as absent and a player log it lacks as missing, a Linux launch lacking either as missing', async (t) => {
  for (const platform of ['WindowsPlayer', 'LinuxPlayer']) {
    answerRunTestScript(() => passed);
    answerTool('launch_game', ({ id, dir: instanceDir }) => {
      const archive = path.join(instanceDir, 'launches', '1');
      mkdirSync(archive, { recursive: true });
      writeFileSync(path.join(archive, 'Log.txt'), '[Fixture] Loaded\n');
      writeFileSync(path.join(archive, 'launch.log'), '[2026-01-01 00:00:00] launch: requested\n');
      writeFileSync(path.join(archive, 'ended'), `${JSON.stringify({ endedAt: new Date().toISOString(), how: 'stop', logs: 'missing:player,output' })}\n`);
      return { success: true, instance: { seq: 1 }, runningInstances: [{ id, host: os.hostname() }] };
    });
    answerTool('execute_code', ({ args }) => {
      if (args.code.includes('LoadedBuilds.Read()')) return { success: true, result: `${digestLine(1, 'a')}\n${JSON.stringify({ platform, assemblies: [], modEntries: [] })}` };
      if (args.code.endsWith('return BroMakerIssues.Frame();')) return { success: true, result: 1 };
      if (args.code.includes('BroMakerIssues.Read(')) return { success: true, result: JSON.stringify({ issues: [] }) };
      return undefined;
    });
    const { out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }]);

    const launch = JSON.parse(await fs.readFile(path.join(out, 'launches', '1', 'accounting.json'), 'utf8'));
    const output = platform === 'WindowsPlayer' ? 'absent' : 'missing';
    assert.deepEqual({ player: launch.logs.player, umm: typeof launch.logs.umm, output: launch.logs.output }, { player: 'missing', umm: 'object', output }, platform);
    const run = JSON.parse(await fs.readFile(path.join(out, 'accounting.json'), 'utf8'));
    assert.equal(run.ok, false, platform);
  }
});

function placeOnHosts() {
  const hosts = new Map();
  answerTool('launch_game', ({ id }) => {
    if (!hosts.has(id)) hosts.set(id, `h${hosts.size + 1}`);
    return { success: true, runningInstances: [{ id, host: hosts.get(id) }] };
  });
}

const idleStopped = (check) => {
  const idle = toolCalls.find((call) => call.name === 'run_test_script' && checkOf(call.args) === check)?.id;
  return toolCalls.some((call) => call.id === idle && call.name === 'stop_game' && call.args.remove !== true);
};
const callsOf = (instance) => toolCalls.filter((call) => call.id === instance && ['launch_game', 'stop_game', 'run_test_script'].includes(call.name))
  .map((call) => (call.name === 'run_test_script' ? `${checkOf(call.args)}/${playOf(call.args)}` : `${call.name} ${JSON.stringify(call.args)}`));
const launchesOf = async (out) => Promise.all((await fs.readdir(path.join(out, 'launches'))).map(async (n) => JSON.parse(await fs.readFile(path.join(out, 'launches', n, 'launch.json'), 'utf8'))));

test('a waiting instance stops its game while the only pending queue of its launch words is bound to the other host', { timeout: 60000 }, async (t) => {
  answerRunTestScript((args) => {
    if (checkOf(args) !== 'bound') return passed;
    return until(() => idleStopped('quick'), t, null, 'the idle instance stopping its game').then(() => passed);
  });
  placeOnHosts();
  const { summary, out } = await runChecks(t, [
    { check: 'bound', plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] },
    { check: 'quick', sides: ['head'], plays: [{ id: 'p', steps: ping }] },
  ], ['--instances', '2']);

  assert.ok(summary.plays.every((row) => row.status === 'complete'), JSON.stringify(summary.plays));
  const launches = await launchesOf(out);
  const idle = launches.find((launch) => launch.composition === 'quick/head').instance.id;
  const busy = launches.find((launch) => launch.composition === 'bound/head').instance.id;
  assert.deepEqual(launches.map((launch) => `${launch.composition} ${launch.reason}`).sort(), ['bound/head first', 'quick/head first']);
  assert.deepEqual(callsOf(idle), ['launch_game {"launchArgs":""}', 'quick/p', 'stop_game {}', 'stop_game {"remove":true}']);
  assert.deepEqual(callsOf(busy), ['launch_game {"launchArgs":""}', 'bound/p', 'bound/q', 'bound/p', 'bound/q', 'stop_game {}', 'stop_game {"remove":true}']);
});

test('an instance that stopped its game for a queue bound to another host launches again for it once that host has no instance left to take it', { timeout: 60000 }, async (t) => {
  answerRunTestScript((args) => {
    const play = playOf(args);
    if (checkOf(args) !== 'a') return passed;
    if (play === 'other') return failedWith({ error: 'the step failed' });
    if (play !== 'twice') return passed;
    return until(() => idleStopped('b'), t, null, 'the idle instance stopping its game')
      .then(() => ({ ...passed, cleanup: [{ step: 1, command: 'ping', success: false, error: 'the cleanup failed' }] }));
  });
  placeOnHosts();
  const ranTwice = (id) => toolCalls.some((one) => one.id === id && one.name === 'run_test_script' && playOf(one.args) === 'twice');
  answerTool('ping', ({ id }) => ({ success: true, mainThreadAnswered: !ranTwice(id) }));
  const { summary, out } = await runChecks(t, [
    { check: 'a', sides: ['head'], launch: { args: '--seed w' }, plays: [{ id: 'twice', steps: ping }, { id: 'other', steps: ping }, { id: 'third', steps: ping }] },
    { check: 'b', sides: ['head'], launch: { args: '--seed w' }, plays: [{ id: 'p', steps: ping }] },
  ], ['--instances', '2']);

  assert.deepEqual(summary.plays.map((row) => [row.check, row.play, row.status]), [['a', 'twice', 'complete'], ['a', 'other', 'incomplete'], ['a', 'third', 'complete'], ['b', 'p', 'complete']]);
  const launches = await launchesOf(out);
  assert.deepEqual(launches.map((launch) => `${launch.composition} ${launch.reason}`).sort(), ['a/head first', 'a/head first', 'a/head recover', 'b/head first']);
  const idle = launches.find((launch) => launch.composition === 'b/head').instance.id;
  const launch = '{"launchArgs":"--seed w"}';
  assert.deepEqual(callsOf(idle), [`launch_game ${launch}`, 'b/p', 'stop_game {}', `launch_game ${launch}`, 'a/other', 'a/third', 'stop_game {}', 'stop_game {"remove":true}']);
});

test('a failed launch is recorded on the machine the launcher lists its instance on whatever its state, else on the machine of the launch before it', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  let launches = 0;
  answerTool('launch_game', () => {
    launches++;
    return { success: false, message: 'the launch failed' };
  });
  answerTool('game_state', () => (launches === 2 ? { success: true, instance: { host: 'elsewhere' } } : { success: true }));
  const { out } = await runChecks(t, [
    { check: 'c', plays: [{ id: 'p', steps: ping }] },
    { check: 'd', sides: ['head'], plays: [{ id: 'p', steps: ping }] },
  ]);

  const recorded = (await launchesOf(out)).sort((a, b) => a.launch - b.launch).map((launch) => `${launch.composition} ${launch.host}`);
  assert.deepEqual(recorded, [`c/head ${os.hostname()}`, 'c/base elsewhere', 'd/head elsewhere']);
});

const answerLaunch = ({ success = true, output = '' } = {}) => answerTool('launch_game', ({ id, dir }) => {
  const archive = path.join(dir, 'launches', '1');
  mkdirSync(archive, { recursive: true });
  writeFileSync(path.join(archive, 'Player.log'), '[Fixture] Loaded\n');
  writeFileSync(path.join(archive, 'Log.txt'), '[Fixture] Loaded\n');
  writeFileSync(path.join(archive, 'launch.log'), `[2026-01-01 00:00:00] launch: requested\n${output}`);
  writeFileSync(path.join(archive, 'ended'), `${JSON.stringify({ endedAt: new Date().toISOString(), how: 'stop', logs: 'copied' })}\n`);
  return { success, ...(success ? {} : { message: 'the launch failed' }), instance: { seq: 1 }, runningInstances: [{ id, host: os.hostname() }] };
});

const answerIssues = (read) => answerTool('execute_code', ({ args }) => {
  if (args.code.endsWith('return BroMakerIssues.Frame();')) return { success: true, result: 1 };
  if (args.code.includes('BroMakerIssues.Read(')) return { success: true, result: JSON.stringify(read(args.code)) };
  return undefined;
});
const NO_ISSUES = { frame: 2, issues: [], note: null };

test('a launch whose game output logs an entry fails its accounting', async (t) => {
  answerRunTestScript(() => passed);
  const text = 'Failed to hook dlsym, ignoring it. Error: no such function: dlsym';
  answerLaunch({ output: `${text}\n` });
  answerIssues(() => NO_ISSUES);
  const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }]);

  const run = JSON.parse(await fs.readFile(path.join(out, 'accounting.json'), 'utf8'));
  assert.deepEqual({ ok: run.ok, entryTotal: run.entryTotal }, { ok: false, entryTotal: 1 });
  const launch = JSON.parse(await fs.readFile(path.join(out, 'launches', '1', 'accounting.json'), 'utf8'));
  assert.deepEqual(launch.entries, [{ source: 'output', severity: 'error', text, count: 1, frame: null }]);
  assert.equal(launch.entryCount, 1);
  assert.deepEqual(summary.accounting, { ok: false, entryTotal: 1 });
  assert.equal(summary.status, 'failed');
});

test('a launch whose Issues read did not complete fails its accounting: the game gone before the read, no read made, or a stalled frame', { timeout: 60000 }, async (t) => {
  const cases = [
    ['gone', /^the game was gone before the Issues read$/, () => {
      answerRunTestScript(() => ({ success: false, error: 'Game process died' }));
      answerLaunch();
      answerIssues(() => NO_ISSUES);
    }],
    ['unread', /^no Issues read was made before this launch ended$/, () => {
      answerRunTestScript(() => passed);
      answerLaunch({ success: false });
    }],
    ['stalled', /^the game's frame did not advance after the frame read/, () => {
      answerRunTestScript(() => passed);
      answerLaunch();
      answerIssues((code) => (code.endsWith('BroMakerIssues.Read(1);') ? { pending: true, frame: 1 } : { ...NO_ISSUES, frame: 1 }));
    }],
  ];
  for (const [name, note, arrange] of cases) {
    arrange();
    const { out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }]);

    const launch = JSON.parse(await fs.readFile(path.join(out, 'launches', '1', 'accounting.json'), 'utf8'));
    assert.match(String(launch.issuesNote), note, name);
    const run = JSON.parse(await fs.readFile(path.join(out, 'accounting.json'), 'utf8'));
    assert.equal(run.ok, false, name);
  }
});

test('a DLL in a Config build entry\'s folder raises no identity problem against the receipt\'s empty view of it', () => {
  const receipt = { entries: [{ kind: 'Config', name: 'MyMod', source: 'build-set', role: 'pin', record: null, masked: false, dlls: [] }] };
  const composition = [{ role: 'pin', into: 'Config/MyMod', folder: '/abs/pin', record: null }];
  const folderHashes = { '/abs/pin': { 'fixture.dll': 'a'.repeat(64) } };
  const { mismatches } = judgeIdentity({ launch: 1, receipt, composition, folderHashes });
  assert.deepEqual(mismatches, []);
});

test('a build "notLoaded" names that is not loaded is right though Unity Mod Manager lists no mod for it or its manifests could not be read', () => {
  const entries = [['Mods', 'mod'], ['BroMaker_Storage', 'bro']].map(([kind, role]) => ({ kind, name: 'X', source: 'build-set', role, record: null, masked: false,
    dlls: [{ path: 'X.dll', sha256: 'a'.repeat(64), mvid: '00000000-0000-0000-0000-000000000001' }] }));
  const { identity, reason, mismatches } = judgeIdentity({ launch: 1, receipt: { entries }, notLoaded: ['mod', 'bro'], manifests: { 'BroMaker_Storage/X': { error: 'not JSON' } }, loaded: { assemblies: [], modEntries: [] } });
  assert.deepEqual({ identity, reason, mismatches }, { identity: 'ok', reason: null, mismatches: [] });
});

const callerOf = () => toolCalls.at(-1).id;
const takeOf = (args) => /[/\\]take(\d+)[/\\]/.exec(args.script)[1];
const readPlay = async (out, side, k) => JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', 'p', side, 'take1', `try${k}`, 'play.json'), 'utf8'));

test('a try whose connection to the game was lost, or whose hold was lost, uses up no try and its take runs again', async (t) => {
  for (const [cause, field] of [['connection', { connectionLost: 'The connection to the game was closed while the command ran' }], ['hold', { holdLost: 'lockstep is not begun: send begin first' }]]) {
    let runs = 0;
    answerRunTestScript(() => (++runs === 1 ? { ...failedWith({ error: 'the step failed' }), ...field } : passed));
    const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }]);

    assert.deepEqual(rows(summary, 'p'), [{ side: 'head', take: 1, status: 'complete', tries: 2, reason: null }], cause);
    assert.equal((await readPlay(out, 'head', 1)).infrastructure, cause);
    assert.equal(Object.hasOwn(await readPlay(out, 'head', 2), 'infrastructure'), false, cause);
  }
});

test('a try missing a file its steps say they made is not complete, its signature naming the file', async (t) => {
  const { SCREENSHOTS_META } = await import('../lib/script-library.js');
  const record = { command: 'simulate_input', params: { sequence: [{ wait: 100 }] }, record: { name: 'r', seconds: 1, video: false, events: ['Map.Awake'], stills: [{ at: 0 }] } };
  const shot = { step: 1, command: 'take_screenshot', success: true, result: { path: '/game/screenshot_1.png', image: { path: '/game/screenshot_1-title.png', width: 1, height: 1 } } };
  const clip = { step: 1, name: 'r', sidecar: '/x/r.frames.tsv', stills: [{ first: 0, frames: 1 }], threw: 2 };
  const recorded = ['r.frames.tsv', 'r.events.tsv', 'r-still1-0-scene.png', 'r-still1-0-backdrop.png'];
  const taken = ['screenshot_1.png', 'title.png'];
  for (const [play, reply, folder, made] of [
    [{ id: 'p', steps: [record] }, { ...passed, clips: [clip] }, (args) => args.clip, recorded],
    [{ id: 'p', steps: [{ command: 'take_screenshot', image: { name: 'title' } }] }, { ...passed, results: [shot] }, (args, meta) => meta[SCREENSHOTS_META], taken],
  ]) {
    for (const lost of [...made, null]) {
      answerRunTestScript((args, meta) => {
        const dir = folder(args, meta);
        mkdirSync(dir, { recursive: true });
        for (const name of made) if (name !== lost) writeFileSync(path.join(dir, name), 'x');
        return reply;
      });
      const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [play] }]);

      const [row] = summary.plays;
      const tried = await readPlay(out, 'head', 1);
      assert.equal(tried.complete, lost === null, `without ${lost}`);
      assert.equal(row.status, lost === null ? 'complete' : 'incomplete', `without ${lost}`);
      if (lost === null) assert.equal(row.signature, null);
      else assert.match(row.signature, new RegExp(`^step 1's (screenshots|records)/${lost.replace(/\./g, '\\.')} is not in the try's folder$`));
      if (reply.clips) {
        assert.deepEqual(tried.records.map(({ name, threw }) => [name, threw]), [['r', 2]]);
        assert.match(logged, /2 declared reads of record "r" threw/);
      }
    }
  }
});

test('a pair whose reads threw alike on both takes is counted in compare.json and printed', async (t) => {
  const columns = ['frame', 'realMs', 'centerX', 'centerY', 'broX', 'broY', 'keys', 'flags', 'gameFrame', 'hp'];
  answerRunTestScript((args) => {
    writeFileSync(path.join(args.clip, 'r.frames.tsv'), `${columns.join('\t')}\n0\t0\t\t\t\t\t\t\t5\t!NullReferenceException\n1\t33\t\t\t\t\t\t\t6\t3\n`);
    return { ...passed, clips: [{ step: 1, name: 'r', sidecar: path.join(args.clip, 'r.frames.tsv'), stills: [], threw: 1 }] };
  });
  const record = { command: 'simulate_input', params: { sequence: [{ wait: 100 }] }, record: { name: 'r', seconds: 1, video: false, columns: [{ name: 'hp', of: 'bro', path: 'health' }] } };
  const { out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: [record], repeat: 1 }] }]);

  const { pairs } = JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'compare.json'), 'utf8'));
  assert.deepEqual(pairs.map(({ verdict, threw }) => [verdict, threw]), [['match', 1]]);
  assert.match(logged, /c: 1 read threw alike in p on head take 1 and p on head take 2, which compares nothing: compare\/p\/head\.take1~take2\.json/);
});

test('a run that ended on a stuck game restarts it and uses up no try, though the game answers again by the runner\'s next call', { timeout: 60000 }, async (t) => {
  let stuck = true;
  answerRunTestScript(() => {
    const first = stuck;
    stuck = false;
    return first ? { ...failedWith({ error: 'the step failed' }), mainThreadAnswered: false } : passed;
  });
  const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }]);
  assert.deepEqual(rows(summary, 'p'), [{ side: 'head', take: 1, status: 'complete', tries: 2, reason: null }]);
  assert.equal((await readPlay(out, 'head', 1)).infrastructure, 'silent');
  assert.deepEqual(summary.recoveries.map(({ launch, cause }) => [launch, cause]), [[2, 'silent']]);
});

test('a take whose game went silent on an instance its silences on two plays retire goes back to its side for another instance', { timeout: 60000 }, async (t) => {
  let silentOn = null;
  const silenced = new Set();
  answerRunTestScript((args) => {
    if (!args.script.includes(`${path.sep}head${path.sep}`)) return passed;
    silentOn ??= callerOf();
    if (callerOf() !== silentOn || silenced.has(playOf(args))) return passed;
    silenced.add(playOf(args));
    return failedWith({ error: 'the step failed' });
  });
  answerTool('ping', ({ id }) => ({ success: true, mainThreadAnswered: id !== silentOn }));
  const { summary, out } = await runChecks(t, [{ check: 'c', plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] }], ['--instances', '2']);

  for (const play of ['p', 'q']) {
    assert.deepEqual(rows(summary, play), [{ side: 'head', take: 1, status: 'complete', tries: 2, reason: null }, { side: 'base', take: 1, status: 'complete', tries: 1, reason: null }], play);
    const first = JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', play, 'head', 'take1', 'try1', 'play.json'), 'utf8'));
    assert.equal(first.infrastructure, 'silent', play);
  }
  const ranQOn = async (k) => JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', 'q', 'head', 'take1', `try${k}`, 'play.json'), 'utf8')).launch;
  assert.notEqual(await ranQOn(2), await ranQOn(1));
});

test('a play whose game stops answering on every try ends its own take, and the plays after it on the side still run on the one instance', { timeout: 60000 }, async (t) => {
  answerRunTestScript((args) => (playOf(args) === 'crash' ? failedWith({ error: 'the step failed' }) : passed));
  answerTool('ping', () => ({ success: true, mainThreadAnswered: playOf(toolCalls.findLast((call) => call.name === 'run_test_script').args) !== 'crash' }));
  const { summary } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'crash', steps: ping }, { id: 'later', steps: ping }] }], ['--instances', '1']);

  assert.deepEqual(summary.plays.map(({ play, status, tries }) => [play, status, tries]), [['crash', 'incomplete', 2], ['later', 'complete', 1]]);
  assert.match(summary.plays[0].signature, /^the game stopped answering on this play again: /);
});

test('a repeated play whose game stops answering on every take ends those takes, and the plays after it on the side still run on the one instance', { timeout: 60000 }, async (t) => {
  answerRunTestScript((args) => (playOf(args) === 'crash' ? failedWith({ error: 'the step failed' }) : passed));
  answerTool('ping', () => ({ success: true, mainThreadAnswered: playOf(toolCalls.findLast((call) => call.name === 'run_test_script').args) !== 'crash' }));
  const { summary } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'crash', steps: ping, repeat: 1 }, { id: 'later', steps: ping }] }], ['--instances', '1']);

  assert.deepEqual(summary.plays.map(({ play, take, status, tries }) => [play, take, status, tries]), [['crash', 1, 'incomplete', 2], ['crash', 2, 'incomplete', 1], ['later', 1, 'complete', 1]]);
  assert.deepEqual(summary.recoveries.map(({ retired }) => retired), [undefined, undefined, undefined]);
});

test('a recovery whose instance the two silences retired before it relaunched is counted with the others and says so', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => failedWith({ error: 'the step failed' }));
  answerTool('ping', () => ({ success: true, mainThreadAnswered: false }));
  const { summary } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] }]);

  assert.equal(summary.counts.recoveries, summary.recoveries.length);
  assert.deepEqual(summary.recoveries.map(({ launch, retired }) => ({ launch, retired })), [{ launch: 2, retired: undefined }, { launch: 3, retired: undefined }, { launch: null, retired: true }]);
  assert.equal(summary.exit, 1);
});

test('a waiting instance stops its game when the only pending queues of its launch words are one it is barred from and one another instance holds', { timeout: 60000 }, async (t) => {
  let silentOn = null;
  const silenced = new Set();
  answerRunTestScript((args) => {
    const caller = callerOf();
    if (args.script.includes(`${path.sep}head${path.sep}`)) {
      silentOn ??= caller;
      if (caller !== silentOn || silenced.has(playOf(args))) return passed;
      silenced.add(playOf(args));
      return failedWith({ error: 'the step failed' });
    }
    return until(() => silentOn !== null && toolCalls.some((call) => call.id === silentOn && call.name === 'stop_game' && call.args.remove !== true), t, null, 'the retired instance stopping its game')
      .then(() => passed);
  });
  answerTool('ping', ({ id }) => ({ success: true, mainThreadAnswered: id !== silentOn }));
  const { summary } = await runChecks(t, [{ check: 'c', plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] }], ['--instances', '2']);

  assert.deepEqual(summary.plays.map(({ play, side, status }) => [play, side, status]), [['p', 'head', 'complete'], ['q', 'head', 'complete'], ['p', 'base', 'complete'], ['q', 'base', 'complete']]);
});

test('a side runs its plays that install no patches before those that do, a play that installs none on a fresh launch once the patch table changed, and a play that installs them does not', async (t) => {
  answerRunTestScript(() => passed);
  answerTool('execute_code', ({ args }) => {
    if (args.code.includes('LoadedBuilds.Read()')) return { success: true, result: `${digestLine(270, 'a')}\n${JSON.stringify({ assemblies: [], modEntries: [] })}` };
    if (args.code.includes(SCAN_MARK)) return { success: true, result: `${digestLine(1213, 'b')}\nunreadable another game binary (build id unmapped)` };
    return undefined;
  });
  const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'h', steps: ping, frameRate: 30 }, { id: 'u', steps: ping }, { id: 'h2', steps: ping, frameRate: 30 }, { id: 'u2', steps: ping }] }]);

  assert.deepEqual(toolCalls.filter((call) => call.name === 'run_test_script').map((call) => playOf(call.args)), ['u', 'u2', 'h', 'h2']);
  assert.deepEqual(summary.plays.map((row) => row.play), ['h', 'u', 'h2', 'u2']);
  assert.deepEqual((await launchesOf(out)).sort((a, b) => a.launch - b.launch).map((launch) => launch.reason), ['first', 'unpatch']);
  const ranOn = async (play) => JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', play, 'head', 'take1', 'try1', 'play.json'), 'utf8')).launch;
  assert.deepEqual([await ranOn('u'), await ranOn('u2'), await ranOn('h'), await ranOn('h2')], [1, 2, 2, 2]);
  assert.equal(summary.counts.unpatches, 1);
});

test('a side with a play that reads what earlier plays left keeps every play before it in file order around it and restarts no game before it', async (t) => {
  answerRunTestScript(() => passed);
  answerTool('execute_code', ({ args }) => {
    if (args.code.includes('LoadedBuilds.Read()')) return { success: true, result: `${digestLine(270, 'a')}\n${JSON.stringify({ assemblies: [], modEntries: [] })}` };
    if (args.code.includes(SCAN_MARK)) return { success: true, result: `${digestLine(1213, 'b')}\ntable ${(2 ** 22 - 1) * 8} 100 0` };
    return undefined;
  });
  const { summary, out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [
    { id: 'h', steps: ping, frameRate: 30 }, { id: 'u', steps: ping }, { id: 'r', steps: ping, readsEarlierPlays: true }, { id: 'h2', steps: ping, frameRate: 30 }, { id: 'u2', steps: ping },
  ] }]);

  assert.deepEqual(toolCalls.filter((call) => call.name === 'run_test_script').map((call) => playOf(call.args)), ['u', 'h', 'r', 'u2', 'h2']);
  assert.deepEqual(summary.plays.map((row) => row.play), ['h', 'u', 'r', 'h2', 'u2']);
  const ranOn = async (play) => JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'plays', play, 'head', 'take1', 'try1', 'play.json'), 'utf8')).launch;
  assert.deepEqual([await ranOn('u'), await ranOn('h'), await ranOn('r')], [1, 1, 1]);
  assert.deepEqual((await launchesOf(out)).sort((a, b) => a.launch - b.launch).map((launch) => launch.reason), ['first', 'refresh', 'refresh']);
});

test('a side with a play that reads what earlier plays left still restarts a game another check patched before its first play', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('execute_code', ({ args }) => {
    if (args.code.includes('LoadedBuilds.Read()')) return { success: true, result: `${digestLine(270, 'a')}\n${JSON.stringify({ assemblies: [], modEntries: [] })}` };
    if (args.code.includes(SCAN_MARK)) return { success: true, result: `${digestLine(1213, 'b')}\nunreadable another game binary (build id unmapped)` };
    return undefined;
  });
  const { out } = await runChecks(t, [
    { check: 'a', sides: ['head'], plays: [{ id: 'h1', steps: ping, frameRate: 30 }, { id: 'h2', steps: ping, frameRate: 30 }, { id: 'h3', steps: ping, frameRate: 30 }] },
    { check: 'b', sides: ['head'], plays: [{ id: 'u', steps: ping }, { id: 'r', steps: ping, readsEarlierPlays: true }] },
  ]);

  assert.deepEqual(toolCalls.filter((call) => call.name === 'run_test_script').map((call) => `${checkOf(call.args)}/${playOf(call.args)}`), ['a/h1', 'a/h2', 'a/h3', 'b/u', 'b/r']);
  assert.deepEqual((await launchesOf(out)).sort((a, b) => a.launch - b.launch).map((launch) => launch.reason), ['first', 'unpatch']);
  const ranOn = async (play) => JSON.parse(await fs.readFile(path.join(out, 'checks', 'b', 'plays', play, 'head', 'take1', 'try1', 'play.json'), 'utf8')).launch;
  assert.deepEqual([await ranOn('u'), await ranOn('r')], [2, 2]);
});

test('a later take handed back to an instance whose launch has played another check reads the game before it runs', { timeout: 60000 }, async (t) => {
  let silentOn = null;
  answerRunTestScript((args) => {
    if (checkOf(args) === 'a') {
      if (takeOf(args) === '2') return passed;
      silentOn ??= callerOf();
      return { ...passed, cleanup: [{ step: 1, command: 'ping', success: false, error: 'the cleanup failed' }] };
    }
    if (playOf(args) !== 'q2') return passed;
    return until(() => silentOn !== null && toolCalls.some((call) => call.id === silentOn && call.name === 'stop_game' && call.args.remove !== true), t, null, 'the retired instance stopping its game')
      .then(() => passed);
  });
  answerTool('ping', ({ id }) => ({ success: true, mainThreadAnswered: id !== silentOn }));
  const { summary } = await runChecks(t, [
    { check: 'a', sides: ['head'], plays: [{ id: 'o', steps: ping }, { id: 'p', steps: ping, repeat: 1 }] },
    { check: 'b', sides: ['head'], plays: [{ id: 'q1', steps: ping }, { id: 'q2', steps: ping }] },
  ], ['--instances', '2']);

  assert.deepEqual(summary.plays.map((row) => [row.check, row.play, row.take, row.status]), [['a', 'o', 1, 'complete'], ['a', 'p', 1, 'complete'], ['a', 'p', 2, 'complete'], ['b', 'q1', 1, 'complete'], ['b', 'q2', 1, 'complete']]);
  const other = toolCalls.find((call) => call.name === 'run_test_script' && checkOf(call.args) === 'b').id;
  const reads = toolCalls.filter((call) => call.id === other && (call.name === 'run_test_script' || (call.name === 'execute_code' && call.args.code.includes(SCAN_MARK))))
    .map((call) => (call.name === 'execute_code' ? 'read' : `${checkOf(call.args)}/${playOf(call.args)} take${takeOf(call.args)}`));
  assert.deepEqual(reads, ['b/q1 take1', 'read', 'b/q2 take1', 'read', 'a/p take2']);
});

const numberedLaunch = (seq = 1) => ({ success: true, instance: { seq } });
const stopsWith = (answer) => answerTool('stop_game', (call) => (call.args.remove ? { success: true, removed: true } : answer(call)));
const launcherLines = '[2026-01-01 00:00:00] launch: requested\n';
const logsOf = (n) => [`launch ${n}\n`, `launch ${n}\n`, `${launcherLines}launch ${n}\n`];
const writeArchive = (dir, seq, logs = 'copied') => {
  const archive = path.join(dir, 'launches', String(seq));
  mkdirSync(archive, { recursive: true });
  const [player, umm, output] = logsOf(seq);
  for (const [name, text] of Object.entries({ 'Player.log': player, 'Log.txt': umm, 'launch.log': output, 'host-launch.log': output })) writeFileSync(path.join(archive, name), text);
  if (logs !== null) writeFileSync(path.join(archive, 'ended'), `${JSON.stringify({ endedAt: new Date().toISOString(), how: 'stop', logs })}\n`);
};
const headCheck = [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }] }];
const stopCalls = () => toolCalls.filter((call) => call.name === 'stop_game').map((call) => JSON.stringify(call.args));
const accountingOf = async (out, n) => JSON.parse(await fs.readFile(path.join(out, 'launches', String(n), 'accounting.json'), 'utf8'));
const copiedLogs = async (out, n) => Promise.all(Object.values((await accountingOf(out, n)).logs).map((log) => (log.path ? fs.readFile(path.join(out, log.path), 'utf8') : log)));

test("a run's last stop that fails once is sent again, and its instance is removed once the launch's logs are copied", { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => numberedLaunch());
  let stops = 0;
  stopsWith(({ dir }) => {
    if (++stops === 1) return { success: false, message: 'the stop timed out' };
    writeArchive(dir, 1);
    return { success: true };
  });
  const { out } = await runChecks(t, headCheck);

  assert.deepEqual(stopCalls(), ['{}', '{}', '{"remove":true}']);
  assert.deepEqual(await copiedLogs(out, 1), logsOf(1));
});

const assertKept = async ({ summary, out }, launches, status = 'failed') => {
  assert.ok(!stopCalls().includes('{"remove":true}'), stopCalls().join(' '));
  assert.equal(summary.status, status);
  assert.equal(summary.accounting.ok, false);
  assert.equal(JSON.parse(await fs.readFile(path.join(out, 'accounting.json'), 'utf8')).ok, false);
  const { id } = toolCalls[0];
  assert.match(logged, new RegExp(`\\n    instance ${id} is kept, since the logs of launch ${launches} were not all copied; \\S+${id} still holds`));
};

test("a run whose last stop fails every time keeps its instance, names it and waits for no archive", { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => numberedLaunch());
  stopsWith(() => ({ success: false, message: 'the stop timed out' }));
  const run = await runChecks(t, headCheck);

  assert.deepEqual(stopCalls(), ['{}', '{}', '{}']);
  await assertKept(run, '1');
});

test("a run whose server errors at its last stop fails its accounting and keeps its instance", { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => numberedLaunch());
  stopsWith(() => new Error('the server process exited before answering this request'));
  await assertKept(await runChecks(t, headCheck), '1');
});

test('an instance whose stopped launch has no valid ended, or a missing or cut log, is removed neither for other launch words nor at the end', { timeout: 60000 }, async (t) => {
  setEndedWait(100);
  t.after(() => setEndedWait());
  for (const logs of [null, 'missing:umm', 'cut:player']) {
    answerRunTestScript(() => passed);
    answerTool('launch_game', () => numberedLaunch());
    stopsWith(({ dir }) => {
      writeArchive(dir, 1, logs);
      return { success: true };
    });
    const run = await runChecks(t, [...headCheck, { check: 'd', sides: ['head'], launch: { args: '--seed w' }, plays: [{ id: 'p', steps: ping }] }]);

    await assertKept(run, '1');
    const [, other] = run.summary.plays;
    assert.equal(other.status, 'not run', logs);
    assert.match(other.reason, /could not be removed to launch with other launch words: .*the logs of launch 1 were not all copied/);
  }
});

const cancelLaunch = (t, leaveLogs) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => {
    setImmediate(() => process.emit('SIGHUP', 'SIGHUP'));
    return new Promise(() => {});
  });
  stopsWith(async ({ dir }) => {
    await until(() => logged.includes('launch 1 failed'), t, null, 'the canceled launch being recorded');
    leaveLogs(dir);
    return { success: true };
  });
  return runChecks(t, headCheck);
};

test('a launch canceled mid-call whose archive appears at the stop has its logs copied and accounted before its instance is removed', { timeout: 60000 }, async (t) => {
  const { summary, out } = await cancelLaunch(t, (dir) => writeArchive(dir, 1));

  assert.equal(summary.status, 'canceled');
  assert.equal(stopCalls().at(-1), '{"remove":true}');
  assert.deepEqual(await copiedLogs(out, 1), logsOf(1));
  assert.equal((await launchesOf(out))[0].seq, 1);
});

const LIVE_LOGS = ['home/unity3d/Free Lives/Broforce/Player.log', 'profile/UMM/Core/Log.txt', 'launch.log'];
const writeLive = (dir, texts = logsOf(1)) => {
  for (const [at, text] of texts.entries()) {
    if (text === null) continue;
    mkdirSync(path.dirname(path.join(dir, LIVE_LOGS[at])), { recursive: true });
    writeFileSync(path.join(dir, LIVE_LOGS[at]), text);
  }
};

test('a launch canceled mid-call whose stop brings its live logs home and no archive has them copied and accounted before its instance is removed', { timeout: 60000 }, async (t) => {
  const { out } = await cancelLaunch(t, writeLive);

  assert.deepEqual(await copiedLogs(out, 1), logsOf(1));
  assert.equal(stopCalls().at(-1), '{"remove":true}');
});

const [player, umm, output] = logsOf(1);
for (const [lacks, texts] of [
  ['Log.txt', [player, null, output]],
  ['Player.log and Log.txt', [null, null, launcherLines]],
  ['game output', [player, umm, launcherLines]],
]) {
  test(`a launch canceled mid-call whose stop brings home no ${lacks} has the live logs that came copied and keeps its instance`, { timeout: 60000 }, async (t) => {
    const run = await cancelLaunch(t, (dir) => writeLive(dir, texts));

    await assertKept(run, '1', 'canceled');
    assert.deepEqual(await copiedLogs(run.out, 1), texts.map((text) => (text === null || text === launcherLines ? 'missing' : text)));
    assert.equal(await fs.readFile(path.join(run.out, 'launches', '1', 'logs', 'launch.log'), 'utf8'), texts[2]);
  });
}

test("a failed launch's live logs are in the run folder before the next launch on its instance clears them", { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  let launches = 0;
  answerTool('launch_game', ({ dir }) => {
    if (++launches === 1) return { success: false, state: 'no-port', message: 'no port was written' };
    for (const log of LIVE_LOGS) rmSync(path.join(dir, log));
    return numberedLaunch(2);
  });
  stopsWith(({ dir }) => {
    if (launches === 1) writeLive(dir);
    else writeArchive(dir, 2);
    return { success: true };
  });
  const { out } = await runCheck(t, [{ id: 'p', steps: ping }]);

  for (const n of [1, 2]) assert.deepEqual(await copiedLogs(out, n), logsOf(n));
  assert.deepEqual(stopCalls(), ['{}', '{}', '{"remove":true}']);
});

test("a restart that started nothing, canceled or unable to stop the game, is not accounted the last game's live logs", { timeout: 60000 }, async (t) => {
  for (const [live, restarted] of [
    [`${output}[2026-01-01 00:01:00] stop: done\n`, () => {
      setImmediate(() => process.emit('SIGHUP', 'SIGHUP'));
      return new Promise(() => {});
    }],
    ['the newest part of launch 1\'s output\n', () => ({ success: false, state: 'stop-failed', message: 'the game could not be stopped' })],
  ]) {
    answerRunTestScript(() => ({ ...passed, cleanup: [{ step: 1, command: 'ping', success: false, error: 'the cleanup failed' }] }));
    answerTool('launch_game', ({ args }) => (args.restart ? restarted() : numberedLaunch()));
    stopsWith(({ dir }) => {
      writeArchive(dir, 1);
      writeLive(dir, [player, umm, live]);
      return { success: true };
    });
    const { out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] }]);

    assert.equal((await launchesOf(out)).length, 2, live);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(out, 'accounting.json'), 'utf8')).launches, [1], live);
    assert.equal(stopCalls().at(-1), '{"remove":true}', live);
  }
});

test('two launches whose games one stop ends each get their own archive', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => ({ ...passed, cleanup: [{ step: 1, command: 'ping', success: false, error: 'the cleanup failed' }] }));
  answerTool('launch_game', ({ args }) => (args.restart ? { success: false, state: 'no-port', message: 'no port was written' } : numberedLaunch()));
  stopsWith(({ dir }) => {
    writeArchive(dir, 1);
    writeArchive(dir, 2);
    return { success: true };
  });
  const { out } = await runChecks(t, [{ check: 'c', sides: ['head'], plays: [{ id: 'p', steps: ping }, { id: 'q', steps: ping }] }]);

  for (const n of [1, 2]) assert.deepEqual(await copiedLogs(out, n), logsOf(n));
  assert.deepEqual(stopCalls(), ['{}', '{"remove":true}']);
});

test('a launch that failed with its game already dead is stopped before its logs are read', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => ({ success: false, state: 'no-process', message: 'the game exited', instance: { seq: 1 } }));
  stopsWith(({ dir }) => {
    writeArchive(dir, 1);
    return { success: true };
  });
  const { out } = await runChecks(t, headCheck);

  assert.deepEqual(await copiedLogs(out, 1), logsOf(1));
});

test('a launch whose call the server errored on is stopped and has its logs copied before its instance is removed', { timeout: 60000 }, async (t) => {
  answerRunTestScript(() => passed);
  answerTool('launch_game', () => new Error('the server process exited before answering this request'));
  stopsWith(({ dir }) => {
    writeArchive(dir, 1);
    return { success: true };
  });
  const { summary, out } = await runChecks(t, headCheck);

  assert.equal(summary.status, 'failed');
  assert.deepEqual(stopCalls(), ['{}', '{"remove":true}']);
  assert.deepEqual(await copiedLogs(out, 1), logsOf(1));
});

test('a run stopped while its builds run ends every builder, waits for each to clean up, builds nothing more and is canceled', { timeout: 120000 }, async (t) => {
  const dir = await checkDir(t);
  const builder = path.join(dir, 'builder.mjs');
  await fs.writeFile(builder, `import fs from 'fs';
const at = (what) => ${JSON.stringify(dir)} + '/' + what + '-' + process.argv[4];
process.on('SIGTERM', () => setImmediate(() => { fs.writeFileSync(at('cleaned'), ''); process.exit(143); }));
fs.writeFileSync(at('started'), '');
setInterval(() => { if (!fs.existsSync(at('started'))) process.exit(1); }, 100);
`);
  process.env.BROFORCE_BUILD_CMD = `'${process.execPath}' '${builder}'`;
  const found = async (what) => (await fs.readdir(dir)).filter((name) => name.startsWith(`${what}-`)).sort();
  t.after(() => { delete process.env.BROFORCE_BUILD_CMD; });
  answerRunTestScript(() => passed);
  const plays = [{ id: 'p', steps: ping }];
  const running = runChecks(t, [
    { check: 'c', sides: ['head'], subject: 'one', builds: { one: { repo: 'A', commit: 'r1' }, two: { repo: 'B', commit: 'r2' }, after: { repo: 'C', commit: 'r3', with: ['one'] } }, plays },
    { check: 'd', sides: ['head'], builds: { mod: { repo: 'D', commit: 'r4' } }, plays },
  ], [], { dir });
  await until(async () => (await found('started')).length === 2, t, running, 'both builders running');
  process.emit('SIGTERM', 'SIGTERM');
  const { summary, code } = await running;

  assert.deepEqual([await found('started'), await found('cleaned')], [['started-r1', 'started-r2'], ['cleaned-r1', 'cleaned-r2']]);
  assert.deepEqual([summary.status, summary.exit, code, summary.parts.run.reason], ['canceled', 1, 1, 'SIGTERM arrived'], logged);
  assert.notEqual(summary.endedAt, null);
  assert.deepEqual(summary.plays.map(({ check, status, reason }) => [check, status, reason]), [['c', 'not run', 'SIGTERM arrived'], ['d', 'not run', 'SIGTERM arrived']]);
  assert.equal(serverStarts.length, 0);
});

test('a run stopped after one of its builds failed prints that failure and none of the builds the stop ended', { timeout: 120000 }, async (t) => {
  const dir = await checkDir(t);
  const builder = path.join(dir, 'builder.mjs');
  await fs.writeFile(builder, `if (process.argv[4] === 'r1') {
  console.error('no such target');
  process.exit(1);
}
setInterval(() => {}, 1000);
`);
  process.env.BROFORCE_BUILD_CMD = `'${process.execPath}' '${builder}'`;
  const spawned = ({ process: child }) => child.once('close', () => {
    if (child.spawnargs.includes('r1')) setImmediate(() => process.emit('SIGTERM', 'SIGTERM'));
  });
  diagnostics.subscribe('child_process', spawned);
  t.after(() => {
    diagnostics.unsubscribe('child_process', spawned);
    delete process.env.BROFORCE_BUILD_CMD;
  });
  answerRunTestScript(() => passed);
  const { summary } = await runChecks(t, [{ check: 'c', sides: ['head'], subject: 'one', builds: { one: { repo: 'A', commit: 'r1' }, two: { repo: 'B', commit: 'r2' } }, plays: [{ id: 'p', steps: ping }] }], [], { dir });

  assert.match(logged, /\nThe build of one on head at r1 failed: .*\nno such target\n/s);
  assert.doesNotMatch(logged, /at r2 failed/);
  assert.deepEqual([summary.status, summary.exit, summary.parts.run.reason], ['canceled', 1, 'SIGTERM arrived'], logged);
});

test('a pair from two machines compares its values, and is incomparable only when it expects differ', { timeout: 60000 }, async (t) => {
  const plays = ['same', 'free', 'moved'].map((id) => ({ id, start: 'new', steps: [{ command: 'ping', save: 'x' }] }));
  answerRunTestScript((args) => {
    const head = args.script.includes(`${path.sep}head${path.sep}`);
    return { ...passed, results: [{ step: 1, command: 'ping', success: true, result: head && playOf(args) !== 'same' ? 6 : 5 }] };
  });
  let launches = 0;
  answerTool('launch_game', ({ id }) => ({ success: true, runningInstances: [{ id, host: ++launches <= plays.length ? 'h1' : 'h2' }] }));
  const compare = Object.entries({ same: 'match', free: 'either', moved: 'differ' }).map(([play, expected]) => ({ play, pair: ['head', 'base'], expected }));
  const { out } = await runChecks(t, [{ check: 'c', plays, compare }]);

  const { pairs } = JSON.parse(await fs.readFile(path.join(out, 'checks', 'c', 'compare.json'), 'utf8'));
  assert.deepEqual(pairs.map(({ a, b, verdict, ok }) => [a.play, a.host, b.host, verdict, ok]), [
    ['same', 'h1', 'h2', 'match', true], ['free', 'h1', 'h2', 'differs', true], ['moved', 'h1', 'h2', 'incomparable', false],
  ]);
});

async function composeRefusedMod(t) {
  const dir = await checkDir(t);
  mkdirSync(path.join(dir, 'mod'));
  writeFileSync(path.join(dir, 'mod', 'M.dll'), 'dll');
  const dll = { path: 'M.dll', sha256: createHash('sha256').update('dll').digest('hex'), mvid: '00000000-0000-0000-0000-000000000001' };
  const entry = { kind: 'Mods', name: 'M', source: 'build-set', path: null, buildId: null, builtAt: null, masked: false, role: 'mod', record: null, dlls: [dll] };
  const allowed = new Set();
  let seq = 0;
  answerRunTestScript((args) => {
    if (playOf(args).startsWith('allow')) allowed.add(callerOf());
    if (playOf(args) === 'allow-fails') return failedWith({ error: 'the step failed' });
    return playOf(args) === 'dirty' ? { ...passed, cleanup: [{ step: 1, command: 'ping', success: false, error: 'the cleanup failed' }] } : passed;
  });
  answerTool('launch_game', ({ id, dir: instanceDir }) => {
    mkdirSync(instanceDir, { recursive: true });
    writeFileSync(path.join(instanceDir, 'composed'), `${JSON.stringify({ composed: 0, stage: null, buildSet: null, launch: ++seq })}\n${JSON.stringify(entry)}\n`);
    return { success: true, instance: { seq }, runningInstances: [{ id, host: os.hostname() }] };
  });
  answerTool('stop_game', ({ args, id }) => {
    if (args.remove) allowed.delete(id);
    return undefined;
  });
  answerTool('execute_code', ({ args, id }) => {
    if (!args.code.includes('LoadedBuilds.Read()')) return undefined;
    const assemblies = allowed.has(id) ? [{ kind: 'Mods', folder: 'M', path: 'M.dll', location: 'Mods/M/M.dll', via: 'direct', mvid: dll.mvid, sha256: dll.sha256, error: null }] : [];
    return { success: true, result: `${digestLine(1, 'a')}\n${JSON.stringify({ assemblies, modEntries: [{ folder: 'M', id: 'M', path: 'Mods/M', assemblyName: 'M.dll', enabled: true }] })}` };
  });
  return { dir, builds: { mod: { folder: 'mod', into: 'Mods/M' } } };
}
const launchList = async (out) => (await launchesOf(out)).sort((a, b) => a.launch - b.launch).map((launch) => `${launch.composition} ${launch.reason} ${launch.identity}`);
const allowChain = [{ id: 'allow', steps: ping }, { id: 'loads', steps: ping, start: 'quit', notLoaded: [] }];

test('a chain whose first game does not load a build "notLoaded" names and whose quit start loads it plays through, a recovery after it keeps the quit start\'s list, and each side after it starts on a new instance', { timeout: 60000 }, async (t) => {
  const { dir, builds } = await composeRefusedMod(t);
  const { summary, out } = await runChecks(t, [
    { check: 'a', sides: ['head'], builds, notLoaded: ['mod'], plays: [...allowChain, { id: 'dirty', steps: ping }, { id: 'last', steps: ping }] },
    { check: 'b', builds, notLoaded: ['mod'], plays: [allowChain[0]] },
  ], [], { dir });

  assert.deepEqual(await launchList(out), ['a/head first ok', 'a/head quit ok', 'a/head recover ok', 'b/head new ok', 'b/base new ok']);
  assert.deepEqual(summary.plays.map(({ play, status }) => [play, status]), ['allow', 'loads', 'dirty', 'last', 'allow', 'allow'].map((play) => [play, 'complete']));
  const marks = await Promise.all([1, 2, 3].map(async (n) => JSON.parse(await fs.readFile(path.join(out, 'launches', String(n), 'identity.json'), 'utf8')).entries[0].notLoaded));
  assert.deepEqual(marks, [true, undefined, undefined]);
});

test('a build "notLoaded" names on one side fails its launch there when it loads, and on the other side when it does not', { timeout: 60000 }, async (t) => {
  const { dir, builds } = await composeRefusedMod(t);
  const { summary, out } = await runChecks(t, [{ check: 'a', builds, notLoaded: ['head.mod'], plays: [allowChain[0], { id: 'loads', steps: ping, start: 'quit' }] }], [], { dir });

  assert.deepEqual(await launchList(out), ['a/head first ok', 'a/head quit mismatch', 'a/base new mismatch']);
  const { identity, mismatches } = JSON.parse(await fs.readFile(path.join(out, 'launches', '2', 'identity.json'), 'utf8'));
  assert.deepEqual({ identity, mismatches }, { identity: 'mismatch', mismatches: [{ role: 'mod', file: 'Mods/M/M.dll', problem: 'the check names its build under "notLoaded", but it loaded' }] });
  assert.deepEqual(summary.plays.map(({ play, status }) => [play, status]), [['allow', 'complete'], ['loads', 'not run'], ['allow', 'not run'], ['loads', 'not run']]);
});

test('checks on the same builds that give "notLoaded" share no game, though a chain stopped before the play with its own list, and a check giving none after one starts on a new instance', { timeout: 60000 }, async (t) => {
  const { dir, builds } = await composeRefusedMod(t);
  const p = { id: 'p', steps: ping };
  const { summary, out } = await runChecks(t, [
    { check: 'a', sides: ['head'], builds, notLoaded: ['mod'], plays: [{ id: 'allow-fails', steps: ping }, allowChain[1]] },
    { check: 'b', sides: ['head'], builds, notLoaded: ['mod'], plays: [p] },
    { check: 'd', sides: ['head'], builds, plays: [{ ...p, start: 'new', notLoaded: ['mod'] }] },
    { check: 'c', sides: ['head'], builds, plays: [p] },
  ], [], { dir });

  assert.deepEqual(await launchList(out), ['a/head first ok', 'b/head new ok', 'd/head new ok', 'c/head new mismatch']);
  assert.deepEqual(summary.plays.map(({ play, status }) => [play, status]), [['allow-fails', 'incomplete'], ['loads', 'not run'], ['p', 'complete'], ['p', 'complete'], ['p', 'not run']]);
});
