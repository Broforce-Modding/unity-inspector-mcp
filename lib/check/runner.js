import { createHash, randomUUID } from 'crypto';
import { readdirSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { tokenizeCommand } from '../command-line.js';
import { compareCheck } from '../compare.js';
import { judgeExpect } from '../compare/expect.js';
import { startGameServer } from '../game-server.js';
import { LAUNCH_LABELS_META, withRoot } from '../instance.js';
import { normalizeMessage } from '../log-delta.js';
import { classSource } from '../script-include.js';
import { SCREENSHOTS_META, failureLine } from '../script-library.js';
import { STALE_CODE_NOTICE_START } from '../stale-code.js';
import { LAUNCHER_STAMP, accountLaunch } from './accounting.js';
import { serverCheckout } from './code-copy.js';
import { copyLaunchArchive, copyLogs } from './archive.js';
import { resolveBuilds, writeBuildSet } from './builds.js';
import { LOG_NAMES } from './format/archive.js';
import { chainStart, playSides } from './format/check-file.js';
import { validateKeptBuild } from './format/kept-build.js';
import { validateReceipt } from './format/receipt.js';
import { validatePlay } from './format/results.js';
import { isPlainObject } from './format/shape.js';
import { judgeIdentity } from './identity.js';
import { readIssues } from './issues.js';
import { leftovers } from './leftovers.js';
import { writePlayScript } from './play-script.js';
import { playKey, sortPlays } from './play-sorts.js';
import { countedTry, writeRunFile } from './run-file.js';
import { sha256File, tryOutputs } from './try-files.js';

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const GAME_GONE = /Game process died|game likely crashed|Game is not running/;
const KILL_CODE = 'System.Diagnostics.Process.GetCurrentProcess().Kill();';
const GONE_STATES = new Set(['no-port', 'no-process']);
const KILLED_WAIT_MS = 135000;
const IDENTITY_RANK = { ok: 0, unknown: 1, mismatch: 2 };
const STOPPED_STATES = new Set(['cap-reached', 'stopped']);
const END_STOP_TRIES = 3;
const CAP_PAUSE_MS = 60000;
const PENDING_ASKS = 3;
const INFRASTRUCTURE_REPEATS = 3;
const INFRASTRUCTURE_TRIES = 10;
const PENDING_ASK_MARGIN_MS = 1000;
const REFRESH_SLOTS = 2 ** 22;
const TABLE_SLOTS_MIN = 2 ** 16;
const TABLE_SLOTS_MAX = 2 ** 29;
const LOG_LINES_KEPT = 5;
const FILES_NAMED = 3;
const LINES_SHOWN = 10;
const ITEMS_SHOWN = 5;
const TEXT_SHOWN = 200;
const TRY_ERRORS_SHOWN = 2;
const NAMES_SHOWN = 40;
const LOG_SEVERITIES = ['exception', 'error', 'warning', 'flood'];
const CLOCK_CODE = 'return UnityEngine.Time.frameCount + " " + UnityEngine.Time.realtimeSinceStartup.ToString("R", System.Globalization.CultureInfo.InvariantCulture);';
export const SCAN_MARK = '// check runner object-table read';
const PATCH_DIGEST_CODE = [
  'string patchDigest;',
  'try {',
  '  System.Collections.Generic.List<string> patchEntries = new System.Collections.Generic.List<string>();',
  '  foreach (System.Reflection.MethodBase patchedMethod in HarmonyLib.Harmony.GetAllPatchedMethods()) {',
  '    HarmonyLib.Patches patchInfo = HarmonyLib.Harmony.GetPatchInfo(patchedMethod);',
  '    if (patchInfo == null || patchInfo.Owners.Count == 0) continue;',
  '    System.Collections.Generic.List<string> patchOwners = new System.Collections.Generic.List<string>(patchInfo.Owners);',
  '    patchOwners.Sort(System.StringComparer.Ordinal);',
  '    patchEntries.Add(HarmonyLib.GeneralExtensions.FullDescription(patchedMethod) + " " + string.Join(",", patchOwners.ToArray()));',
  '  }',
  '  patchEntries.Sort(System.StringComparer.Ordinal);',
  '  byte[] patchHash = new System.Security.Cryptography.SHA256Managed().ComputeHash(System.Text.Encoding.UTF8.GetBytes(string.Join("\\n", patchEntries.ToArray())));',
  '  patchDigest = "patches " + patchEntries.Count + " " + System.BitConverter.ToString(patchHash).Replace("-", "").ToLowerInvariant();',
  '} catch (System.Exception patchError) {',
  '  patchDigest = "unreadable patches: " + patchError.Message.Replace(\'\\n\', \' \');',
  '}',
].join('\n');
// Fixed addresses of the one Linux build (non-PIE) whose build id this checks; reading an unmapped address crashes the game, so every range is checked against /proc/self/maps first
export const SCAN_CODE = [
  SCAN_MARK,
  PATCH_DIGEST_CODE,
  'System.Func<string> tableRead = () => {',
  '  string tableMaps;',
  '  try { tableMaps = System.IO.File.ReadAllText("/proc/self/maps"); } catch (System.Exception tableError) { return "unreadable /proc/self/maps: " + tableError.Message; }',
  '  System.Collections.Generic.List<ulong[]> tableRanges = new System.Collections.Generic.List<ulong[]>();',
  '  foreach (string line in tableMaps.Split(\'\\n\')) {',
  '    string[] fields = line.Split(\' \');',
  '    if (fields.Length < 2 || fields[1].Length < 1 || fields[1][0] != \'r\') continue;',
  '    string[] bounds = fields[0].Split(\'-\');',
  '    if (bounds.Length == 2) tableRanges.Add(new ulong[] { System.Convert.ToUInt64(bounds[0], 16), System.Convert.ToUInt64(bounds[1], 16) });',
  '  }',
  '  System.Func<ulong, ulong, bool> tableReadable = (at, length) => {',
  '    if (at + length < at) return false;',
  '    foreach (ulong[] range in tableRanges) if (at >= range[0] && at + length <= range[1]) return true;',
  '    return false;',
  '  };',
  '  if (!tableReadable(0x4002bcUL, 20UL)) return "unreadable another game binary (build id unmapped)";',
  '  System.Text.StringBuilder tableBuildId = new System.Text.StringBuilder();',
  '  for (int i = 0; i < 20; i++) tableBuildId.Append(System.Runtime.InteropServices.Marshal.ReadByte(new System.IntPtr(0x4002bcL + i)).ToString("x2"));',
  '  if (tableBuildId.ToString() != "01301665574134862e392ff04ba781dbbb849100") return "unreadable another game binary (build id " + tableBuildId + ")";',
  '  if (!tableReadable(0x24e1fd0UL, 8UL)) return "unreadable the table pointer at 0x24e1fd0";',
  '  long tableHeader = System.Runtime.InteropServices.Marshal.ReadInt64(new System.IntPtr(0x24e1fd0L));',
  '  if (!tableReadable((ulong)tableHeader, 20UL)) return "unreadable the table header at 0x" + tableHeader.ToString("x");',
  '  System.IntPtr tableAt = new System.IntPtr(tableHeader);',
  '  return "table " + (uint)System.Runtime.InteropServices.Marshal.ReadInt32(tableAt, 8) + " " + (uint)System.Runtime.InteropServices.Marshal.ReadInt32(tableAt, 12) + " " + (uint)System.Runtime.InteropServices.Marshal.ReadInt32(tableAt, 16);',
  '};',
  'return patchDigest + "\\n" + tableRead();',
].join('\n');

const log = (line) => {
  try { process.stderr.write(`${line}\n`); } catch {}
};

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.part`, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(`${file}.part`, file);
}

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

const splitDigest = (text) => {
  const at = text.indexOf('\n');
  const line = at === -1 ? text : text.slice(0, at);
  const [, count, hash] = /^patches (\d+) ([0-9a-f]{64})$/.exec(line) ?? [];
  const digest = hash ? { count: Number(count), hash } : { error: line.startsWith('unreadable ') ? line : `the read answered ${JSON.stringify(line)}, not a patch digest` };
  return { digest, rest: at === -1 ? null : text.slice(at + 1) };
};

const unplayed = (row) => (row.tries > 0 ? 'incomplete' : 'not run');

const shown = (text) => {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > TEXT_SHOWN ? `${line.slice(0, TEXT_SHOWN)}…` : line;
};

const slashed = (name) => name.split(path.sep).join('/');

const replyError = (reply, what) => {
  if (reply?.success === false || typeof reply?.error === 'string') return reply.error ?? `${what} failed`;
  if (reply?.mainThreadAnswered === false) return "the game's main thread did not answer";
  return null;
};

export async function runChecks({ checks, values, argv, out, server = serverCheckout() }) {
  const run = {
    runId: randomUUID(),
    startedAt: new Date(),
    canceled: null,
    summarized: false,
    earlySummary: null,
    failure: null,
    stopped: null,
    stoppedExit: null,
    stale: null,
    launches: [],
    nextLaunch: 1,
    capWaitMs: 0,
    recoveries: [],
    timing: { buildMs: 0, launchMs: 0, pickMs: 0 },
    picks: 0,
    tries: 0,
    tryMs: new Map(),
    pairs: [],
    left: [],
  };
  const only = values.only === undefined ? null : new Set(values.only.split(','));
  const defaultTries = values.tries === undefined ? 1 : Number(values.tries);
  const capWaitMs = (values['cap-wait'] === undefined ? 30 : Number(values['cap-wait'])) * 60000;
  const labels = Object.fromEntries((values.label ?? []).map((label) => [label.slice(0, label.indexOf('=')), label.slice(label.indexOf('=') + 1)]));
  const activeCalls = new Set();
  const buildStop = new AbortController();
  const stopping = () => run.canceled ?? run.failure ?? run.stopped ?? run.stale;
  const stopReason = () => (run.canceled ? `${run.canceled} arrived` : run.stale ? 'a server ran stale code' : run.failure ? 'the runner failed' : run.stopped ?? 'the run stopped');
  const accounts = { issues: new Map(), launches: [], unread: [], missing: [], groups: [] };
  const failures = [];
  const judge = async (owner, point, handler, launch = null) => {
    try {
      const value = (await handler()) ?? {};
      if (value.ok === false) failures.push({ owner, point, launch, threw: false, reason: value.reason ?? null });
      return value;
    } catch (err) {
      failures.push({ owner, point, launch, threw: true, reason: `threw: ${err.message}` });
      return {};
    }
  };

  const wakers = new Set();
  const pickers = new Set();
  const changed = () => {
    for (const picker of [...pickers]) picker();
  };
  const wake = () => {
    for (const waker of [...wakers]) waker();
    changed();
  };
  const halt = (why) => {
    for (const active of activeCalls) {
      if (!active.cancellable || active.canceledBy) continue;
      active.canceledBy = why;
      active.sent.cancel(`${why} at the check run`);
    }
    wake();
  };

  let sorts = new Map();
  const labelsOf = (first, takes) => {
    const named = (key) => [...new Set([first, ...takes].map((row) => row[key]))].join(',');
    const counts = ['film', 'replay'].map((sort) => [sort, takes.filter((row) => sorts.get(playKey(row)) === sort).length]).filter(([, count]) => count > 0);
    return [`check=${named('check')}`, `side=${named('side')}`, ...(counts.length > 0 ? [`play=${counts.map((each) => each.join(':')).join(',')}`] : [])].join(' ');
  };
  const labelsMeta = ({ lastLaunch }, launch) => ({ [LAUNCH_LABELS_META]: { launch, stop: lastLaunch ? labelsOf(lastLaunch.first, [...lastLaunch.takes]) : undefined } });

  const instances = [];
  const unaccounted = (instance) => instance.uncopied.some((one) => !one.accounted);

  const summaryOf = ({ compare, afterSummary, early = false }) => {
    const rows = checks.flatMap((check) => check.rows).map((row) => (!early ? row
      : row.inFlight ? { ...row, status: 'canceled', signature: 'canceled' }
        : row.status === 'pending' ? { ...row, status: unplayed(row), reason: stopReason() } : row));
    const expected = {
      held: rows.reduce((sum, row) => sum + row.expected.held, 0),
      failed: rows.reduce((sum, row) => sum + row.expected.failed, 0),
    };
    const sides = {};
    for (const side of [...new Set(checks.flatMap((check) => check.sides))]) {
      const named = new Set(rows.filter((row) => row.side === side).flatMap((row) => row.launches));
      const launches = [...run.launches].sort((a, b) => a.n - b.n).filter((record) => record.side === side || named.has(record.n) || record.ended.includes(side));
      const gamed = launches.filter((record) => record.ranGame || record.identity !== 'unknown');
      const worst = gamed.reduce((found, record) => (IDENTITY_RANK[record.identity] > IDENTITY_RANK[found] ? record.identity : found), gamed.length > 0 ? 'ok' : 'unknown');
      sides[side] = { label: labels[side] ?? side, launches: launches.map((record) => record.n), identity: worst in IDENTITY_RANK ? worst : 'unknown' };
    }
    const complete = rows.filter((row) => row.status === 'complete').length;
    const proven = run.launches.filter((record) => record.identity === 'ok').length;
    const ended = [run.canceled && `${run.canceled} arrived`, run.failure?.split('\n')[0], run.stopped, run.stale].filter(Boolean);
    const part = (owner, failing, judged, figures) => {
      const own = failures.filter((failure) => failure.owner === owner);
      const errors = own.filter((failure) => failure.threw).map(({ launch: n, point, reason }) => `${n === null ? '' : `launch ${n}'s `}${point} ${reason}`);
      return { ok: failing || own.length > 0 ? false : judged ? true : null, ...figures, ...(errors.length > 0 ? { errors } : {}) };
    };
    const parts = {
      plays: part(null, complete < rows.length, rows.length > 0, { complete, selected: rows.length }),
      expected: part('expect', expected.failed > 0, expected.held > 0, expected),
      comparisons: part('comparer', compare?.ok === false, run.pairs.length > 0, { pairs: run.pairs.length, unexpected: run.pairs.filter((pair) => !pair.ok).length }),
      logs: part('launch-accounting', afterSummary.accounting?.ok === false, afterSummary.accounting !== undefined && accounts.launches.length > 0, {
        entries: accounts.launches.reduce((sum, launch) => sum + launch.entryCount, 0),
        missing: accounts.missing,
        unread: [...accounts.unread].sort((a, b) => a - b),
      }),
      builds: part('loaded-builds', false, proven > 0, {
        launches: run.launches.length,
        proven,
        unproven: failures.filter((failure) => failure.owner === 'loaded-builds').map((failure) => failure.launch).sort((a, b) => a - b),
      }),
      restarts: part(null, run.recoveries.length > 0, run.tries > 0, { recoveries: run.recoveries.length }),
      leftovers: part('leftover-check', afterSummary.leftovers?.ok === false, run.left.length > 0, {
        instances: run.left.length,
        left: run.left.filter((one) => one.ok === false).length,
        unread: run.left.filter((one) => one.residue === null).length,
      }),
      run: part(null, ended.length > 0, true, { reason: ended.join('; ') || null }),
    };
    return {
      runId: run.runId,
      status: 'failed',
      exit: EXIT_FAILED,
      parts,
      checks: checks.map((check) => ({ id: check.id, file: check.file, sha256: check.sha256 ?? null })),
      server,
      argv,
      startedAt: run.startedAt.toISOString(),
      endedAt: null,
      instances: instances.map((instance) => ({ slot: instance.slot, id: instance.id, endedAt: instance.endedAt?.toISOString() ?? null })),
      sides,
      plays: rows.map(({ check, play, side, take, status, expected: counts, tries, signature, reason, frameRate }) => ({ check, play, side, take, status, expected: counts, tries, signature, reason, frameRate })),
      expected,
      recoveries: run.recoveries,
      timing: run.timing,
      counts: {
        plays: new Set(rows.map((row) => `${row.check}/${row.play}`)).size,
        takes: rows.filter((row) => row.tries > 0).length,
        notRun: rows.filter((row) => row.status === 'not run').length,
        tries: run.tries,
        launches: run.launches.length,
        switches: run.launches.filter((record) => record.reason === 'switch').length,
        recoveries: run.recoveries.length,
        refreshes: run.launches.filter((record) => record.reason === 'refresh').length,
        unpatches: run.launches.filter((record) => record.reason === 'unpatch').length,
        picks: run.picks,
        capWaitMs: run.capWaitMs,
      },
      compare,
      accounting: null,
      leftovers: null,
      ...afterSummary,
    };
  };

  const onSignal = (signal) => {
    if (run.canceled || run.summarized) return;
    run.canceled = signal;
    log(`${signal} arrived: canceling the running builds and calls and ending the run`);
    buildStop.abort();
    // A kill of every process of the run can follow the signal by seconds
    run.earlySummary = (async () => {
      try {
        await writeJson(path.join(out, 'summary.json'), { ...summaryOf({ compare: null, afterSummary: {}, early: true }), status: 'canceled', exit: EXIT_FAILED });
      } catch (err) {
        log(`Writing the summary at ${signal} failed: ${err.message}`);
      }
    })();
    halt(`${signal} arrived`);
    for (const instance of instances) {
      if (!unaccounted(instance) && !instance.launching) continue;
      instance.stoppedAtSignal = callTool(instance, 'stop_game', {}, { cancellable: false, meta: labelsMeta(instance) }).then(
        ({ reply }) => { if (reply.success === false) log(`stop_game on instance ${instance.id} at ${signal}: ${reply.message ?? reply.error ?? 'stop_game failed'}`); },
        (err) => log(`stop_game on instance ${instance.id} at ${signal}: ${err.message}`),
      );
    }
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);

  const fail = (err) => {
    run.failure ??= err.stack ?? err.message;
    log(`The check run failed: ${err.stack ?? err.message}`);
    halt('the runner failed');
  };

  const callTool = async (instance, tool, args, { cancellable = true, meta = null } = {}) => {
    if (cancellable && (run.canceled || run.stale)) return { canceled: run.canceled ? `${run.canceled} arrived` : 'a stale-code notice arrived', refused: true };
    const active = { sent: instance.server.request('tools/call', { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) }), cancellable, canceledBy: null };
    activeCalls.add(active);
    const message = await active.sent.answered;
    activeCalls.delete(active);
    if (message === null) {
      if (active.canceledBy) return { canceled: active.canceledBy };
      throw new Error(`The server of instance ${instance.id} ended before it answered ${tool}`);
    }
    if (message.error) throw new Error(`${tool} on instance ${instance.id}: ${message.error.message ?? JSON.stringify(message.error)}`);
    const [text = '', ...notices] = (message.result?.content ?? []).filter((item) => item?.type === 'text').map((item) => item.text);
    let reply = null;
    try {
      reply = JSON.parse(text);
    } catch {}
    if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) reply = { success: false, error: text.replace(/^Error: /, '') || 'the reply was empty' };
    for (const notice of notices) {
      log(`instance ${instance.id}: ${notice}`);
      if (notice.startsWith(STALE_CODE_NOTICE_START)) {
        run.stale ??= notice;
        wake();
      }
    }
    if (GAME_GONE.test(String(reply.error ?? reply.message ?? ''))) instance.gone = true;
    return { reply };
  };

  const callReply = async (instance, tool, args, { cancellable = true } = {}) => {
    const answer = await callTool(instance, tool, args, { cancellable });
    if (answer.canceled) throw new Error(`${tool} was canceled: ${answer.canceled}`);
    return answer.reply;
  };

  const beforeStop = (instance, { cancellable = true } = {}) => judge('launch-accounting', 'beforeStop', async () => {
    const stash = `${instance.id}\u0000${instance.launched.n}`;
    const read = instance.gone
      ? { issues: null, note: 'the game was gone before the Issues read', ok: false }
      : await readIssues((code) => callReply(instance, 'execute_code', { code }, { cancellable }));
    accounts.issues.set(stash, read);
  }, instance.launched.n);

  const claimArchives = (instance) => {
    const unnumbered = instance.uncopied.filter((one) => !one.accounted && one.seq === null);
    const taken = new Set(instance.uncopied.map((one) => one.seq));
    let archived = [];
    try {
      archived = readdirSync(path.join(instance.dir, 'launches')).filter((name) => /^\d+$/.test(name)).map(Number)
        .filter((seq) => seq > (instance.lastSeq ?? -1) && !taken.has(seq)).sort((a, b) => a - b);
    } catch {}
    for (const [at, launched] of unnumbered.entries()) {
      const seq = at === unnumbered.length - 1 ? archived.slice(at).at(-1) : archived[at];
      if (seq !== undefined) instance.lastSeq = launched.seq = seq;
    }
  };

  const afterStop = (instance, launched, stoppedAt = Date.now()) => judge('launch-accounting', 'afterStop', async () => {
    const { dir, host } = instance;
    if (launched.seq === null) claimArchives(instance);
    launched.accounted = true;
    const settle = () => { instance.uncopied = instance.uncopied.filter((one) => one !== launched); };
    const stash = `${instance.id}\u0000${launched.n}`;
    const read = accounts.issues.get(stash) ?? { issues: null, note: 'no Issues read was made before this launch ended', ok: false };
    accounts.issues.delete(stash);

    const { n, folder, seq } = launched;
    const destDir = path.join(folder, 'logs');
    const live = seq === null && !launched.ok ? withRoot({ id: instance.id, isAgentInstance: true }, instance.instancesRoot) : null;
    let launchLog = null;
    if (live) {
      if (stoppedAt === null) return undefined;
      const read = (file) => fs.readFile(file, 'latin1').catch((err) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      launchLog = await read(live.launchLog);
      const last = instance.lastLogs && await read(path.join(instance.lastLogs, 'launch.log'));
      // Every launch past the launcher's refusals empties launch.log first, and all else only appends to it
      if (!launched.mayRun || launchLog === null || (last && launchLog.startsWith(last))) {
        settle();
        return undefined;
      }
    }
    if (launched.written && launched.written.seq !== seq) {
      launched.written.seq = seq;
      await writeJson(launched.file, launched.written);
    }

    let logs = Object.fromEntries(LOG_NAMES.map((name) => [name, 'missing']));
    let texts = null;
    if (seq !== null || live) {
      ({ logs, how: launched.how } = live
        ? await copyLogs({ sources: { 'Player.log': live.playerLog, 'Log.txt': live.ummLog, 'launch.log': live.launchLog }, lost: launchLog.split('\n').some((line) => line.trim() && !LAUNCHER_STAMP.test(line)) ? [] : ['output'], destDir, resultsRoot: out })
        : await copyLaunchArchive({ instanceDir: dir, seq, destDir, resultsRoot: out, placed: host !== os.hostname(), stoppedAt }));
      instance.lastLogs = destDir;
      texts = {};
      for (const name of LOG_NAMES) texts[name] = logs[name] === 'missing' ? null : await fs.readFile(path.join(out, logs[name].path), 'utf-8');
    }
    // The Windows player writes no output a launcher sees
    if (launched.platform === 'WindowsPlayer' && logs.output === 'missing') logs.output = 'absent';

    const accounting = accountLaunch({ launch: n, logs, texts, issues: read.issues, issuesNote: read.note });
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'accounting.json'), `${JSON.stringify(accounting, null, 2)}\n`);
    accounts.launches.push(accounting);
    if (!read.ok) accounts.unread.push(n);

    const missing = LOG_NAMES.filter((name) => accounting.logs[name] === 'missing');
    if (missing.length === 0) settle();
    const counts = [
      accounting.entryCount > 0 ? `${accounting.entryCount} log ${accounting.entryCount === 1 ? 'entry or Issue' : 'entries or Issues'}` : null,
      missing.length > 0 ? `${missing.length} missing ${missing.length === 1 ? 'log' : 'logs'} (${missing.join(', ')})` : null,
    ].filter(Boolean);
    const reasons = [
      counts.length > 0 ? `launch ${n} has ${counts.join(' and ')}` : null,
      read.ok ? null : `launch ${n}'s Issues list was not read in full: ${read.note}`,
    ].filter(Boolean);
    return reasons.length === 0 ? undefined : { ok: false, reason: reasons.join('; ') };
  }, launched.n);

  const sendStop = async (instance, args, failed, atEnd) => {
    for (let tries = 1; ; tries++) {
      let failure;
      try {
        const { reply, canceled } = await callTool(instance, 'stop_game', args, { cancellable: !atEnd, meta: labelsMeta(instance) });
        failure = reply === undefined ? `stop_game was canceled: ${canceled}` : failed(reply) ? String(reply.message ?? reply.error ?? 'stop_game failed') : null;
      } catch (err) {
        if (!atEnd) throw err;
        failure = err.message;
      }
      if (failure === null || !atEnd) return failure;
      log(`stop_game ${JSON.stringify(args)} on instance ${instance.id}, try ${tries} of ${END_STOP_TRIES}: ${failure}`);
      if (tries === END_STOP_TRIES) return failure;
    }
  };

  const stopInstance = async (instance, { atEnd = false } = {}) => {
    await instance.stoppedAtSignal;
    if (!unaccounted(instance)) return null;
    if (instance.launched && !instance.launched.beforeStopped && !instance.stoppedAtSignal) {
      await beforeStop(instance, { cancellable: !atEnd });
      instance.launched.beforeStopped = true;
    }
    const failed = await sendStop(instance, {}, (reply) => reply.success === false, atEnd);
    if (failed !== null && !atEnd) return failed;
    instance.launched = null;
    const stoppedAt = failed === null ? Date.now() : null;
    for (const launched of instance.uncopied.filter((one) => !one.accounted)) await afterStop(instance, launched, stoppedAt);
    return null;
  };

  const keptFor = ({ id, dir, uncopied }) => `instance ${id} is kept, since the logs of launch ${uncopied.map((one) => one.n).join(', ')} were not all copied; ${dir} still holds what it has of them`;

  const removeInstance = async (instance, { atEnd = false } = {}) => {
    const stopped = await stopInstance(instance, { atEnd });
    if (stopped !== null) return stopped;
    if (instance.uncopied.length > 0) {
      if (atEnd) log(keptFor(instance));
      return keptFor(instance);
    }
    const failed = await sendStop(instance, { remove: true }, (reply) => reply.success === false || reply.removed !== true, atEnd);
    if (failed !== null) return failed;
    instance.words = null;
    instance.lastSeq = null;
    instance.lastLogs = null;
    instance.lastLaunch = null;
    return null;
  };

  const removeFor = async (instance, queue, purpose) => {
    const failed = await removeInstance(instance);
    if (failed === null || stopping()) return;
    const reason = `the instance could not be removed to ${purpose}: ${failed}`;
    instance.endedComps.set(queue.comp.key, { reason, record: null });
    queue.ended ??= reason;
  };

  const launch = async (instance, queue, reason, from) => {
    const { side, comp } = queue;
    if (!instance.launched && unaccounted(instance)) {
      if (stopping()) return { n: null, error: null };
      const failed = await stopInstance(instance);
      if (failed !== null) {
        log(`instance ${instance.id}'s game may still run and could not be stopped: ${failed}`);
        return { n: null, error: stopping() ? null : `the game of an earlier failed launch could not be stopped: ${failed}` };
      }
    }
    const previous = instance.launched;
    if (previous && !previous.beforeStopped) {
      await beforeStop(instance);
      previous.beforeStopped = true;
    }
    if (stopping()) return { n: null, error: null };
    const n = run.nextLaunch++;
    const folder = path.join(out, 'launches', String(n));
    const startedAt = new Date();
    log(`launch ${n}: ${reason} launch of instance ${instance.id} for ${comp.name}`);
    const left = queues.filter((one) => !one.taken && one.comp.key === queue.comp.key && !instances.some((other) => other !== instance && !other.ended && !other.endedComps.has(one.comp.key)));
    const ahead = [queue.rows.slice(queue.rows.indexOf(from)), ...left.map((one) => one.rows)].flat().filter((row) => row === from || row.status === 'pending' || row.chain?.again);
    const next = ahead.findIndex((row) => row !== from && row.chain !== null);
    const meta = labelsMeta(instance, labelsOf(from, next === -1 ? ahead : ahead.slice(0, next)));
    const call = async (args) => {
      const at = Date.now();
      const given = await callTool(instance, 'launch_game', args, { meta });
      if (!given.refused) run.timing.launchMs += Date.now() - at;
      return given;
    };
    const outcome = (given) => {
      const reply = given.reply ?? { success: false, message: `canceled: ${given.canceled}` };
      const ok = reply.success === true;
      const unnumbered = !Number.isSafeInteger(reply.instance?.seq);
      const mayRun = !ok && !STOPPED_STATES.has(reply.state) && !(reply.state === 'launcher-failed' && unnumbered);
      return { reply, ok, mayRun };
    };
    const launched = { n, folder, seq: null, ok: false, mayRun: true, key: comp.key, unshared: comp.unshared, accounted: false, plays: new Set(), first: from, takes: new Set() };
    instance.uncopied.push(launched);
    const ending = instance.lastLaunch;
    instance.lastLaunch = launched;
    let answer = await call(reason === 'first' || reason === 'new' ? { launchArgs: comp.launchArgs } : { restart: true, launchArgs: comp.launchArgs });
    if (answer.refused) {
      instance.uncopied.pop();
      instance.lastLaunch = ending;
      return { n: null, error: null };
    }
    let answeredAt = Date.now();
    await fs.mkdir(folder, { recursive: true });
    const record = { n, side, reason, identity: 'unknown', ended: [] };
    run.launches.push(record);
    instance.words ??= comp.words;
    if (!['refresh', 'unpatch', 'recover'].includes(reason)) {
      const names = queue.check.plays.find((one) => one.id === from.play).notLoaded ?? queue.check.value.notLoaded ?? [];
      instance.notLoaded = names.filter((name) => !name.includes('.') || name.startsWith(`${side}.`)).map((name) => name.split('.').at(-1));
    }
    let { reply, ok, mayRun } = outcome(answer);
    instance.launched = null;
    if (previous && !mayRun) await afterStop(instance, previous);

    const capWaits = [];
    let capDeadline = null;
    let capOut = false;
    while (reply.state === 'cap-reached' && !stopping()) {
      capDeadline ??= Date.now() + capWaitMs;
      if (Date.now() + CAP_PAUSE_MS > capDeadline) {
        log(`launch ${n}: the launcher was still at its cap when --cap-wait ran out`);
        capOut = true;
        break;
      }
      log(`launch ${n}: the launcher is at its cap; launching again in ${CAP_PAUSE_MS / 1000}s`);
      const at = new Date();
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, CAP_PAUSE_MS);
        wakers.add(done);
      });
      const waited = Date.now() - at.getTime();
      capWaits.push({ at: at.toISOString(), ms: waited });
      run.capWaitMs += waited;
      if (stopping()) break;
      const again = await call({ launchArgs: comp.launchArgs });
      if (again.refused) break;
      answeredAt = Date.now();
      answer = again;
      ({ reply, ok, mayRun } = outcome(answer));
    }
    if (reply.state === 'stop-failed') instance.lastLaunch = ending;
    const ms = answeredAt - startedAt.getTime();
    const error = ok ? null : String(reply.message ?? reply.error ?? 'the launch failed');

    if (Number.isSafeInteger(reply.instance?.seq)) launched.seq = reply.instance.seq;
    if (!ok) claimArchives(instance);
    const { seq } = launched;
    if (seq !== null) instance.lastSeq = seq;
    const listedHost = (given) => {
      const entry = Array.isArray(given?.runningInstances) ? given.runningInstances.find((one) => one?.id === instance.id) : undefined;
      if (isPlainObject(entry)) return typeof entry.host === 'string' && entry.host !== '' ? entry.host : os.hostname();
      return typeof given?.instance?.host === 'string' && given.instance.host !== '' ? given.instance.host : null;
    };
    const host = listedHost(reply) ?? listedHost((await callTool(instance, 'game_state', { detail: true })).reply);
    if (host !== null) {
      instance.host = host;
      instance.placed = true;
    }
    if (ok) instance.gone = false;
    const file = path.join(folder, 'launch.json');
    const written = {
      launch: n,
      instance: { slot: instance.slot, id: instance.id },
      side,
      composition: comp.name,
      reason,
      host: instance.host,
      launchArgs: comp.launchArgs,
      buildSet: comp.buildSet,
      seq,
      startedAt: startedAt.toISOString(),
      readyAt: ok ? new Date(startedAt.getTime() + ms).toISOString() : null,
      ms,
      capWaits,
      identity: 'unknown',
      scans: [],
      patches: null,
      error,
    };
    await writeJson(file, written);
    Object.assign(launched, { ok, mayRun: mayRun && reply.state !== 'stop-failed', file, written, played: false });
    if (ok) instance.launched = launched;
    if (!ok) log(`launch ${n} failed: ${error}`);

    const after = await judge('loaded-builds', 'afterLaunch', async () => {
      let receipt = null;
      try {
        const composed = path.join(instance.dir, 'composed');
        const text = await fs.readFile(composed, 'utf8');
        const problems = validateReceipt(text);
        if (problems.length > 0) throw new Error(`${composed}: ${problems.join('; ')}`);
        const [header, ...receiptEntries] = text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
        if (seq == null) {
          receipt = { error: `the launch printed no launch number, and the receipt is from launch ${header.launch}` };
        } else if (header.launch !== seq) {
          receipt = { error: `the receipt is from launch ${header.launch}, not this launch's ${seq}` };
        } else {
          receipt = { header, entries: receiptEntries };
          await fs.writeFile(path.join(folder, 'receipt.jsonl'), text);
        }
      } catch (err) {
        if (err.code !== 'ENOENT') receipt = { error: err.message };
      }

      let result;
      if (ok === false) {
        result = judgeIdentity({ launch: n, failedOutput: String(error ?? ''), receipt, notLoaded: instance.notLoaded });
      } else {
        const records = new Map();
        for (const { record: kept } of receipt?.entries ?? []) {
          if (kept == null || records.has(kept)) continue;
          try {
            const parsed = JSON.parse(await fs.readFile(kept, 'utf8'));
            const problems = validateKeptBuild(parsed);
            records.set(kept, problems.length > 0 ? { error: problems.join('; ') } : parsed);
          } catch (err) {
            records.set(kept, { error: err.message });
          }
        }

        const folderHashes = {};
        const manifests = {};
        for (const entry of comp.entries) {
          if (entry.mask === true || typeof entry.folder !== 'string') continue;
          if (entry.record == null && !entry.into.startsWith('Config/') && !(entry.folder in folderHashes)) {
            try {
              const hashes = {};
              for (const name of (await fs.readdir(entry.folder, { recursive: true })).sort()) {
                if (!/\.dll$/i.test(name)) continue;
                const dllFile = path.join(entry.folder, name);
                if (!(await fs.stat(dllFile)).isFile()) continue;
                hashes[slashed(name)] = createHash('sha256').update(await fs.readFile(dllFile)).digest('hex');
              }
              folderHashes[entry.folder] = hashes;
            } catch (err) {
              folderHashes[entry.folder] = { error: err.message };
            }
          }
          if (entry.into.startsWith('BroMaker_Storage/')) {
            try {
              const listed = [];
              for (const name of (await fs.readdir(entry.folder, { recursive: true })).sort()) {
                if (!path.basename(name).endsWith('.mod.json')) continue;
                const manifestFile = path.join(entry.folder, name);
                if (!(await fs.stat(manifestFile)).isFile()) continue;
                let manifest;
                try {
                  manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
                } catch (err) {
                  throw new Error(`${manifestFile}: ${err.message}`);
                }
                if (manifest === null) continue;
                if (typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${manifestFile}: not a JSON object`);
                // Newtonsoft matches keys case-insensitively, a later duplicate overwriting an earlier one
                const key = Object.keys(manifest).filter((k) => k.toLowerCase() === 'assemblies').pop();
                const assemblies = key === undefined ? null : manifest[key];
                if (assemblies === null) continue;
                if (!Array.isArray(assemblies)) throw new Error(`${manifestFile}: Assemblies is not an array`);
                for (const listedEntry of assemblies) {
                  if (typeof listedEntry !== 'string' || listedEntry === '') continue;
                  const relative = path.relative(entry.folder, path.resolve(path.dirname(manifestFile), listedEntry.replace(/\\/g, '/')));
                  if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
                  const dll = slashed(relative);
                  if (!listed.includes(dll)) listed.push(dll);
                }
              }
              manifests[entry.into] = listed;
            } catch (err) {
              manifests[entry.into] = { error: err.message };
            }
          }
        }

        let loaded = null;
        let loadedError = null;
        try {
          const read = await callReply(instance, 'execute_code', { code: `${classSource('LoadedBuilds')}${PATCH_DIGEST_CODE}\nreturn patchDigest + "\\n" + LoadedBuilds.Read();` });
          loadedError = replyError(read, 'the read');
          if (loadedError === null) {
            if (typeof read?.result !== 'string') throw new Error('the read returned no text');
            const { digest, rest } = splitDigest(read.result);
            launched.patches = digest;
            if (rest === null) throw new Error('the read returned no loaded builds after its patch digest');
            loaded = JSON.parse(rest);
            launched.platform = loaded?.platform;
            await fs.writeFile(path.join(folder, 'loaded.json'), rest);
          }
        } catch (err) {
          loadedError = err.message;
        }
        launched.patches ??= { error: `the loaded-builds read failed: ${loadedError}` };

        result = judgeIdentity({ launch: n, receipt, records, composition: comp.entries, notLoaded: instance.notLoaded, folderHashes, manifests, loaded, loadedError });

        const logLines = new Map();
        for (const mismatch of result.mismatches) {
          if (!mismatch.file.startsWith('Mods/') || !mismatch.problem.startsWith('not loaded')) continue;
          const id = loaded.modEntries?.find((mod) => mod.folder === mismatch.file.split('/')[1])?.id;
          if (!id) continue;
          if (!logLines.has(id)) {
            let found;
            try {
              const logged = await callReply(instance, 'read_log', { filter: id, lines: 200 });
              const failed = replyError(logged, 'the log read');
              if (failed !== null) throw new Error(failed);
              if (typeof logged?.content !== 'string') throw new Error('the log read returned no text');
              const lines = logged.content.split('\n').map((line) => line.trim()).filter((line) => /error|exception/i.test(line)).slice(0, LOG_LINES_KEPT);
              found = lines.length > 0
                ? `; Unity Mod Manager's log: ${lines.join(' | ')}`
                : `; Unity Mod Manager's log holds no error or exception line naming ${id}`;
            } catch (err) {
              found = `; Unity Mod Manager's log could not be read: ${err.message}`;
            }
            logLines.set(id, found);
          }
          mismatch.problem += logLines.get(id);
        }
      }

      await fs.writeFile(path.join(folder, 'identity.json'), `${JSON.stringify(result, null, 2)}\n`);

      if (result.identity === 'ok') return { launch: { identity: 'ok' } };
      if (result.identity === 'mismatch') {
        const files = [...new Set(result.mismatches.map((mismatch) => mismatch.file))];
        const named = files.slice(0, FILES_NAMED).join(', ') + (files.length > FILES_NAMED ? `, and ${files.length - FILES_NAMED} more` : '');
        const why = `the launch did not load the builds the check expects: ${files.length} file${files.length === 1 ? ' differs' : 's differ'} (${named})`;
        return { ok: false, reason: why, endSide: why, launch: { identity: 'mismatch' } };
      }
      if (ok === false) return { launch: { identity: 'unknown' } };
      return { ok: false, reason: `the launch's builds are not proven: ${result.reason}`, launch: { identity: 'unknown' } };
    }, n);
    if (after.launch || launched.patches) {
      Object.assign(written, after.launch, { patches: launched.patches ?? null });
      await writeJson(file, written);
    }
    record.identity = written.identity;
    record.ranGame = ok || seq !== null;
    if (!ok && !mayRun) await afterStop(instance, launched);
    if (after.endSide) {
      const ended = `loaded-builds: ${after.endSide}`;
      instance.endedComps.set(comp.key, { reason: ended, record });
      if (!queue.ended) {
        queue.ended = ended;
        record.ended.push(side);
      }
    }
    return { n, error, capOut };
  };

  const settleCheck = async (check, { atEnd = false } = {}) => {
    if (check.settled || check.rows.length === 0) return;
    if (!atEnd && !queues.every((queue) => queue.check !== check || queue.done)) return;
    const allRan = only === null && check.rows.every((row) => row.status === 'complete' || row.status === 'incomplete');
    if (!allRan && !atEnd) return;
    check.settled = true;
    const endedAt = new Date();
    const ran = [];
    for (const row of check.rows.filter((one) => one.tries > 0)) {
      try {
        const counted = await countedTry(row.takeDir);
        if (counted !== null) ran.push({ row, counted });
      } catch (err) {
        log(`${row.takeDir} has no readable try: ${err.message}`);
      }
    }
    await judge('expect', 'afterSides', async () => {
      const readJsonOrNull = (file) => readJson(file).catch(() => null);
      const plays = new Map(check.plays.map((play) => [play.id, play]));
      const loaded = new Map();
      const judgedTake = (play, side, take) => {
        const dir = path.join(out, 'checks', check.id, 'plays', play, side, `take${take}`);
        if (!loaded.has(dir)) {
          loaded.set(dir, (async () => {
            const counted = await countedTry(dir);
            if (counted === null) return null;
            return {
              counted,
              take: {
                tryDir: counted.dir, args: counted.play.args, script: await readJsonOrNull(path.join(dir, 'script.json')), results: await readJsonOrNull(path.join(counted.dir, 'results.json')),
              },
            };
          })());
        }
        return loaded.get(dir);
      };

      const unjudged = [];
      for (const { row: { play: id, side, take } } of ran) {
        const items = plays.get(id)?.expect;
        if (!Array.isArray(items) || items.length === 0) continue;
        try {
          const own = await judgedTake(id, side, take);
          if (own === null) continue;
          const leftOut = (other) => only !== null && !only.has(`${check.id}/${other}`);
          const others = new Map();
          for (const item of items) {
            const other = item?.to?.play;
            if (typeof other !== 'string' || leftOut(other) || others.has(other)) continue;
            const chain = other === id ? null : chainStart(check.plays, plays.get(id));
            const sameChain = chain !== null && chainStart(check.plays, plays.get(other)) === chain;
            others.set(other, (await judgedTake(other, side, sameChain ? take : 1))?.take ?? null);
          }
          const expected = await judgeExpect(items, side, own.take, (other) => others.get(other) ?? null, leftOut);
          const play = { ...own.counted.play, expected };
          const problems = validatePlay(play);
          if (problems.length > 0) throw new Error(`its play.json would be malformed: ${problems.join('; ')}`);
          await fs.writeFile(path.join(own.counted.dir, 'play.json'), `${JSON.stringify(play, null, 2)}\n`);
        } catch (err) {
          unjudged.push(`take ${take} of ${id} on ${side}: ${err.message}`);
        }
      }
      if (unjudged.length > 0) throw new Error(`expect could not judge ${unjudged.join('; ')}`);
    });
    await judge('comparer', 'afterSides', async () => {
      const checkDir = path.join(out, 'checks', check.id);
      const { pairs, unexpected } = await compareCheck({ checkDir, runDir: out, check: check.value, sides: check.sides });
      run.pairs.push(...pairs);
      for (const { a, b, threw, path: report } of pairs) {
        if (threw > 0) log(`${check.id}: ${threw} ${threw === 1 ? 'read' : 'reads'} threw alike in ${a.play} on ${a.side} take ${a.take} and ${b.play} on ${b.side} take ${b.take}, which compares nothing: ${report}`);
      }
      if (!(unexpected > 0)) return undefined;
      const reports = pairs.filter((pair) => !pair.ok).map((pair) => path.relative(out, path.join(checkDir, ...pair.path.split('/'))).split(path.sep).join('/'));
      return { ok: false, reason: `${unexpected} ${unexpected === 1 ? 'pair is' : 'pairs are'} not as expected: ${reports.join(', ')}` };
    });
    for (const { row, counted } of ran) {
      try {
        const expected = (await readJson(path.join(counted.dir, 'play.json'))).expected ?? [];
        row.expected = { held: expected.filter((item) => item?.holds === true).length, failed: expected.filter((item) => item?.holds === false).length };
        const items = (check.plays.find((play) => play.id === row.play).expect ?? []).filter((item) => item.on === row.side || item.on === '*');
        row.unheld = expected.flatMap(({ text, holds, seen }, at) => (holds === false ? [{ text, seen, against: items[at]?.to?.play ?? null }] : []));
        row.playFile = slashed(path.relative(out, path.join(counted.dir, 'play.json')));
      } catch {}
    }
    if (allRan) {
      await writeRunFile({
        out,
        runId: run.runId,
        check: check.value,
        sides: check.sides,
        labels,
        builds: Object.fromEntries(check.sides.map((side) => [side, check.builds[side].builds])),
        endedAt: endedAt.toISOString(),
      });
    }
  };

  const queues = [];
  for (const check of checks) {
    check.rows = [];
    check.host = null;
    check.readers = new Set(check.plays.filter((play) => play.readsEarlierPlays === true).map((play) => play.id));
    for (const side of check.sides) {
      const rows = [];
      const chains = new Map();
      for (const play of check.plays) {
        if (only !== null && !only.has(`${check.id}/${play.id}`)) continue;
        if (!playSides(play, check.sides).includes(side)) continue;
        const first = chainStart(check.plays, play);
        for (let take = 1; take <= 1 + ((first ?? play).repeat ?? 0); take++) {
          const row = { check: check.id, play: play.id, side, take, status: 'pending', expected: { held: 0, failed: 0 }, tries: 0, signature: null, failedAs: null, reason: null, frameRate: null, launches: [], chain: null };
          rows.push(row);
          if (first === null) continue;
          const key = JSON.stringify([first.id, take]);
          if (!chains.has(key)) chains.set(key, { first, rows: [], tries: 0, again: false });
          row.chain = chains.get(key);
          row.chain.rows.push(row);
        }
      }
      check.rows.push(...rows);
      const patches = (row) => check.prepared[row.play][side].patches;
      const ordered = [];
      let segment = [];
      for (const row of [...rows, null]) {
        if (row !== null && row.chain === null && !check.readers.has(row.play)) {
          segment.push(row);
          continue;
        }
        if (row !== null && row.chain !== null && row.chain.rows[0] !== row) continue;
        ordered.push(...segment.filter((one) => !patches(one)), ...segment.filter(patches), ...(row === null ? [] : row.chain?.rows ?? [row]));
        segment = [];
      }
      if (rows.length > 0) queues.push({ check, side, rows: ordered, silences: new Map(), comp: null, ended: null, taken: false, done: false });
    }
  }

  const skipLaunch = (queue, from) => {
    const { check, side } = queue;
    if (side !== 'base') return false;
    const rest = queue.rows.slice(queue.rows.indexOf(from));
    const next = rest.findIndex((row) => row.chain !== null && row.chain !== from.chain);
    const led = (next === -1 ? rest : rest.slice(0, next)).filter((row) => row.status === 'pending' || row.chain?.again);
    const failed = (row) => row.ownFailure === true && (row.status === 'not run' || (row.status === 'incomplete' && row.reason === null));
    const reasons = led.map((row) => {
      if (row.tries > 0 || row.chain?.again) return null;
      const others = check.rows.filter((one) => one.side !== side && (row.chain?.rows ?? [row]).some(({ play }) => play === one.play));
      const useless = others.length > 0 && others.every((one) => queues.find((other) => other.check === check && other.side === one.side).done
        && others.some((other) => other.side === one.side && other.take === one.take && failed(other)));
      if (!useless) return null;
      const named = new Set(others.filter((one) => one.status === 'incomplete' && failed(one)).map((one) => `play "${one.play}" failed on ${one.side}`));
      return `${[...named].join(' and ')}, so no game was launched to play it on ${side}`;
    });
    if (reasons.includes(null)) return false;
    for (const [at, row] of led.entries()) Object.assign(row, { status: 'not run', reason: reasons[at] });
    log(`${queue.comp.name}: no launch for ${[...new Set(led.map((row) => row.play))].join(', ')}, which failed on every other side`);
    return true;
  };

  try {
    await fs.mkdir(out, { recursive: true });
    for (const check of checks) {
      const copy = path.join(out, 'checks', check.id, 'check.json');
      await fs.mkdir(path.dirname(copy), { recursive: true });
      await fs.copyFile(check.file, copy);
      check.sha256 = await sha256File(check.file);
    }

    let buildStartedAt = null;
    let buildEndedAt = null;
    for (const check of checks) {
      if (stopping()) break;
      check.builds = Object.fromEntries(check.sides.map((side) => [side, { builds: {}, entries: [] }]));
      if (!check.hasRoles) continue;
      const result = await resolveBuilds({ out, plan: check.buildPlan, stop: buildStop.signal });
      if (result.buildStartedAt != null) {
        buildStartedAt = Math.min(buildStartedAt ?? result.buildStartedAt, result.buildStartedAt);
        buildEndedAt = Math.max(buildEndedAt ?? result.buildEndedAt, result.buildEndedAt);
      }
      if (result.message) log(result.message);
      if (stopping()) break;
      if (!result.ok) {
        run.stopped = `the builds of ${check.id} failed`;
        run.stoppedExit = result.exit;
        break;
      }
      for (const side of check.sides) check.builds[side] = result.sides[side];
    }
    if (buildStartedAt !== null) run.timing.buildMs = buildEndedAt - buildStartedAt;

    for (const queue of stopping() ? [] : queues) {
      const { check, side } = queue;
      const { entries } = check.builds[side];
      const words = check.value.launch?.args ?? '';
      let buildSet = null;
      let launchArgs = words;
      if (entries.length > 0) {
        buildSet = path.join(out, 'checks', check.id, 'sides', side, 'build-set.json');
        await writeBuildSet(buildSet, { check: check.id, side, entries, only: check.value.only === true });
        const tokens = tokenizeCommand(words);
        const at = tokens.indexOf('--');
        tokens.splice(at === -1 ? tokens.length : at, 0, '--build-set', buildSet);
        launchArgs = tokens.map((word) => (/^[A-Za-z0-9_./=:,+@%-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(' ');
      }
      const unshared = [check.value, ...check.plays].some((one) => one.notLoaded !== undefined);
      queue.comp = {
        name: `${check.id}/${side}`,
        key: JSON.stringify({ entries, words, only: check.value.only === true, unshared: unshared ? `${check.id}/${side}` : null }),
        unshared,
        entries,
        words,
        launchArgs,
        buildSet,
      };
    }

    if (!stopping()) {
      const count = Math.max(1, Math.min(values.instances === undefined ? 1 : Number(values.instances), queues.length));
      const [found, ...started] = await Promise.all([
        sortPlays({ out, checks }),
        ...Array.from({ length: count }, () => startGameServer({ detached: true, uncutReplies: true, keepInstance: true })),
      ]);
      sorts = found;
      for (const [slot, one] of started.entries()) {
        if (one.error) {
          log(one.error);
          continue;
        }
        const { server } = one;
        const dir = server.state?.instance?.root ?? null;
        const pending = dir === null && isPlainObject(server.state?.instancePending);
        const instance = {
          slot, id: server.id, server, dir, instancesRoot: dir === null ? null : path.dirname(dir), host: os.hostname(), placed: false,
          launched: null, uncopied: [], stoppedAtSignal: null, lastSeq: null, lastLogs: null, lastLaunch: null, words: null, notLoaded: [], gone: false, pendingRecovery: null, silent: new Map(), endedComps: new Map(),
          queue: null, launching: false, ended: false, unusable: dir === null && !pending, pendingState: pending ? server.state : null, endedAt: null,
        };
        instances.push(instance);
        if (dir === null && !pending) log(`The server of ${server.id} has no instance: ${server.state?.instanceReason ?? server.state?.message ?? 'its game_state named none'}`);
      }
      if (instances.length === 0) {
        run.stopped = 'no server started';
        run.stoppedExit = EXIT_USAGE;
      } else if (instances.every((instance) => instance.unusable)) {
        run.stopped = 'no server with an instance started';
        run.stoppedExit = EXIT_USAGE;
      }
    }
  } catch (err) {
    fail(err);
  }

  const hostAllows = (instance, one) => {
    if (!instance.placed || one.check.host === null || instance.host === one.check.host) return true;
    return !instances.some((other) => other !== instance && !other.ended && !other.endedComps.has(one.comp.key) && other.placed && other.host === one.check.host);
  };

  await Promise.all(instances.map(async (instance) => {
    if (!instance.unusable) {
      try {
        for (let asks = 1; instance.pendingState !== null && !stopping();) {
          const state = instance.pendingState;
          const why = state.instanceReason ?? state.message ?? 'its game_state named none';
          if (asks >= PENDING_ASKS) {
            log(`The server of ${instance.id} has no instance after ${asks} asks of its launcher: ${why}`);
            instance.unusable = true;
            break;
          }
          const waitMs = (Number(state.instancePending.retryInMs) || 0) + PENDING_ASK_MARGIN_MS;
          log(`The server of ${instance.id} has no instance yet: ${why}; asking again in ${Math.ceil(waitMs / 1000)}s`);
          await new Promise((resolve) => {
            const done = () => {
              clearTimeout(timer);
              wakers.delete(done);
              resolve();
            };
            const timer = setTimeout(done, waitMs);
            wakers.add(done);
          });
          if (stopping()) break;
          const answer = await callTool(instance, 'game_state', { detail: true });
          if (answer.canceled) break;
          asks++;
          const root = answer.reply.instance?.root;
          if (typeof root === 'string' && root !== '') {
            Object.assign(instance, { dir: root, instancesRoot: path.dirname(root), pendingState: null });
            log(`The server of ${instance.id} has its instance after ${asks} asks of its launcher`);
          } else if (isPlainObject(answer.reply.instancePending)) {
            instance.pendingState = answer.reply;
          } else {
            log(`The server of ${instance.id} has no instance: ${answer.reply.instanceReason ?? answer.reply.message ?? 'its game_state named none'}`);
            instance.unusable = true;
          }
        }
        if (instance.unusable && !stopping() && instances.every((other) => other.unusable)) {
          run.stopped = 'no server with an instance started';
          run.stoppedExit = EXIT_USAGE;
          wake();
        }
        while (!instance.unusable && instance.pendingState === null && !stopping()) {
          let candidates = queues.filter((one) => {
            if (one.taken) return false;
            if (instance.placed && one.check.host === null && instances.some((other) => other !== instance && other.launching && other.queue?.check === one.check)) return false;
            const takers = instances.filter((other) => other !== instance && !other.ended && !other.endedComps.has(one.comp.key));
            if (instance.endedComps.has(one.comp.key) && takers.length > 0) return false;
            return hostAllows(instance, one);
          });
          const ownWords = candidates.filter((one) => one.comp.words === instance.words);
          if (instance.words !== null && ownWords.length > 0) candidates = ownWords;
          if (!instance.placed) {
            const free = candidates.filter((one) => !instances.some((other) => other !== instance && other.queue?.check === one.check));
            if (free.length > 0) candidates = free;
          }
          const queue = candidates.find((one) => one.comp.key === instance.launched?.key)
            ?? candidates.reduce((longest, one) => {
              const left = one.rows.filter((row) => row.status === 'pending').reduce((sum, row) => {
                const mean = [[row.check, row.play], [row.check], []].map((key) => run.tryMs.get(JSON.stringify(key))).find(Boolean);
                return sum + (mean ? mean.ms / mean.n : 1);
              }, 0);
              return longest === null || left > longest.left ? { queue: one, left } : longest;
            }, null)?.queue;
          if (!queue) {
            if (!queues.some((one) => !one.done && !instance.endedComps.has(one.comp.key) && one.rows.some((row) => row.status === 'pending'))) break;
            let picked;
            const woken = new Promise((resolve) => {
              picked = () => {
                pickers.delete(picked);
                resolve();
              };
              pickers.add(picked);
            });
            const open = (one) => !one.taken && one.comp.words === instance.words && !instance.endedComps.has(one.comp.key) && hostAllows(instance, one);
            if (unaccounted(instance) && !queues.some((one) => open(one) && one.rows.some((row) => row.status === 'pending'))) {
              log(`instance ${instance.id} waits with no pending queue of its launch words open to it; stopping its game`);
              const failed = await stopInstance(instance);
              if (failed === null) {
                pickers.delete(picked);
                continue;
              }
              if (!stopping()) log(`instance ${instance.id}'s game could not be stopped while it waits: ${failed}`);
            }
            await woken;
            continue;
          }
          queue.taken = true;
          instance.queue = queue;
          const endedHere = instance.endedComps.get(queue.comp.key);
          if (endedHere && !queue.ended) {
            queue.ended = endedHere.reason;
            endedHere.record?.ended.push(queue.side);
          }
          let next;
          let renew;
          let launches;
          do {
            next = queue.rows.find((row) => row.status === 'pending' || row.chain?.again);
            renew = Boolean(next?.chain || (instance.lastLaunch?.unshared && instance.lastLaunch.key !== queue.comp.key)) && instance.words !== null;
            launches = !queue.ended && next !== undefined && (renew || instance.launched?.key !== queue.comp.key);
          } while (launches && skipLaunch(queue, next));
          if (launches) {
            instance.pendingRecovery = null;
            instance.launching = true;
            let launched = null;
            let first = 'first';
            try {
              if (instance.words !== null && instance.words !== queue.comp.words) {
                log(`instance ${instance.id} was created with other launch words than ${queue.check.id}'s; removing it to launch ${queue.comp.name} fresh`);
                await removeFor(instance, queue, 'launch with other launch words');
              } else if (renew) {
                log(`instance ${instance.id} has already run a game; removing it to start ${queue.check.id}/${next.play} on a new one`);
                await removeFor(instance, queue, `start play "${next.play}" on a new one`);
                first = 'new';
              }
              if (!queue.ended && !stopping()) launched = await launch(instance, queue, instance.launched ? 'switch' : first, next);
            } finally {
              instance.launching = false;
            }
            if (launched?.capOut && instances.some((other) => other !== instance && !other.ended)) {
              log(`instance ${instance.id} got no slot within --cap-wait and ends, leaving ${queue.comp.name} to the other instances`);
              queue.taken = false;
              instance.ended = true;
              break;
            }
            if (launched && launched.error !== null) queue.ended ??= launched.error;
          }
          if (!queue.ended && instance.launched?.key === queue.comp.key) {
            queue.check.host ??= instance.host;
            changed();
            if (!hostAllows(instance, queue)) {
              log(`instance ${instance.id}'s game runs on ${instance.host}, not on ${queue.check.host} where ${queue.check.id} runs; ${queue.comp.name} goes back to the other instances`);
              queue.taken = false;
              instance.queue = null;
              continue;
            }
          }
          for (let at = 0; at < queue.rows.length; at++) {
            const row = queue.rows[at];
            const { chain } = row;
            const opens = chain !== null && row === chain.rows[0];
            if (queue.ended || stopping()) break;
            if (row.status !== 'pending' && !chain?.again) continue;
            if ((opens ? instance.launched.played : chain === null && instance.pendingRecovery) && skipLaunch(queue, row)) continue;
            let unkilled = null;
            if (chain !== null && (!opens || instance.launched.played)) {
              const start = opens ? 'new' : queue.check.plays.find((one) => one.id === row.play).start;
              const before = instance.launched;
              const entry = instance.pendingRecovery;
              instance.pendingRecovery = null;
              if (start === 'kill') {
                await beforeStop(instance);
                before.beforeStopped = true;
                const { reply } = await callTool(instance, 'execute_code', { code: KILL_CODE });
                // The game reads as running until its files are copied back, and a restart's stop would cut that copy short
                const deadline = Date.now() + KILLED_WAIT_MS;
                for (let timeout = 0; !GAME_GONE.test(String(reply?.error)) && !stopping(); timeout = 1) {
                  const { reply: seen } = await callTool(instance, 'wait_for_game', { timeout, interval: 1 });
                  if (!seen || GONE_STATES.has(seen.state) || Date.now() >= deadline) break;
                }
              }
              if (opens) {
                log(`instance ${instance.id} has already run a game; removing it to start ${queue.check.id}/${row.play} on a new one`);
                await removeFor(instance, queue, `start play "${row.play}" on a new one`);
              }
              if (!queue.ended && !stopping()) {
                const { n, error } = await launch(instance, queue, start, row);
                if (entry) entry.launch = n;
                if (error !== null) queue.ended ??= `the ${start} start of play "${row.play}" failed: ${error}`;
              }
              if (queue.ended || stopping()) break;
              if (start === 'kill' && before.how !== 'exit') unkilled = `the game before it was not killed: its launch ${before.how ? `ended as "${before.how}"` : 'has no record of how it ended'}`;
            }
            const prior = queue.rows.find((one) => one.play === row.play && one.take === row.take - 1);
            if (!prior?.launches.includes(instance.launched?.n) && instance.launched?.played && !instance.pendingRecovery) {
              const launched = instance.launched;
              let slots = null;
              let error = null;
              let patches = null;
              try {
                const answer = await callTool(instance, 'execute_code', { code: SCAN_CODE });
                const { reply } = answer;
                if (answer.canceled) error = `canceled: ${answer.canceled}`;
                else if (reply.success === false || reply.error !== undefined) error = String(reply.error ?? reply.message ?? 'the read failed');
                else {
                  const { result } = reply;
                  const { digest, rest: table } = typeof result === 'string' ? splitDigest(result) : { digest: null, rest: null };
                  patches = digest;
                  const [, ...fields] = /^table (\d+) (\d+) (\d+)$/.exec(table ?? '') ?? [];
                  if (typeof table === 'string' && table.startsWith('unreadable ')) error = table;
                  else if (fields.length === 0) error = `the read answered ${JSON.stringify(result ?? null)}, not a table reading`;
                  else {
                    const [mask, live, free] = fields.map(Number);
                    const count = mask / 8 + 1;
                    let why = null;
                    if (mask % 8 !== 0) why = `its mask ${mask} is not a multiple of 8`;
                    else if (count < TABLE_SLOTS_MIN || count > TABLE_SLOTS_MAX || (count & (count - 1)) !== 0) why = `${count} slots is not a power of two from ${TABLE_SLOTS_MIN} to ${TABLE_SLOTS_MAX}`;
                    else if (live < 1) why = 'it holds no live entry';
                    else if (live + free > count) why = `${live} live and ${free} free entries exceed its ${count} slots`;
                    if (why === null) slots = count;
                    else error = `the table reading ${JSON.stringify(result)} is implausible: ${why}`;
                  }
                }
              } catch (err) {
                error = err.message;
              }
              patches ??= { error };
              launched.written.scans.push({ check: queue.check.id, play: row.play, slots, error, patches });
              await writeJson(launched.file, launched.written);
              const nextChain = queue.rows.findIndex((one, i) => i > at && one.chain !== null);
              const lastReader = queue.rows.slice(at, nextChain === -1 ? undefined : nextChain).findLast((one) => queue.check.readers.has(one.play));
              const readerAhead = lastReader !== undefined && queue.rows.some((one) => one !== row && one.launches.includes(launched.n));
              if (error !== null) {
                if (launched.platform !== 'WindowsPlayer') log(`launch ${launched.n}: the object-table read decides nothing: ${error}`);
              } else if (slots >= REFRESH_SLOTS && readerAhead) {
                log(`launch ${launched.n}: the object table holds ${slots} slots; no restart before ${queue.check.id}/${row.play}, since ${lastReader.play} reads what the plays before it left`);
              } else if (slots >= REFRESH_SLOTS) {
                if (skipLaunch(queue, row)) continue;
                log(`launch ${launched.n}: the object table holds ${slots} slots; restarting before ${queue.check.id}/${row.play}`);
                const { error: failed } = await launch(instance, queue, 'refresh', row);
                if (failed !== null) queue.ended ??= `the refresh restart failed: ${failed}`;
              }
              if (instance.launched === launched && !queue.ended && !readerAhead && !queue.check.prepared[row.play][queue.side].patches) {
                const baseline = launched.patches ?? { error: 'its launch read no patch digest' };
                const unknown = patches.error ?? baseline.error ?? null;
                if (unknown !== null) log(`launch ${launched.n}: whether the game holds patches its launch did not decides nothing: ${unknown}`);
                else if (patches.hash !== baseline.hash) {
                  if (skipLaunch(queue, row)) continue;
                  log(`launch ${launched.n}: the game's patch table changed since its launch (${baseline.count} patched methods, now ${patches.count}); restarting before ${queue.check.id}/${row.play}, which installs no patches`);
                  const { error: failed } = await launch(instance, queue, 'unpatch', row);
                  if (failed !== null) queue.ended ??= `the unpatch restart failed: ${failed}`;
                }
              }
            }
            const { check, side } = queue;
            const { script: derived, steps: filledSteps } = check.prepared[row.play][side];
            const play = check.plays.find((one) => one.id === row.play);
            const scriptPath = await writePlayScript({ out, check: check.id, play: row.play, side, take: row.take, script: derived });
            const records = [...derived.steps, ...(derived.cleanup ?? [])].some((step) => isPlainObject(step?.record));
            const held = records || derived.hold === true || Object.hasOwn(derived, 'frameRate');
            const clock = async () => {
              try {
                const answer = await callTool(instance, 'execute_code', { code: CLOCK_CODE });
                const [frame, seconds] = typeof answer.reply?.result === 'string' ? answer.reply.result.split(' ').map(Number) : [];
                return !answer.canceled && Number.isInteger(frame) && Number.isFinite(seconds) ? { frame, seconds } : null;
              } catch {
                return null;
              }
            };
            const takeDir = path.dirname(scriptPath);
            row.takeDir = takeDir;
            const args = { ...(play.args ?? {}), ...(play.sideArgs?.[side] ?? {}) };
            const tally = chain ?? row;
            tally.counted ??= 0;
            tally.signatures ??= [];
            const { signatures } = tally;
            const allowed = (chain?.first ?? play).tries ?? defaultTries;
            let unchanging = null;
            let retried = false;

            for (let k = chain !== null && !opens ? chain.tries : tally.tries + 1; tally.counted < allowed; k++) {
              if (!queue.ended && !stopping() && instance.pendingRecovery) {
                const entry = instance.pendingRecovery;
                instance.pendingRecovery = null;
                const { n, error } = await launch(instance, queue, 'recover', row);
                entry.launch = n;
                if (error !== null) queue.ended ??= `the recovery restart failed: ${error}`;
              }
              if (queue.ended || stopping()) {
                if (row.tries > 0) row.reason ??= queue.ended ?? stopReason();
                break;
              }
              if (opens) {
                for (const one of chain.rows) {
                  if (one.tries > 0) {
                    const last = path.join(one.takeDir, `try${one.tries}`, 'play.json');
                    await writeJson(last, { ...await readJson(last), superseded: true });
                  }
                  Object.assign(one, { status: 'pending', tries: 0, signature: null, failedAs: null, reason: null, frameRate: null, ownFailure: false });
                }
                Object.assign(chain, { tries: k, again: false });
              }
              const tryDir = path.join(takeDir, `try${k}`);
              await fs.mkdir(records ? path.join(tryDir, 'records') : tryDir, { recursive: true });
              const startedAt = new Date();
              const launchN = instance.launched.n;
              instance.launched.played = true;
              row.afterOthers = [...instance.launched.plays].some((id) => id !== `${check.id}/${row.play}`);
              instance.launched.plays.add(`${check.id}/${row.play}`);
              instance.launched.takes.add(row);
              instance.launched.beforeStopped = false;
              if (!row.launches.includes(launchN)) row.launches.push(launchN);
              log(`${check.id}/${row.play} on ${side}, take ${row.take} try ${k}`);
              row.tries = k;
              Object.assign(row, { inFlight: true, ownFailure: false, logged: [] });
              run.tries++;
              let answer;
              let measured = null;
              try {
                const from = held ? null : await clock();
                answer = await callTool(instance, 'run_test_script', { script: scriptPath, ...(records ? { clip: path.join(tryDir, 'records') } : {}) }, { meta: { [SCREENSHOTS_META]: path.join(tryDir, 'screenshots') } });
                const to = from && !answer.canceled ? await clock() : null;
                if (to && to.seconds > from.seconds) measured = { fps: Math.round(((to.frame - from.frame) / (to.seconds - from.seconds)) * 100) / 100, held: false };
              } finally {
                row.inFlight = false;
              }
              const ms = Date.now() - startedAt.getTime();
              const playJson = {
                check: check.id, play: row.play, side, take: row.take, try: k, launch: launchN, startedAt: startedAt.toISOString(), ms,
                complete: false, signature: null, canceled: false, args, frameRate: null, expected: [], records: [], files: [],
              };

              if (answer.canceled) {
                await writeJson(path.join(tryDir, 'results.json'), { canceled: answer.canceled });
                const outputs = await tryOutputs({ tryDir, full: {}, steps: filledSteps });
                Object.assign(playJson, { signature: 'canceled', canceled: true, records: outputs.records, files: outputs.files });
                await writeJson(path.join(tryDir, 'play.json'), playJson);
                Object.assign(row, { status: 'canceled', signature: 'canceled', failedAs: 'canceled' });
                break;
              }

              for (const key of [[check.id, row.play], [check.id], []]) {
                const sum = run.tryMs.get(JSON.stringify(key)) ?? { ms: 0, n: 0 };
                run.tryMs.set(JSON.stringify(key), { ms: sum.ms + ms, n: sum.n + 1 });
              }
              const { reply: full } = answer;
              if (measured && full.frameRate === undefined) full.frameRate = measured;
              await writeJson(path.join(tryDir, 'results.json'), full);

              const outputs = await tryOutputs({ tryDir, full, steps: filledSteps });
              for (const missing of outputs.missing) log(`${check.id}/${row.play} on ${side}, take ${row.take} try ${k}: ${missing}`);
              for (const { name, threw } of outputs.records) if (threw > 0) log(`${check.id}/${row.play} on ${side}, take ${row.take} try ${k}: ${threw} declared ${threw === 1 ? 'read' : 'reads'} of record "${name}" threw`);
              const passed = (full.error === undefined || full.error === null) && full.canceled === undefined
                && Number.isInteger(full.totalSteps) && full.successfulSteps === full.totalSteps;
              let complete = passed && outputs.missing.length === 0;
              const masked = (text) => String(text).replace(/[0-9]+(?:\.[0-9]+)?/g, '#');
              const failedStep = (Array.isArray(full.results) ? full.results : []).find((step) => step?.success === false);
              let [prefix, error] = complete ? [null, '']
                : passed ? [outputs.missing[0], '']
                  : full.error !== undefined && full.error !== null ? ['', full.error]
                    : failedStep ? [`step ${failedStep.step} ${failedStep.command}: `, failureLine(failedStep).error]
                      : [full.canceled !== undefined ? 'canceled' : 'incomplete', ''];
              if (unkilled !== null) {
                complete = false;
                [prefix, error] = [unkilled, ''];
              }
              const compileError = failedStep && [failedStep.error, failedStep.commandError, failedStep.result?.error, failedStep.result?.compilerErrors].flat().flatMap((text) => String(text ?? '').split('\n')).find((line) => /error CS\d{4}/.test(line));
              if (full.refused === true) unchanging = `take ${row.take} was refused: ${String(full.error).split('\n')[0]}`;
              else if (compileError) unchanging = `take ${row.take}'s step ${failedStep.step} ${failedStep.command} did not compile: ${compileError.trim()}`;
              let cause = (Array.isArray(full.cleanup) ? full.cleanup : []).some((step) => step?.success === false) ? 'cleanup'
                : full.lockstep !== undefined ? 'lockstep'
                  : full.levelSeedHook !== undefined ? 'levelSeedHook' : null;
              let silent = full.mainThreadAnswered === false ? "the game's main thread stopped answering" : null;
              if (silent === null && (!complete || cause !== null)) {
                const pong = await callTool(instance, 'ping', {});
                if (!pong.canceled) {
                  const { reply: pinged } = pong;
                  if (pinged.success === false || pinged.error !== undefined) silent = pinged.error ?? pinged.message ?? 'ping failed';
                  else if (pinged.mainThreadAnswered === false) silent = 'the game\'s main thread did not answer';
                }
              }
              if (silent !== null) cause = 'silent';
              if (complete && silent !== null && chain !== null && row !== chain.rows.at(-1)) {
                complete = false;
                [prefix, error] = ['the game stopped answering before the next play started: ', silent];
              }
              let silentAgain = false;
              if (silent !== null) {
                const silences = (queue.silences.get(row.play) ?? 0) + 1;
                queue.silences.set(row.play, silences);
                silentAgain = silences >= 2;
                if (silentAgain && !complete) prefix = `the game stopped answering on this play again: ${prefix}`;
              }
              const signature = complete ? null : `${prefix}${masked(error)}`;
              const failedAs = complete ? null : `${prefix}${error}`;
              for (const step of Array.isArray(full.results) ? full.results : []) {
                if (step?.command !== 'swap_bro') continue;
                run.picks++;
                run.timing.pickMs += Number(step.duration) || 0;
              }

              const infrastructure = complete || unchanging !== null || silentAgain ? null
                : silent !== null ? 'silent'
                  : full.connectionLost !== undefined ? 'connection'
                    : full.holdLost !== undefined ? 'hold' : null;

              const rate = full.frameRate;
              const frameRate = isPlainObject(rate) && typeof rate.fps === 'number' && rate.fps >= 0 && typeof rate.held === 'boolean' ? { fps: rate.fps, held: rate.held } : null;
              Object.assign(playJson, { complete, signature, frameRate, records: outputs.records, files: outputs.files, ...(infrastructure ? { infrastructure } : {}) });
              await writeJson(path.join(tryDir, 'play.json'), playJson);
              Object.assign(row, {
                status: complete ? 'complete' : infrastructure ? 'pending' : 'incomplete', signature, failedAs, frameRate,
                ownFailure: failedStep !== undefined && silent === null && full.refused !== true && [full.canceled, full.connectionLost, full.holdLost].every((lost) => lost === undefined),
                logged: Array.isArray(full.logs?.bySource) ? full.logs.bySource : [],
                resultsFile: slashed(path.relative(out, path.join(tryDir, 'results.json'))),
              });
              log(`${check.id}/${row.play} on ${side}, take ${row.take} try ${k}: ${complete ? 'complete' : `incomplete: ${failedAs}`}${infrastructure ? ` (failed on ${infrastructure}, so it uses up no try)` : ''}`);

              if (cause !== null) {
                const entry = { launch: null, after: { check: check.id, play: row.play, side, take: row.take, try: k }, cause };
                run.recoveries.push(entry);
                instance.pendingRecovery = entry;
                log(`${check.id}/${row.play} on ${side}, take ${row.take} try ${k} left the game to recover from (${cause}${silent ? `: ${silent}` : ''})`);
                if (cause === 'silent' && !silentAgain) {
                  const silentGames = (instance.silent.get(queue.comp.key) ?? 0) + 1;
                  instance.silent.set(queue.comp.key, silentGames);
                  if (silentGames >= 2) {
                    const reason = `the game went silent twice on instance ${instance.id}`;
                    instance.endedComps.set(queue.comp.key, { reason, record: null });
                    queue.ended ??= reason;
                    entry.retired = true;
                    instance.pendingRecovery = null;
                  }
                }
              }
              if (infrastructure !== null) {
                const key = JSON.stringify([row.play, infrastructure, signature]);
                tally.infrastructureRun = tally.infrastructureRun?.key === key ? { key, n: tally.infrastructureRun.n + 1 } : { key, n: 1 };
                tally.infrastructureTries = (tally.infrastructureTries ?? 0) + 1;
                retried = tally.infrastructureRun.n < INFRASTRUCTURE_REPEATS && tally.infrastructureTries < INFRASTRUCTURE_TRIES;
                if (retried && chain === null) continue;
                if (!retried) row.status = 'incomplete';
                break;
              }
              if (complete && chain !== null) break;
              tally.infrastructureRun = null;
              tally.counted++;
              const failure = JSON.stringify([row.play, signature]);
              if (complete || unchanging !== null || silentAgain || (signature !== null && signatures.at(-1) === failure)) break;
              signatures.push(failure);
              if (chain === null) continue;
              retried = tally.counted < allowed;
              break;
            }
            for (const later of unchanging === null ? [] : queue.rows) {
              if ((chain ? later.chain?.first !== chain.first : later.play !== row.play) || later.status !== 'pending') continue;
              later.status = 'not run';
              later.reason = chain ? `play "${row.play}"'s ${unchanging}` : unchanging;
              later.ownFailure = row.ownFailure;
            }
            if (chain !== null && retried) {
              chain.again = true;
              at = queue.rows.indexOf(chain.rows[0]) - 1;
              continue;
            }
            for (const later of chain !== null && row.status === 'incomplete' ? chain.rows : []) {
              if (later.status !== 'pending') continue;
              later.status = 'not run';
              later.reason = `play "${row.play}", before it in its chain, was not complete`;
            }
            if (row.status === 'pending') row.reason = queue.ended ?? stopReason();
          }
          for (const row of queue.rows) {
            if (row.chain?.again && row.status === 'incomplete') row.reason ??= queue.ended ?? stopReason();
          }
          const key = queue.comp.key;
          if (queue.ended && !stopping() && instance.endedComps.has(key) && queue.rows.some((row) => row.status === 'pending') && instances.some((other) => other !== instance && !other.ended && !other.endedComps.has(key))) {
            log(`${queue.comp.name} ended on instance ${instance.id} (${queue.ended}); its remaining plays go back to the other instances`);
            queue.ended = null;
            queue.taken = false;
            for (const row of queue.rows) {
              if (row.status !== 'pending') continue;
              row.reason = null;
              if (row.chain) row.chain.again = true;
            }
            instance.queue = null;
            changed();
            continue;
          }
          for (const row of queue.rows) {
            if (row.status !== 'pending') continue;
            row.status = unplayed(row);
            row.reason ??= queue.ended ?? stopReason();
          }
          queue.done = true;
          changed();
          if (!stopping()) await settleCheck(queue.check);
          instance.queue = null;
        }
      } catch (err) {
        fail(err);
      }
    }
    instance.ended = true;
    instance.queue = null;
    changed();
    try {
      await removeInstance(instance, { atEnd: true });
    } catch (err) {
      run.failure ??= `ending instance ${instance.id}: ${err.message}`;
      log(`Ending instance ${instance.id} failed: ${err.message}`);
    }
    const exit = await instance.server.end();
    instance.endedAt = exit?.at ?? new Date();
  }));

  for (const check of checks) {
    for (const row of check.rows) {
      if (row.status !== 'pending') continue;
      row.status = unplayed(row);
      row.reason ??= stopReason();
    }
  }
  for (const check of checks) {
    try {
      await settleCheck(check, { atEnd: true });
    } catch (err) {
      run.failure ??= `ending check ${check.id}: ${err.message}`;
      log(`Ending check ${check.id} failed: ${err.message}`);
    }
  }

  let compare = null;
  for (const check of checks) {
    let report;
    try {
      report = await readJson(path.join(out, 'checks', check.id, 'compare.json'));
    } catch {
      continue;
    }
    compare ??= { ok: true, unexpected: 0 };
    compare.ok &&= report.ok === true;
    compare.unexpected += Number(report.unexpected) || 0;
  }

  const accounted = await judge('launch-accounting', 'afterRun', async () => {
    const entryTotal = accounts.launches.reduce((sum, launch) => sum + launch.entryCount, 0);
    const missing = instances.flatMap(({ uncopied }) => uncopied.map((one) => one.n)).sort((a, b) => a - b);
    accounts.missing = missing;
    const groups = new Map();
    for (const { launch: n, entries, issues } of [...accounts.launches].sort((a, b) => a.launch - b.launch)) {
      const found = [
        ...entries.map((entry) => ({ ...entry, issue: false })),
        ...(issues ?? []).map(({ severity, mod, bro, message, count }) => ({ source: [mod, bro].filter(Boolean).join(' › ') || 'BroMaker', severity, text: String(message ?? ''), count, frame: null, issue: true })),
      ];
      for (const { source, severity, text, frame, count, issue, texts = [text] } of found) {
        const key = JSON.stringify([issue, source, severity, normalizeMessage(text), frame]);
        if (!groups.has(key)) groups.set(key, { source, severity, text, frame, issue, count: 0, launches: [], texts: new Set() });
        const group = groups.get(key);
        group.count += count;
        for (const each of texts) group.texts.add(each);
        if (!group.launches.includes(n)) group.launches.push(n);
      }
    }
    const severities = [...new Set([...LOG_SEVERITIES, ...[...groups.values()].map((group) => group.severity)])];
    accounts.groups = [...groups.values()].sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity) || b.count - a.count)
      .map(({ texts, ...group }) => ({ ...group, ...(texts.size > 1 ? { texts: [...texts] } : {}) }));
    const accounting = { launches: accounts.launches.map((launch) => launch.launch).sort((a, b) => a - b), entryTotal, ok: entryTotal === 0 && missing.length === 0 && accounts.unread.length === 0, groups: accounts.groups };
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'accounting.json'), `${JSON.stringify(accounting, null, 2)}\n`);

    const reasons = [];
    if (!accounting.ok) {
      reasons.push(`accounting: ${entryTotal} log ${entryTotal === 1 ? 'entry or Issue' : 'entries or Issues'}${missing.length > 0 ? `, a missing log in launch ${missing.join(', ')}` : ''}${accounts.unread.length > 0 ? `, an Issues list not read in full in launch ${accounts.unread.join(', ')}` : ''}`);
    }
    for (const instance of instances) if (instance.uncopied.length > 0) reasons.push(keptFor(instance));
    return { ok: accounting.ok, reason: reasons.join('; '), summary: { accounting: { ok: accounting.ok, entryTotal } } };
  });
  const cleared = await judge('leftover-check', 'afterRun', async () => {
    const serverEnds = {};
    for (const { id, endedAt } of instances) if (Number.isFinite(endedAt.getTime())) serverEnds[id] = endedAt.getTime();
    const left = await leftovers(instances.map(({ id }) => id), { serverEnds });
    run.left = left.instances;
    await fs.writeFile(path.join(out, 'leftovers.json'), `${JSON.stringify(left, null, 2)}\n`);

    const reasons = [];
    for (const instance of left.instances) {
      if (instance.ok === true) continue;
      const things = [
        instance.residue?.length ? `${instance.residue.length} residue ${instance.residue.length === 1 ? 'entry' : 'entries'}` : null,
        instance.stores.length > 0 ? `the per-id ${instance.stores.length === 1 ? 'store' : 'stores'} ${instance.stores.join(', ')}` : null,
      ].filter(Boolean);
      if (things.length > 0) reasons.push(`leftovers: instance ${instance.id} left ${things.join(' and ')}`);
      if (instance.residue === null) reasons.push(`leftovers: instance ${instance.id}'s residue could not be read: ${instance.error}`);
    }
    return { ok: left.ok, reason: reasons.join('; '), summary: { leftovers: { ok: left.ok } } };
  });

  const summary = summaryOf({ compare, afterSummary: { ...accounted.summary, ...cleared.summary } });

  if (run.canceled) {
    Object.assign(summary, { status: 'canceled', exit: EXIT_FAILED });
  } else if (run.failure) {
    Object.assign(summary, { status: 'failed', exit: EXIT_FAILED });
  } else if (run.stopped || run.stale) {
    Object.assign(summary, { status: 'stopped', exit: run.stoppedExit ?? EXIT_FAILED });
  } else {
    const passed = Object.values(summary.parts).every((part) => part.ok !== false);
    Object.assign(summary, { status: passed ? 'passed' : 'failed', exit: passed ? EXIT_OK : EXIT_FAILED });
  }
  if (run.stale) log(`The run stopped: ${run.stale}`);
  summary.endedAt = new Date().toISOString();
  run.summarized = true;
  await run.earlySummary;
  await writeJson(path.join(out, 'summary.json'), summary);

  const { parts } = summary;
  const rows = checks.flatMap((check) => check.rows);
  const printed = new Set();
  const listed = (names) => names.slice(0, NAMES_SHOWN).join(', ') + (names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : '');
  const failedTakes = new Map();
  for (const status of ['incomplete', 'canceled', 'not run']) {
    for (const row of rows.filter((one) => one.status === status)) {
      const [key, why] = [row.signature, row.failedAs].map((failure) => [...new Set([status, failure, row.reason?.replaceAll(`play "${row.play}"`, 'the play')])].filter(Boolean).join(': '));
      const group = JSON.stringify([row.side, shown(key)]);
      if (!failedTakes.has(group)) failedTakes.set(group, { texts: new Set(), group: [] });
      failedTakes.get(group).texts.add(why);
      failedTakes.get(group).group.push(row);
    }
  }
  const takeGroups = [...failedTakes.values()];
  const takesLeft = takeGroups.slice(LINES_SHOWN).reduce((sum, { group }) => sum + group.length, 0);
  const unfinished = rows.filter((row) => row.status !== 'complete').reduce((sum, row) => sum + row.expected.failed, 0);
  const completePairs = run.pairs.filter((pair) => !pair.ok)
    .map((pair) => ({ pair, takes: [pair.a, pair.b].map(({ play, side, take }) => rows.find((row) => row.check === pair.check && row.play === play && row.side === side && row.take === take)) }))
    .filter(({ takes }) => takes.every((row) => row.status === 'complete'));
  const unfinishedPairs = parts.comparisons.unexpected - completePairs.length;
  const unreadNotes = new Map();
  for (const n of parts.logs.unread) {
    const note = accounts.launches.find((one) => one.launch === n).issuesNote;
    unreadNotes.set(note, [...(unreadNotes.get(note) ?? []), n]);
  }
  const unstarted = parts.builds.launches - parts.builds.proven - parts.builds.unproven.length;
  const told = {
    plays: {
      figures: `${parts.plays.complete} of ${parts.plays.selected} takes complete`,
      lines: [
        ...takeGroups.slice(0, LINES_SHOWN).flatMap(({ texts: [why, ...others], group }) => {
          const takes = group.length === 1 ? `${group[0].check}/${group[0].play} on ${group[0].side}, take ${group[0].take}: ${shown(why)}`
            : `${group.length} takes on ${group[0].side}: ${shown(why)}${others.length > 0 ? ` (${others.length + 1} texts)` : ''}: ${listed([...new Set(group.map((row) => `${row.check}/${row.play}`))])}`;
          if (group[0].status !== 'incomplete') return [takes];
          const fresh = new Map();
          for (const { logged, resultsFile } of group) {
            for (const { source, groups } of logged) {
              for (const { severity, message, frame = null, count, samples = [] } of groups) {
                const key = JSON.stringify([source, message, frame]);
                if (severity !== 'error' || printed.has(key)) continue;
                if (!fresh.has(key)) fresh.set(key, { key, source, message, frame, count: 0, several: false, severity: /\w+Exception\b/.test(message) ? 'exception' : 'error', files: new Set() });
                const one = fresh.get(key);
                one.count += count;
                one.several ||= samples.length > 0;
                one.files.add(resultsFile);
              }
            }
          }
          const sorted = [...fresh.values()].sort((a, b) => LOG_SEVERITIES.indexOf(a.severity) - LOG_SEVERITIES.indexOf(b.severity));
          const kept = sorted.slice(0, TRY_ERRORS_SHOWN);
          for (const { key } of kept) printed.add(key);
          const [file, ...moreFiles] = new Set(sorted.slice(TRY_ERRORS_SHOWN).flatMap(({ files }) => [...files]));
          return [
            takes,
            ...kept.map(({ severity, count, source, message, several, frame }) => `  logged ${severity} x${count} [${source}] ${shown(message)}${several ? ' (one of several texts)' : ''}${frame === null ? '' : ` (at ${shown(frame)})`}`),
            ...(file === undefined ? [] : [`  ${sorted.length - kept.length} more logged in ${file}${moreFiles.length > 0 ? ` and the results.json of ${moreFiles.length} more takes` : ''}`]),
          ];
        }),
        ...(takesLeft > 0 ? [`${takesLeft} more takes in summary.json`] : []),
      ],
    },
    expected: {
      figures: `${parts.expected.held} held, ${parts.expected.failed} did not${unfinished > 0 ? `, ${unfinished} of them on takes that did not complete` : ''}`,
      lines: rows.filter((row) => row.status === 'complete').flatMap(({ check, play, side, take, unheld = [], playFile }) => [
        ...unheld.slice(0, ITEMS_SHOWN).map(({ text, seen }) => `${check}/${play} on ${side}, take ${take}: ${shown(text)}; seen ${shown(JSON.stringify(seen))}`),
        ...(unheld.length > ITEMS_SHOWN ? [`${check}/${play} on ${side}, take ${take}: ${unheld.length - ITEMS_SHOWN} more in ${playFile}`] : []),
      ]),
      file: 'summary.json',
    },
    comparisons: {
      figures: `${parts.comparisons.unexpected} of ${parts.comparisons.pairs} pairs not as expected${unfinishedPairs > 0 ? `, ${unfinishedPairs} of them on takes that did not complete` : ''}`,
      lines: completePairs.map(({ pair }) => `${pair.verdict}, expected ${pair.expected}: checks/${pair.check}/${pair.path}`),
      file: "each check's compare.json",
    },
    logs: {
      figures: [
        `log entries and Issues: ${parts.logs.entries}, in ${accounts.groups.length} groups`,
        parts.logs.missing.length > 0 ? `a missing log in launch ${parts.logs.missing.map((n) => {
          const names = LOG_NAMES.filter((log) => accounts.launches.find((one) => one.launch === n)?.logs[log] === 'missing');
          return names.length > 0 ? `${n} (${names.join(', ')})` : n;
        }).join(', ')}` : null,
        parts.logs.unread.length > 0 ? `an Issues list not read in full in launch ${parts.logs.unread.join(', ')}` : null,
      ].filter(Boolean).join('; '),
      notes: [
        ...instances.filter((instance) => instance.uncopied.length > 0).map(keptFor),
        ...[...unreadNotes].map(([note, launches]) => `the Issues list of launch ${launches.join(', ')}: ${shown(note)}`),
      ],
      lines: accounts.groups.map(({ source, severity, text, frame, issue, count, launches, texts = [] }) => `${severity} x${count} [${source}]${issue ? ' Issue:' : ''} ${shown(text)}${texts.length > 0 ? ` (${texts.length} texts)` : ''}${frame === null ? '' : ` (at ${shown(frame)})`}, launch ${launches.slice(0, LINES_SHOWN).join(', ')}${launches.length > LINES_SHOWN ? ` and ${launches.length - LINES_SHOWN} more` : ''}`),
      file: 'accounting.json',
    },
    builds: {
      figures: `${parts.builds.proven} of ${parts.builds.launches} launches proven${unstarted > 0 ? `, ${unstarted} not judged since the launch failed` : ''}`,
      lines: failures.filter((failure) => failure.owner === 'loaded-builds' && !failure.threw).map(({ launch: n, reason }) => `launch ${n}: ${shown(reason)}`),
      file: "each launch's identity.json",
    },
    restarts: {
      figures: `recoveries: ${parts.restarts.recoveries}`,
      lines: run.recoveries.map(({ after, cause }) => `after ${after.check}/${after.play} on ${after.side}, take ${after.take} try ${after.try} (${cause})`),
      file: 'summary.json',
    },
    leftovers: {
      figures: `${parts.leftovers.left} of ${parts.leftovers.instances} instances left something, ${parts.leftovers.unread} not read`,
      lines: run.left.filter((one) => one.ok !== true).map(({ id, residue, stores, error }) => `instance ${id}: ${shown([
        residue === null ? `its residue could not be read: ${error}` : residue.length > 0 ? `residue entries: ${residue.length}` : null,
        ...stores,
      ].filter(Boolean).join(', '))}`),
      file: 'leftovers.json',
    },
    run: { figures: shown(parts.run.reason ?? 'it ran to its end'), lines: [] },
  };
  const failedParts = Object.keys(parts).filter((name) => parts[name].ok === false);
  log(`The check run ${summary.status}${failedParts.length > 0 ? ` (failed: ${failedParts.join(', ')})` : ''}: ${path.join(out, 'summary.json')}`);
  for (const [name, { ok, errors = [] }] of Object.entries(parts)) {
    const { figures, notes = [], lines, file } = told[name];
    log(`  ${name}: ${ok === null ? 'not judged' : `${ok ? 'ok' : 'FAILED'}, ${figures}`}`);
    if (ok !== false) continue;
    const kept = file === undefined ? lines : lines.slice(0, LINES_SHOWN);
    for (const line of [...notes, ...kept]) log(`    ${line}`);
    if (kept.length < lines.length) log(`    ${lines.length - kept.length} more in ${file}`);
    for (const error of errors) log(`    ${shown(error)}`);
  }

  for (const { takes: [a, b] } of completePairs) {
    (a.differs ??= []).push(b.play);
    (b.differs ??= []).push(a.play);
  }
  const needing = (check, ids) => {
    const needed = new Set(ids);
    for (const id of needed) {
      const at = check.plays.findIndex((play) => play.id === id);
      const first = chainStart(check.plays, check.plays[at]);
      const own = check.plays[at].readsEarlierPlays === true ? playSides(check.plays[at], check.sides) : [];
      const before = first !== null ? check.plays.slice(check.plays.indexOf(first), at)
        : check.plays.slice(0, at).filter((play) => playSides(play, own).length > 0);
      for (const play of before) needed.add(play.id);
    }
    return needed;
  };
  const replays = new Map();
  for (const check of checks) {
    for (const play of check.plays) {
      const chain = check.plays.filter((one) => one !== play && chainStart(check.plays, one) === play).map((one) => one.id);
      const failed = check.rows.filter((row) => (row.play === play.id ? row.afterOthers : chain.includes(row.play)) && (row.status === 'incomplete' || row.unheld?.length > 0 || row.differs));
      if (failed.length === 0) continue;
      let ids = needing(check, [play.id, ...chain]);
      const kind = chain.length > 0 ? 'chain' : ids.size > 1 ? 'reader' : 'alone';
      const compared = failed.filter((row) => row.status === 'complete')
        .flatMap((row) => [...(row.unheld ?? []).map((item) => item.against), ...(row.differs ?? [])].map((against) => ({ play: row.play, against: ids.has(against) ? null : against })));
      const others = compared.filter(({ against }) => against !== null);
      const together = others.length === compared.length && failed.every((row) => row.status === 'complete');
      const partners = together ? [...new Set(others.map(({ against }) => against))] : [];
      if (together) ids = needing(check, [...ids, ...partners]);
      const key = JSON.stringify([check.id, kind, [...ids].sort()]);
      if (!replays.has(key)) replays.set(key, { check, play: play.id, kind, ids, partners, unjudged: together ? [] : others, failed: new Set() });
      for (const row of failed) replays.get(key).failed.add(row.play);
    }
  }
  for (const { check, play, kind, ids, partners, unjudged: others, failed } of [...replays.values()].slice(0, ITEMS_SHOWN)) {
    const builds = [
      ...(values.build ?? []).map((build) => [build.slice(0, build.indexOf('=')), build.slice(build.indexOf('=') + 1)])
        .filter(([name]) => 'folder' in (check.value.builds?.[name.split('.').at(-1)] ?? {})).map(([name, folder]) => [name, path.resolve(folder)]),
      ...Object.entries(check.builds).flatMap(([side, { builds: kept }]) => Object.entries(kept).filter(([, build]) => build?.path).map(([role, build]) => [`${side}.${role}`, build.path])),
    ];
    const command = [
      'node', process.argv[1], 'check', check.file,
      '--only', check.plays.filter((one) => ids.has(one.id)).map((one) => `${check.id}/${one.id}`).join(','), '--out', `${out}-${check.id}.${play}`,
      ...builds.flatMap((build) => ['--build', build.join('=')]), ...(values.label ?? []).flatMap((label) => ['--label', label]), ...(values.tries === undefined ? [] : ['--tries', values.tries]),
    ].map((word) => (/^[A-Za-z0-9_./=:,+@%-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(' ');
    const names = listed([...failed].map((id) => `${check.id}/${id}`));
    const beside = partners.length > 0 ? ` together with ${partners.map((id) => `${check.id}/${id}`).join(', ')}, which it compares with` : '';
    if (kind === 'chain') log(`  ${names} failed after a quit or kill start, going on from what the chain's earlier plays saved; to play the whole chain${beside}:`);
    else if (failed.size > 1) log(`  ${names} failed after other plays on their launch, only in how they compare; to play them together:`);
    else log(`  ${names} failed after other plays on its launch; to play it${kind === 'reader' ? ' with only the plays it reads' : beside === '' ? ' alone' : ''}${beside}:`);
    log(`    ${command}`);
    const unjudged = new Map();
    for (const { play: id, against } of others) unjudged.set(against, (unjudged.get(against) ?? new Set()).add(`${check.id}/${id}`));
    const notes = [...unjudged].map(([against, plays]) => `not judged there: what compares ${listed([...plays])} with ${check.id}/${against}`);
    for (const note of notes.slice(0, ITEMS_SHOWN)) log(`    ${note}`);
    if (notes.length > ITEMS_SHOWN) log(`    nor what compares them with ${notes.length - ITEMS_SHOWN} more plays`);
  }
  const unprinted = [...replays.values()].slice(ITEMS_SHOWN).flatMap(({ check, failed }) => [...failed].map((id) => `${check.id}/${id}`));
  if (unprinted.length > 0) log(`  failed after other plays too, with no command printed: ${listed(unprinted)}`);
  for (const signal of SIGNALS) process.off(signal, onSignal);
  return summary.exit;
}

