import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { FAKE_GAME, fakeProcReader, recordingKill } from './support/fake-proc.js';

const { steamConfig, withRoot } = await import('../lib/instance.js');
const { activeUmmLog, isGameRunning, killGame, runningGameDir } = await import('../lib/game-process.js');

const isLinux = process.platform === 'linux';
const STUB_DIR = '/var/tmp/launcher-suite/gog/game';
// The kernel names a script's process after its file, while its executable is the interpreter
const STUB_SCRIPT = {
  comm: 'Broforce.x86_64',
  exe: '/usr/bin/bash',
  cmdline: ['bash', `${STUB_DIR}/Broforce.x86_64`],
  cwd: '/var/tmp/launcher-suite/instances/stub/work',
  dirs: [`${STUB_DIR}/Broforce_Data`],
  startTicks: 100,
};

test("a script named like the game is neither the user's running game nor a kill target", { skip: !isLinux }, async () => {
  const config = withRoot(steamConfig(), '/home/player/instances');
  const stop = (reader, kill) => killGame({ platform: 'linux', config, reader, kill, env: {} });

  const alone = fakeProcReader({ 700: STUB_SCRIPT });
  assert.equal(await isGameRunning(config, alone), false);
  const untouched = recordingKill({ diesOnTerm: true });
  const none = await stop(alone, untouched);
  assert.equal(none.killed, false);
  assert.deepEqual(untouched.calls.filter(call => call.signal !== 0), []);

  const beside = fakeProcReader({ 700: STUB_SCRIPT, 800: { ...FAKE_GAME, cwd: '/home/player/Broforce', startTicks: 200 } });
  const kill = recordingKill({ diesOnTerm: true });
  assert.equal((await stop(beside, kill)).killed, true);
  assert.deepEqual(kill.signalsFor(700), []);
  assert.deepEqual(kill.signalsFor(800).filter(signal => signal !== 0), ['SIGTERM']);
});

test("a Proton game is the running game and a stop signals it, never Proton's steam.exe wrapper", { skip: !isLinux }, async () => {
  const config = withRoot(steamConfig(), '/home/player/instances');
  const gameExe = '/home/player/steam/game/Broforce_beta.exe';
  const shared = {
    exe: '/steam/Proton/files/bin/wine64-preloader',
    cwd: '/home/player/steam/game',
    environ: ['WINEPREFIX=/home/player/steam/pfx'],
    dirs: ['/home/player/steam/game/Broforce_beta_Data'],
  };
  const reader = fakeProcReader({
    700: { ...shared, comm: 'steam.exe', cmdline: ['c:\\windows\\system32\\steam.exe', gameExe], startTicks: 100 },
    800: { ...shared, comm: 'Broforce_beta.e', cmdline: [`Z:${gameExe.replace(/\//g, '\\')}`], startTicks: 200 },
  });
  assert.equal(await isGameRunning(config, reader), true);

  const kill = recordingKill({ diesOnTerm: true });
  assert.equal((await killGame({ platform: 'linux', config, reader, kill, env: {} })).killed, true);
  assert.deepEqual(kill.signalsFor(700), []);
  assert.deepEqual(kill.signalsFor(800).filter(signal => signal !== 0), ['SIGTERM']);
});

const REAL_WIN_EXE = 'C:\\Games\\Broforce\\Broforce.exe';
const DECOY_WIN_EXE = 'C:\\Tools\\Broforce.exe';

test('on Windows only a Broforce.exe with its data folder is listed and killed, by pid', async () => {
  const config = withRoot(steamConfig(), '/home/player/instances');
  let realAlive = true;
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'taskkill') {
      realAlive = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    const entry = (pid, exe) => ({ pid, start: '2026-01-01T00:00:00.0000000Z', commandLine: exe, path: exe });
    const listed = [entry(11, DECOY_WIN_EXE), ...(realAlive ? [entry(22, REAL_WIN_EXE)] : [])];
    return { code: 0, stdout: JSON.stringify(listed), stderr: '' };
  };
  const fileSystem = {
    stat: async dir => {
      if (dir !== 'C:\\Games\\Broforce\\Broforce_Data') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isDirectory: () => true };
    },
  };

  assert.equal(await runningGameDir(config, { reader: fakeProcReader({}), platform: 'win32', run, fileSystem }), 'C:\\Games\\Broforce');

  const stopped = await killGame({ platform: 'win32', config, run, fileSystem, env: {}, pollMs: 1 });
  assert.equal(stopped.killed, true);
  const taskkills = calls.filter(call => call[0] === 'taskkill');
  assert.deepEqual(taskkills, [['taskkill', '/F', '/PID', '22']]);
});

test('on macOS only a game inside an app bundle with its data folder is listed and killed', async () => {
  const config = withRoot(steamConfig(), '/home/player/instances');
  const bundle = '/Applications/Broforce.app';
  let realAlive = true;
  const run = async (command, args) => {
    if (command !== 'ps') return { code: 0, stdout: '', stderr: '' };
    if (args.includes('-p')) return { code: 0, stdout: 'Broforce -logFile Log.txt\n', stderr: '' };
    const lines = ['  11 /tmp/Broforce', ...(realAlive ? [`  22 ${bundle}/Contents/MacOS/Broforce`] : [])];
    return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  };
  const fileSystem = {
    stat: async dir => {
      if (dir !== `${bundle}/Contents/Resources/Data`) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isDirectory: () => true };
    },
  };

  const pidArguments = [];
  const probe = async (command, args) => {
    if (args.includes('-p')) pidArguments.push(args[args.indexOf('-p') + 1]);
    return run(command, args);
  };
  await activeUmmLog(config, { platform: 'darwin', run: probe, fileSystem });
  assert.deepEqual(pidArguments, ['22']);

  const signals = [];
  const kill = (pid, signal) => {
    signals.push([pid, signal]);
    realAlive = false;
  };
  const stopped = await killGame({ platform: 'darwin', config, run, fileSystem, kill, env: {}, pollMs: 1 });
  assert.equal(stopped.killed, true);
  assert.deepEqual(signals, [[22, 'SIGKILL']]);
});
