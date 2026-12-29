import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { SCRIPT_PATH as CAPTURE_SCRIPT_PATH, captureSource, installProgressCode, loadResumingInstall } from './animation-capture.js';
import { screenshotReply } from './backdrop.js';
import { RECORDER_SCRIPT_PREFIX, clipTiming, ffmpegProgram, prepareClip, recordClip, settleRecord, sizeScreens } from './clip-recording.js';
import { CALLER_FORM, CALLER_RE } from './compare/expect.js';
import { savesFrame } from './compare/producers.js';
import { conditionIncludes, conditionProblems, conditionResolves } from './conditions.js';
import { isGameRunning, runChild } from './game-process.js';
import {
  LOCKSTEP_FPS, MAX_FRAME_RATE, advanceFrames, advancePace, framesOf, lacksLockstep, letRunClockGo, lockstep,
} from './lockstep.js';
import { collectLogDelta, readsUmmLog, snapshotLogs } from './log-delta.js';
import { conditionedPlanProblems, isConditionedPlan, isDrive, planBound } from './plan-runner.js';
import { csString } from './remote-files.js';
import {
  BRO_SELECTION_RECORD_CODE, BRO_SELECTION_RESTORE_CODE, INCLUDE_LINE, INCLUDE_SOURCES, LEVEL_SEED_SLICE_MS, LEVEL_SEED_UNHOOK_CODE, OPAQUE_ORDER_LET_CODE, declareOnce, includeClasses, installLevelSeed, opaqueOrderHold,
  sendDeclaredOnce,
} from './script-include.js';
import { REPLY_MAX_CHARS, writeReplyFile } from './reply-bound.js';
import { ARG_ROOT, declarationProblems, issuesRoots, namesProblems, resolveInGame, typedRoots } from './steps/record-columns.js';
import { cropProblem, pngEncoderProblem, pngSize, scaleProblem, shapePng } from './still-image.js';
import {
  COMMAND_CANCELED, COMMAND_TIMEOUT, DEFAULT_COMMAND_TIMEOUT_MS, HANDSHAKE_TIMEOUT, NO_PROGRESS_MS, canceledError, capitalized, commandTimeout, isGoneMessage, toolCommand,
  withoutUnloadAdvice,
} from './unity-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SCRIPTS_DIR = path.join(__dirname, '..', 'scripts');
export const CSHARP_SCRIPTS_DIR = path.join(SCRIPTS_DIR, 'csharp');
export const TEST_SCRIPTS_DIR = path.join(SCRIPTS_DIR, 'tests');

export const NODE_ONLY_TOOLS = new Set([
  'capture_animations',
  'launch_game',
  'stop_game',
  'read_log',
  'list_scripts',
  'list_test_scripts',
  'run_test_script',
  'restart_server',
]);

const SOURCE_REQUIRED_TOOLS = new Set(['execute_script']);
export const CAPTURE_STEP_PATH = 'capture_animations';

const INCLUDING_PARAMS = { execute_code: 'code', execute_script: 'source' };
const DECLARED_TYPE = /\b(?:class|struct|interface|enum)\s+([A-Za-z_]\w*)/g;

const LEVEL_SEED_NAME = /\bLevelSeed\b/;
const SCENE_LOADS_SLOT = 'UnityInspector.SceneLoads';
export const STEP_SCRIPT_PREFIX = 'unity-inspector-mcp-step-';

const STEP_ONLY_PARAMS = {
  execute_script: { source: { type: 'string' }, name: { type: 'string' }, origin: { type: 'string' } },
};

export function unknownArgumentsProblem(tool, params, toolArguments, extra = {}) {
  const declared = toolArguments?.get(tool);
  if (!declared || params === null || typeof params !== 'object' || Array.isArray(params)) return null;

  const valid = [...Object.keys(declared), ...Object.keys(extra)];
  const unknown = Object.keys(params).filter((key) => !valid.includes(key));
  if (unknown.length === 0) return null;

  const names = unknown.map((key) => `"${key}"`).join(', ');
  return `${tool} has no argument${unknown.length > 1 ? 's' : ''} ${names}; ` +
    (valid.length > 0 ? `its arguments are ${valid.join(', ')}` : 'it takes no arguments');
}

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => isPlainObject(value),
  array: (value) => Array.isArray(value),
};

const TYPE_NAMES = {
  string: 'a string', number: 'a number', integer: 'an integer', boolean: 'a boolean', object: 'an object', array: 'an array',
};

function sentValue(value) {
  if (Array.isArray(value)) return 'an array';
  if (isPlainObject(value)) return 'an object';
  if (typeof value === 'string') return JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}...` : value);
  return String(value);
}

function schemaProblem(schema, value, where) {
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length > 0 && !types.some((type) => TYPE_CHECKS[type]?.(value))) {
    return `${where} must be ${types.map((type) => TYPE_NAMES[type]).join(' or ')}, got ${sentValue(value)}`;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return `${where} must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(', ')}, got ${sentValue(value)}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const problem = schemaProblem(schema.items, value[i], `${where}[${i}]`);
      if (problem) return problem;
    }
  }
  if (isPlainObject(value) && schema.properties) {
    for (const [key, item] of Object.entries(value)) {
      if (item === null || item === undefined || !schema.properties[key]) continue;
      const problem = schemaProblem(schema.properties[key], item, `${where}.${key}`);
      if (problem) return problem;
    }
  }
  return null;
}

export function argumentTypeProblems(tool, params, toolArguments, extra = {}) {
  const declared = toolArguments?.get(tool);
  if (!declared || !isPlainObject(params)) return [];

  const schemas = { ...declared, ...extra };
  return Object.entries(params)
    .filter(([key, value]) => value !== null && value !== undefined && schemas[key])
    .map(([key, value]) => schemaProblem(schemas[key], value, key))
    .filter(Boolean)
    .map((problem) => `${tool}: ${problem}`);
}

export function withoutNullArguments(params) {
  if (!isPlainObject(params)) return params;
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== null));
}

const EXPECT_KEYS = ['success', 'contains', 'notContains'];

function expectProblems(expect, waits = () => false) {
  if (typeof expect !== 'object' || expect === null || Array.isArray(expect)) {
    return waits(expect) ? [] : ['"expect" must be an object'];
  }

  const problems = [];
  for (const key of Object.keys(expect)) {
    if (!EXPECT_KEYS.includes(key)) {
      problems.push(`unknown "expect" key "${key}" (allowed: ${EXPECT_KEYS.join(', ')})`);
    }
  }
  if ('success' in expect && !waits(expect.success) && typeof expect.success !== 'boolean') {
    problems.push('"expect.success" must be a boolean');
  }
  for (const key of ['contains', 'notContains']) {
    if (!(key in expect) || waits(expect[key])) continue;
    const value = expect[key];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      problems.push(`"expect.${key}" must be an array of strings`);
    } else if (value.length === 0) {
      problems.push(`"expect.${key}" must not be empty`);
    }
  }
  if (!EXPECT_KEYS.some((key) => key in expect)) {
    problems.push(`"expect" must check at least one of ${EXPECT_KEYS.join(', ')}`);
  }
  return problems;
}

export function evaluateExpectations(expect, { result, errorMessage = null }) {
  const met = [];
  const unmet = [];

  const threw = errorMessage !== null && errorMessage !== undefined;
  const success = threw ? false : !(result && typeof result === 'object' && result.success === false);
  const haystacks = threw ? [errorMessage] : [JSON.stringify(result, null, 2) ?? ''];
  const value = threw ? undefined : replyResult(result);
  if (typeof value === 'string') {
    haystacks.push(value);
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null) {
        haystacks.push(JSON.stringify(isPlainObject(result) && 'result' in result ? { ...result, result: parsed } : parsed, null, 2));
      }
    } catch {}
  }
  const found = (needle) => haystacks.some((haystack) => haystack.includes(needle));

  if (expect.success !== undefined) {
    if (success === expect.success) {
      met.push(`success=${success}`);
    } else {
      const error = threw ? errorMessage : success ? null : result.error;
      unmet.push(`expected success=${expect.success}, got ${success}${error ? `: ${String(error).trim().split('\n')[0]}` : ''}`);
    }
  }

  for (const needle of expect.contains || []) {
    if (found(needle)) {
      met.push(`result contains ${JSON.stringify(needle)}`);
    } else {
      unmet.push(`expected result to contain ${JSON.stringify(needle)}`);
    }
  }

  for (const needle of expect.notContains || []) {
    if (found(needle)) {
      unmet.push(`expected result not to contain ${JSON.stringify(needle)}`);
    } else {
      met.push(`result does not contain ${JSON.stringify(needle)}`);
    }
  }

  return { met, unmet };
}

export function parseScriptMetadata(content) {
  const metadata = {};
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('//')) break;

    const match = trimmed.match(/^\/\/\s*#(\w+)\s+(.*)/);
    if (match) {
      const key = match[1];
      const value = match[2].trim();
      if (key === 'args') {
        if (!metadata.args) metadata.args = [];
        metadata.args.push(value);
      } else {
        metadata[key] = value;
      }
    }
  }
  return metadata;
}

export async function listCSharpScripts(dir = CSHARP_SCRIPTS_DIR) {
  try {
    await fs.mkdir(dir, { recursive: true });
    const files = await fs.readdir(dir);
    const scripts = [];
    const errors = [];

    for (const file of files) {
      if (!file.endsWith('.cs')) continue;

      try {
        const filePath = path.join(dir, file);
        const content = await fs.readFile(filePath, 'utf-8');
        const metadata = parseScriptMetadata(content);

        scripts.push({
          file,
          name: metadata.name || file.replace('.cs', ''),
          description: metadata.description || 'No description',
          tags: metadata.tags || '',
          args: metadata.args || [],
          path: filePath,
        });
      } catch (err) {
        errors.push(`${file}: ${err.message}`);
      }
    }

    return {
      count: scripts.length,
      scripts,
      scriptsDirectory: dir,
      ...(errors.length > 0 ? { errors } : {}),
    };
  } catch (err) {
    return {
      error: err.message,
      count: 0,
      scripts: [],
    };
  }
}

export async function buildScriptCatalog() {
  const result = await listCSharpScripts();
  if (result.count === 0) {
    return '# C# Script Library\n\nNo scripts available yet. Create .cs files in scripts/csharp/ to add to the library.';
  }

  let catalog = '# C# Script Library\n\n';
  for (const script of result.scripts) {
    let line = `- ${script.name}: ${script.description}`;
    if (script.tags) {
      line += ` [tags: ${script.tags}]`;
    }
    if (script.args.length > 0) {
      line += ` [args: ${script.args.map(a => a.split(':')[0].trim()).join(', ')}]`;
    }
    catalog += line + '\n';
  }
  return catalog;
}

export function resolveInside(baseDir, candidate) {
  const resolved = path.resolve(baseDir, candidate);
  const relative = path.relative(baseDir, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Script path escapes the script library: ${candidate}`);
  }
  return resolved;
}

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

const CLOSEST_SCRIPT_COUNT = 3;

async function scriptByCatalogName(scriptPath, filePath, dir) {
  const { scripts } = await listCSharpScripts(dir);
  const wanted = scriptPath.trim().toLowerCase();
  const named = (script) => `${script.file} ("${script.name}")`;

  const matches = scripts.filter((script) => script.name.toLowerCase() === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Several library scripts are named "${scriptPath}" in the catalog: ${matches.map(named).join(', ')}. ` +
      'Pass the file name instead.'
    );
  }

  const distance = (script) => Math.min(
    editDistance(wanted, script.name.toLowerCase()),
    editDistance(wanted, script.file.replace(/\.cs$/, '').toLowerCase()),
  );
  const closest = scripts
    .map((script) => ({ script, score: distance(script) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, CLOSEST_SCRIPT_COUNT)
    .map(({ script }) => named(script));
  throw Object.assign(new Error(
    `Script not found: "${scriptPath}", taken as a library name, is neither a file in the script library ` +
    `(looked for ${filePath}) nor a script's catalog name.${closest.length > 0 ? ` Closest: ${closest.join(', ')}.` : ''}`
  ), { code: 'ENOENT' });
}

async function readScriptFile(file, takenAs) {
  let source;
  try {
    source = await fs.readFile(file, 'utf-8');
  } catch (err) {
    const reason = err.code === 'ENOENT' ? 'no file exists there' : `it could not be read (${err.code ?? err.message})`;
    throw Object.assign(new Error(`Script not found: ${file}, taken as ${takenAs}: ${reason}.`), { code: err.code });
  }
  const origin = await fs.realpath(file);
  return { source: includeClasses(source, Object.keys(INCLUDE_SOURCES), []), name: path.basename(origin, '.cs'), origin };
}

export async function readScriptSource(scriptPath, { dir = CSHARP_SCRIPTS_DIR } = {}) {
  if (path.isAbsolute(scriptPath)) {
    return readScriptFile(scriptPath, 'an absolute path');
  }

  let resolved = scriptPath;
  if (!resolved.endsWith('.cs')) {
    resolved += '.cs';
  }

  const filePath = resolveInside(dir, resolved);
  try {
    return await readScriptFile(filePath, 'a library name');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const script = await scriptByCatalogName(scriptPath, filePath, dir);
  return readScriptFile(script.path, 'a library name');
}

export async function loadedScriptName(given, { dir = CSHARP_SCRIPTS_DIR } = {}) {
  try {
    return (await readScriptSource(given, { dir })).name;
  } catch {
    return given;
  }
}

export async function listTestScripts(dir = TEST_SCRIPTS_DIR) {
  const scripts = [];
  const errors = [];

  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') errors.push(`${dir}: ${err.message}`);
  }

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const filePath = path.join(dir, file);
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const script = JSON.parse(content);

      scripts.push({
        name: file,
        title: script.name || file,
        description: script.description || 'No description',
        steps: script.steps?.length || 0,
        ...(script.args && typeof script.args === 'object' ? { args: script.args } : {}),
        path: filePath,
      });
    } catch (err) {
      errors.push(`${file}: ${err.message}`);
    }
  }

  return {
    count: scripts.length,
    scripts,
    scriptsDirectory: dir,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

export async function resolveTestScriptPath(scriptNameOrPath) {
  if (path.isAbsolute(scriptNameOrPath)) return scriptNameOrPath;

  let name = scriptNameOrPath;
  if (!name.endsWith('.json')) name += '.json';

  const resolved = resolveInside(TEST_SCRIPTS_DIR, name);
  try {
    await fs.access(resolved);
    return resolved;
  } catch {
    throw new Error(`Test script not found: ${scriptNameOrPath} (looked in ${resolved})`);
  }
}

const UNTIL_KEYS = ['timeout', 'interval'];
// setTimeout runs a longer delay at once
const MAX_WAIT_MS = 2147483647;
const STEP_KEYS = ['command', 'params', 'wait', 'expect', 'until', 'report', 'record', 'save', 'image', 'read', 'waitFor'];
const SCRIPT_KEYS = ['name', 'description', 'args', 'steps', 'cleanup', 'continueOnFailure', 'expectCallers', 'hold', 'frameRate'];
const IMAGE_KEYS = ['crop', 'scale', 'name'];
const IMAGE_NAME = /^[a-z0-9-]{1,64}$/;
const MAX_DECLARATIONS = 64;
const MAX_WITHIN_FRAMES = 3600;
const WAIT_KEYS = ['cond', 'within'];
const EXPECTED_CALLER_KEYS = ['record', 'caller'];

export const holdsToEnd = (script) => script?.hold === true || Object.hasOwn(script ?? {}, 'frameRate');
export const stepsNameLevelSeed = (steps) => steps.some((step) => {
  const key = INCLUDING_PARAMS[step.command];
  const source = key && (step.sendParams ?? step.params)?.[key];
  return typeof source === 'string' && LEVEL_SEED_NAME.test(source);
});
const rateOf = (script) => (Number.isInteger(script?.frameRate) ? script.frameRate : LOCKSTEP_FPS);
const conditionedStep = (step) => isPlainObject(step) && step.command === 'simulate_input' && isConditionedPlan(step.params);
const isRecordedConditionedPlan = (step) => conditionedStep(step) && Object.hasOwn(step, 'record');
const stepName = (step) => step?.command ?? (isPlainObject(step) ? ['read', 'waitFor'].find((key) => Object.hasOwn(step, key)) : undefined);

const planConditions = (params) => {
  const conditions = [];
  const plan = (list, path) => (Array.isArray(list) ? list : []).forEach((entry, at) => {
    if (isPlainObject(entry) && entry.cond !== undefined) conditions.push({ cond: entry.cond, path: `${path}[${at}].cond` });
  });
  if (Array.isArray(params.tracks)) params.tracks.forEach((track, at) => plan(track, `tracks[${at}]`));
  else plan(params.sequence, 'sequence');
  if (isPlainObject(params.until) && params.until.cond !== undefined) conditions.push({ cond: params.until.cond, path: 'until.cond' });
  return conditions;
};

const recordIndex = (steps, name) => (Array.isArray(steps) ? steps : []).findIndex((step) => isPlainObject(step) && isPlainObject(step.record) && step.record.name === name);

function unknownKeyProblems(value, allowed, what) {
  return Object.keys(value)
    .filter((key) => !allowed.includes(key))
    .map((key) => `unknown ${what} key "${key}" (allowed: ${allowed.join(', ')})`);
}

function pollProblems({ timeout, interval }, where) {
  const problems = [];
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
    problems.push(`"${where}.timeout" must be a number of seconds, 0 or more`);
  }
  if (interval !== undefined && (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0)) {
    problems.push(`"${where}.interval" must be a positive number of seconds`);
  }
  return problems;
}

function untilProblems(until) {
  if (typeof until !== 'object' || until === null || Array.isArray(until)) {
    return ['"until" must be an object'];
  }

  const problems = [];
  for (const key of Object.keys(until)) {
    if (!UNTIL_KEYS.includes(key)) {
      problems.push(`unknown "until" key "${key}" (allowed: ${UNTIL_KEYS.join(', ')})`);
    }
  }
  return [...problems, ...pollProblems(until, 'until')];
}

const holdsPlaceholder = (value) => {
  const names = new Set();
  substitute(value, {}, names);
  return names.size > 0;
};

export function validateTestScriptSteps(steps, { label = 'step', toolArguments = null, first = 0, script = null } = {}) {
  const unsupported = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const where = `${label} ${first + i + 1}`;
    const command = step?.command;
    const unfilled = Boolean(step?.[SAVED]?.has('params'));
    const senders = isPlainObject(step) ? ['read', 'waitFor'].filter((key) => Object.hasOwn(step, key)) : [];
    if (isPlainObject(step)) {
      for (const problem of unknownKeyProblems(step, STEP_KEYS, 'step')) unsupported.push(`${where}: ${problem}`);
    }
    if (senders.length > 0) {
      if (senders.length > 1) unsupported.push(`${where}: a step is one of ${senders.map((key) => `"${key}"`).join(', ')}, not several`);
      for (const key of ['command', 'params']) {
        if (step[key] !== undefined) unsupported.push(`${where}: a "${senders[0]}" step takes no "${key}"`);
      }
    } else if (!command) {
      unsupported.push(`${where}: missing "command"`);
    } else if (NODE_ONLY_TOOLS.has(command)) {
      unsupported.push(`${where}: "${command}" is implemented by the MCP server, not the game`);
    } else if (toolArguments && !toolArguments.has(command)) {
      const gameTools = [...toolArguments.keys()].filter((tool) => !NODE_ONLY_TOOLS.has(tool));
      unsupported.push(`${where}: "${command}" is not a tool; the game-side tools are ${gameTools.join(', ')}`);
    } else {
      if (SOURCE_REQUIRED_TOOLS.has(command)) {
        const hasPath = typeof step.params?.path === 'string' && step.params.path.length > 0;
        const hasSource = Boolean(step.params?.source);
        if (hasPath && hasSource) {
          unsupported.push(`${where}: "${command}" takes params.path or params.source, not both`);
        } else if (!hasPath && !hasSource) {
          unsupported.push(`${where}: "${command}" needs params.path (a library script) or params.source`);
        } else if (hasSource && !(typeof step.params.name === 'string' && step.params.name.length > 0)) {
          unsupported.push(`${where}: "${command}" with params.source needs params.name, the name the script loads under`);
        }
      }
      try {
        if (!unfilled) toolCommand(command, step.params ?? {});
      } catch (err) {
        unsupported.push(`${where}: ${err.message}`);
      }
    }

    const gameCommand = command && !NODE_ONLY_TOOLS.has(command);
    const stray = gameCommand && unknownArgumentsProblem(command, step.params, toolArguments, STEP_ONLY_PARAMS[command]);
    if (stray) unsupported.push(`${where}: ${stray}`);
    if (gameCommand && isPlainObject(step.params) && Object.hasOwn(step.params, 'detail')) {
      unsupported.push(`${where}: a step always gets the game's full reply, so its params take no "detail"`);
    }
    if (gameCommand && !unfilled) {
      for (const problem of argumentTypeProblems(command, step.params, toolArguments, STEP_ONLY_PARAMS[command])) {
        unsupported.push(`${where}: ${problem}`);
      }
      if (command === 'wait_for_game') {
        for (const problem of pollProblems({ timeout: 60, ...step.params }, 'params')) unsupported.push(`${where}: ${problem}`);
      }
    }

    if (step?.expect !== undefined) {
      for (const problem of expectProblems(step.expect, step[SAVED]?.has('expect') ? holdsPlaceholder : undefined)) {
        unsupported.push(`${where}: ${problem}`);
      }
    }
    if (step?.until !== undefined) {
      for (const problem of untilProblems(step.until)) {
        unsupported.push(`${where}: ${problem}`);
      }
      if (step.expect === undefined) {
        unsupported.push(`${where}: "until" needs an "expect" to poll for`);
      }
      if (command === 'wait_for_game') unsupported.push(`${where}: a "wait_for_game" step takes no "until": it polls by its own "timeout"`);
    }
    if (step?.wait !== undefined
      && (typeof step.wait !== 'number' || !Number.isFinite(step.wait) || step.wait < 0 || step.wait > MAX_WAIT_MS)) {
      unsupported.push(`${where}: "wait" must be a number of milliseconds from 0 to ${MAX_WAIT_MS}`);
    }
    if (step?.report !== undefined && typeof step.report !== 'boolean') {
      unsupported.push(`${where}: "report" must be a boolean`);
    }
    if (step?.save !== undefined && !(typeof step.save === 'string' && PLACEHOLDER_NAME.test(step.save))) {
      unsupported.push(`${where}: "save" must be a name of letters, digits, _ and -, not starting with a digit or -`);
    }
    if (!isPlainObject(step)) continue;
    const problems = [];
    if (step.command === 'simulate_input') {
      problems.push(...conditionedPlanProblems(step.params, { where: '"params"', pending: holdsPlaceholder, rate: rateOf(script) }));
      if (isDrive(step.params) && Object.hasOwn(step, 'record')) problems.push('a "goTo" can\'t be recorded: drive in a step of its own, then record');
    }
    if (conditionedStep(step) && !Object.hasOwn(step, 'record')) {
      if (step.until !== undefined) problems.push('a conditioned "simulate_input" step takes no "until": it advances the game itself');
      if (label === 'cleanup step') {
        problems.push('a conditioned "simulate_input" plan runs only in a record or in the main steps, which a run can hold, not in cleanup');
      } else if (script && !holdsToEnd(script)) {
        problems.push('a conditioned "simulate_input" plan runs only in a record or in a held run: set "hold": true on the script');
      }
    }
    if (step.command === 'execute_script' && step.params?.path === CAPTURE_STEP_PATH) {
      if (label === 'cleanup step') problems.push(`"path": "${CAPTURE_STEP_PATH}" loads only in the main steps, which a run can hold, not in cleanup`);
      else if (script && !holdsToEnd(script)) problems.push(`"path": "${CAPTURE_STEP_PATH}" loads only in a held run: set "hold": true on the script`);
      if (script && rateOf(script) !== LOCKSTEP_FPS) problems.push(`"path": "${CAPTURE_STEP_PATH}" sweeps only at ${LOCKSTEP_FPS} frames a second, and the script's "frameRate" is ${script.frameRate}`);
    }
    if (Object.hasOwn(step, 'image')) {
      const { image } = step;
      if (label === 'cleanup step') problems.push('"image" goes on a step, not a cleanup step: a cleanup step\'s screenshot is never an output');
      else if (step.command !== 'take_screenshot') problems.push(`"image" goes on a take_screenshot step, not ${JSON.stringify(step.command)}`);
      else if (!isPlainObject(image)) problems.push(`"image" must be an object {crop, scale, name}, got ${JSON.stringify(image)}`);
      else {
        problems.push(...Object.keys(image).filter((key) => !IMAGE_KEYS.includes(key))
          .map((key) => `unknown "image" key "${key}" (allowed: ${IMAGE_KEYS.join(', ')})`));
        const shape = [image.crop !== undefined && cropProblem(image.crop), image.scale !== undefined && scaleProblem(image.scale)];
        problems.push(...shape.filter(Boolean).map((problem) => `"image": ${problem}`));
        if (image.name !== undefined && !(typeof image.name === 'string' && IMAGE_NAME.test(image.name))) {
          problems.push(`"image.name" must be 1 to 64 lowercase letters, digits and -, got ${JSON.stringify(image.name)}`);
        }
      }
    }
    if (Object.hasOwn(step, 'read')) {
      const declarations = step.read;
      if (!Array.isArray(declarations) || declarations.length === 0) {
        problems.push(`"read" must be a list of 1 to ${MAX_DECLARATIONS} declared reads, got ${JSON.stringify(declarations)}`);
      } else if (declarations.length > MAX_DECLARATIONS) {
        problems.push(`"read" declares ${declarations.length} reads, over the limit of ${MAX_DECLARATIONS}`);
      } else {
        problems.push(...declarations.flatMap((decl, index) => (JSON.stringify(decl).includes('{{')
          ? [`"read" declaration ${index + 1} holds a placeholder, which a declaration never takes: write its values out, got ${JSON.stringify(decl)}`]
          : declarationProblems(decl, { where: `"read" declaration ${index + 1}` }))));
        problems.push(...namesProblems(declarations, '"read"'));
      }
    }
    if (Object.hasOwn(step, 'waitFor')) {
      const wait = step.waitFor;
      if (!isPlainObject(wait)) problems.push(`"waitFor" must be an object {cond, within}, got ${JSON.stringify(wait)}`);
      else {
        problems.push(...Object.keys(wait).filter((key) => !WAIT_KEYS.includes(key))
          .map((key) => `"waitFor": unknown key "${key}" (allowed: ${WAIT_KEYS.join(', ')})`));
        problems.push(...conditionProblems(wait.cond, { where: '"waitFor.cond"', pending: holdsPlaceholder }));
        if (!holdsPlaceholder(wait.within) && (!Number.isInteger(wait.within) || wait.within < 1 || wait.within > MAX_WITHIN_FRAMES)) {
          problems.push(`"waitFor.within" must be a whole number of frames from 1 to ${MAX_WITHIN_FRAMES}, got ${JSON.stringify(wait.within)}`);
        }
        if (step.until !== undefined) problems.push('a "waitFor" step takes no "until": it advances the game itself');
        if (label === 'cleanup step') {
          problems.push('"waitFor" runs only in the main steps, which a run can hold, not in cleanup');
        } else if (script && !holdsToEnd(script)) {
          problems.push('"waitFor" runs only in a held run: set "hold": true on the script');
        }
      }
    }
    for (const problem of problems) unsupported.push(`${where}: ${problem}`);
  }

  return unsupported;
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const ARG_DECLARATION_KEYS = ['default', 'description'];

function argDeclarationProblems(declared) {
  if (declared === undefined) return [];
  if (!isPlainObject(declared)) return ['"args" must be an object of { default, description } declarations'];

  const problems = [];
  for (const [name, declaration] of Object.entries(declared)) {
    if (!isPlainObject(declaration)) {
      problems.push(`args.${name}: must be an object with "default" and/or "description"`);
      continue;
    }
    for (const key of Object.keys(declaration)) {
      if (!ARG_DECLARATION_KEYS.includes(key)) {
        problems.push(`args.${name}: unknown key "${key}" (allowed: ${ARG_DECLARATION_KEYS.join(', ')})`);
      }
    }
    if ('description' in declaration && typeof declaration.description !== 'string') {
      problems.push(`args.${name}: "description" must be a string`);
    }
  }
  return problems;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][\w-]*)((?:\.[\w-]+)*)\s*\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{\s*([A-Za-z_][\w-]*)((?:\.[\w-]+)*)\s*\}\}$/;
const PLACEHOLDER_NAME = /^[A-Za-z_][\w-]*$/;
const SAVED = Symbol('the keys holding saved placeholders');
const FILLED_KEYS = ['params', 'record', 'expect', 'waitFor'];
const UNFILLED = Symbol('a member the value lacks');

const hasArg = (args, name) => Object.hasOwn(args, name) && args[name] !== undefined;

function memberOf(args, name, members, broken) {
  let value = args[name];
  let at = name;
  for (const key of members === '' ? [] : members.slice(1).split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) {
      const present = typeof value === 'object' && value !== null ? Object.keys(value) : [];
      const shown = present.length > 20 ? [...present.slice(0, 20), '…'] : present;
      const what = typeof value !== 'object' || value === null ? `which is ${JSON.stringify(value)}` : `whose members are ${shown.join(', ') || 'none'}`;
      broken?.push(`{{${name}${members}}} reads a member "${key}" that ${at} lacks, ${what}`);
      return UNFILLED;
    }
    value = value[key];
    at = `${at}.${key}`;
  }
  return value;
}

export function substitute(value, args, missing, broken) {
  if (typeof value === 'string') {
    const whole = value.match(WHOLE_PLACEHOLDER);
    if (whole) {
      if (!hasArg(args, whole[1])) {
        missing.add(whole[1]);
        return value;
      }
      const member = memberOf(args, whole[1], whole[2], broken);
      return member === UNFILLED ? value : structuredClone(member);
    }
    return value.replace(PLACEHOLDER, (placeholder, name, members) => {
      if (!hasArg(args, name)) {
        missing.add(name);
        return placeholder;
      }
      const member = memberOf(args, name, members, broken);
      if (member === UNFILLED) return placeholder;
      return typeof member === 'string' ? member : JSON.stringify(member);
    });
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, args, missing, broken));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, args, missing, broken)]));
  }
  return value;
}

const savesBefore = (saver, label, index) => (label === 'step'
  ? saver.label === 'step' && saver.index < index
  : saver.label === 'step' || saver.index < index);

const saverNames = (savers) => savers.map((saver) => `${saver.label} ${saver.index + 1}`).join(', ');

function applyArgs(steps, args, label, problems, savers) {
  return steps.map((step, i) => {
    if (!isPlainObject(step)) return step;
    const where = `${label} ${i + 1}`;
    const filled = { ...step };
    const pending = new Set();
    const saved = new Set();
    for (const key of FILLED_KEYS) {
      if (step[key] === undefined) continue;
      const missing = new Set();
      const broken = [];
      filled[key] = substitute(step[key], args, missing, broken);
      const carried = new Set();
      substitute(filled[key], {}, carried);
      for (const name of carried) if (savers.has(name)) missing.add(name);
      for (const problem of broken) problems.push(`${where}: ${problem}`);
      for (const name of missing) {
        if (!savers.has(name)) problems.push(`${where}: no value for {{${name}}} (pass it in args or declare a default)`);
        else {
          pending.add(key);
          saved.add(name);
        }
      }
    }
    if (pending.size === 0) return filled;

    for (const name of saved) {
      if (!savers.get(name).some((saver) => savesBefore(saver, label, i))) {
        problems.push(`${where}: {{${name}}} names the value ${saverNames(savers.get(name))} saves, which runs after this step`);
      }
    }
    if (pending.has('params')) {
      const early = new Set();
      if (step.command === 'unload_script') substitute(filled.params, {}, early);
      if (step.command === 'execute_script') {
        const { args: _, ...read } = isPlainObject(filled.params) ? filled.params : {};
        substitute(read, {}, early);
      }
      const refused = [...early].find((name) => savers.has(name));
      if (refused) {
        const what = step.command === 'unload_script' ? 'its params' : 'any param but args';
        problems.push(`${where}: ${step.command} reads its script before the run, so ${what} cannot hold the saved value {{${refused}}}`);
      }
    }
    return { ...filled, [SAVED]: pending };
  });
}

function expandIncludes(steps, label, problems, first = 0) {
  steps.forEach((step, i) => {
    const key = INCLUDING_PARAMS[step?.command];
    const source = key && step.params?.[key];
    if (typeof source !== 'string' || step[SAVED]?.has('params')) return;
    try {
      const expanded = includeClasses(source, Object.keys(INCLUDE_SOURCES), []);
      if (expanded !== source) step.sendParams = { ...step.params, [key]: expanded };
    } catch (err) {
      problems.push(`${label} ${first + i + 1}: ${err.message}`);
    }
  });
}

function fillSaved(step, index, label, { saved, savers, toolArguments, script }) {
  const pending = step?.[SAVED];
  if (!pending) return { step, problem: null };
  const named = new Set();
  const broken = [];
  const { sendParams, [SAVED]: _, ...filled } = step;
  const values = Object.fromEntries(saved);
  for (const key of pending) {
    filled[key] = key === 'params' && step.command === 'execute_script' && isPlainObject(step.params)
      ? { ...step.params, args: substitute(step.params.args, values, named, broken) }
      : substitute(step[key], values, named, broken);
  }
  const missing = [...named].filter((name) => savers.has(name));
  if (missing.length > 0 || broken.length > 0) {
    const problem = capitalized([...missing.map((name) => {
      const earlier = savers.get(name).filter((saver) => savesBefore(saver, label, index));
      return `no value was saved for {{${name}}}, which ${saverNames(earlier)} ${earlier.length > 1 ? 'save' : 'saves'}`;
    }), ...broken].join('; '));
    return { step: filled, problem };
  }
  const problems = validateTestScriptSteps([filled], { label, toolArguments, first: index, script });
  if (problems.length === 0 && pending.has('params')) expandIncludes([filled], label, problems, index);
  if (sendParams) filled.sendParams = pending.has('params') ? { ...sendParams, args: filled.params.args } : sendParams;
  return { step: filled, problem: problems.length > 0 ? problems.join('; ') : null };
}

const unfilledRecord = (step, index, problem) => ({
  step: index + 1, command: stepName(step), params: step.params, success: false, duration: 0, error: problem,
});

const replyResult = (reply) => (isPlainObject(reply) && 'result' in reply ? reply.result : reply);

function saveValue(saved, step, record, result) {
  if (!step.save || !record.success || result === undefined) return;
  let value = replyResult(result);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null) value = parsed;
    } catch {}
  }
  saved.set(step.save, value);
}

async function resolveScriptPaths(steps, label, problems) {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.command === 'unload_script' && typeof step.params?.path === 'string') {
      step.sendParams = { ...step.params, path: await loadedScriptName(step.params.path) };
      continue;
    }
    if (!SOURCE_REQUIRED_TOOLS.has(step.command) || !step.params?.path) continue;
    try {
      const { path: scriptPath, ...rest } = step.params;
      const script = scriptPath === CAPTURE_STEP_PATH ? { source: await captureSource(), name: scriptPath, origin: CAPTURE_SCRIPT_PATH } : await readScriptSource(scriptPath);
      step.sendParams = {
        ...rest,
        source: script.source,
        name: rest.name ?? script.name,
        origin: rest.origin ?? script.origin,
      };
    } catch (err) {
      problems.push(`${label} ${i + 1}: params.path "${step.params.path}": ${err.message}`);
    }
  }
}

export async function prepareTestScript(scriptOrName, givenArgs = {}, { toolArguments = null } = {}) {
  if (!isPlainObject(givenArgs)) throw new Error('"args" must be an object');

  let script = scriptOrName;
  if (!isPlainObject(script)) {
    const scriptPath = await resolveTestScriptPath(scriptOrName);
    console.error(`Loading test script: ${scriptPath}`);
    script = JSON.parse(await fs.readFile(scriptPath, 'utf-8'));
  }

  if (!script.steps || !Array.isArray(script.steps)) {
    throw new Error('Script must have a "steps" array');
  }
  if (script.cleanup !== undefined && !Array.isArray(script.cleanup)) {
    throw new Error('"cleanup" must be an array of steps');
  }

  const problems = [...unknownKeyProblems(script, SCRIPT_KEYS, 'script'), ...argDeclarationProblems(script.args)];
  if (script.continueOnFailure !== undefined && typeof script.continueOnFailure !== 'boolean') {
    problems.push('"continueOnFailure" must be a boolean');
  }
  if (Object.hasOwn(script, 'expectCallers')) {
    const entries = script.expectCallers;
    if (!Array.isArray(entries) || entries.length === 0) problems.push(`"expectCallers" must be a list of {record, caller}, got ${JSON.stringify(entries)}`);
    else {
      entries.forEach((entry, index) => {
        const where = `"expectCallers" entry ${index + 1}`;
        if (!isPlainObject(entry)) {
          problems.push(`${where} must be an object {record, caller}, got ${JSON.stringify(entry)}`);
          return;
        }
        problems.push(...Object.keys(entry).filter((key) => !EXPECTED_CALLER_KEYS.includes(key)).map((key) => `${where}: unknown key "${key}" (allowed: ${EXPECTED_CALLER_KEYS.join(', ')})`));
        if (typeof entry.caller !== 'string' || !CALLER_RE.test(entry.caller)) problems.push(`${where}'s "caller" must be ${CALLER_FORM}, got ${JSON.stringify(entry.caller)}`);
        if (typeof entry.record !== 'string' || recordIndex(script.steps, entry.record) === -1) problems.push(`${where}'s "record" must name a record of the steps, got ${JSON.stringify(entry.record)}`);
      });
    }
  }
  if (Object.hasOwn(script, 'hold') && typeof script.hold !== 'boolean') problems.push('"hold" must be a boolean');
  if (Object.hasOwn(script, 'frameRate')) {
    const rate = script.frameRate;
    if (!Number.isInteger(rate) || rate < 1 || rate > MAX_FRAME_RATE) problems.push(`"frameRate" must be a whole number of frames a second from 1 to ${MAX_FRAME_RATE}, got ${JSON.stringify(rate)}`);
    if (script.hold === false) problems.push('"frameRate" holds the run in lockstep to its end, so it takes no "hold": false');
  }
  const args = {};
  if (isPlainObject(script.args)) {
    for (const [name, declaration] of Object.entries(script.args)) {
      if (isPlainObject(declaration) && declaration.default !== undefined) args[name] = declaration.default;
    }
  }
  const declared = new Set(isPlainObject(script.args) ? Object.keys(script.args) : []);
  const savers = new Map();
  for (const [list, label] of [[script.steps, 'step'], [script.cleanup ?? [], 'cleanup step']]) {
    list.forEach((step, index) => {
      if (!isPlainObject(step) || typeof step.save !== 'string' || !PLACEHOLDER_NAME.test(step.save)) return;
      if (!savers.has(step.save)) savers.set(step.save, []);
      savers.get(step.save).push({ label, index });
    });
  }
  for (const [name, list] of savers) {
    if (declared.has(name)) problems.push(`${saverNames(list)}: "save" names the declared arg "${name}"`);
  }
  const placeholders = new Set();
  for (const step of [...script.steps, ...(script.cleanup ?? [])]) {
    if (isPlainObject(step)) for (const key of FILLED_KEYS) substitute(step[key], {}, placeholders);
  }
  const allowedArgs = new Set([...declared, ...[...placeholders].filter((name) => !savers.has(name))]);
  for (const [name, value] of Object.entries(givenArgs)) {
    if (value === undefined) continue;
    if (savers.has(name) && !declared.has(name)) problems.push(`arg "${name}" names the value ${saverNames(savers.get(name))} saves as the script runs`);
    else if (allowedArgs.has(name)) args[name] = value;
    else problems.push(`unknown arg "${name}" (allowed: ${[...allowedArgs].join(', ') || 'none'})`);
  }

  const steps = applyArgs(script.steps, args, 'step', problems, savers);
  const cleanup = applyArgs(script.cleanup ?? [], args, 'cleanup step', problems, savers);
  problems.push(
    ...validateTestScriptSteps(steps, { toolArguments, script }),
    ...validateTestScriptSteps(cleanup, { label: 'cleanup step', toolArguments, script }),
  );
  expandIncludes(steps, 'step', problems);
  expandIncludes(cleanup, 'cleanup step', problems);

  if (problems.length === 0) {
    await resolveScriptPaths(steps, 'step', problems);
    await resolveScriptPaths(cleanup, 'cleanup step', problems);
  }

  if (problems.length > 0) {
    throw new Error(
      'Test script steps run directly against the game, so they are limited to game-side commands ' +
      'and the arguments each one declares. ' +
      `Invalid script: ${problems.join('; ')}`
    );
  }

  const encoderProblems = [];
  for (const [list, label] of [[steps, 'step'], [cleanup, 'cleanup step']]) {
    for (const [i, step] of list.entries()) {
      if (!isPlainObject(step) || !Object.hasOwn(step, 'image')) continue;
      const { crop, scale = 1 } = step.image;
      if (crop === undefined && scale <= 1) continue;
      const problem = await pngEncoderProblem(runChild);
      if (problem) encoderProblems.push(`${label} ${i + 1}: ${problem}`);
    }
  }
  if (encoderProblems.length > 0) throw new Error(`Nothing was run, since the image cannot be cut: ${encoderProblems.join('; ')}`);

  return { script, steps, cleanup, args, savers };
}

function buildStepResult(step, index, duration, { result, errorMessage = null }) {
  const threw = errorMessage !== null && errorMessage !== undefined;
  const record = {
    step: index + 1,
    command: stepName(step),
    params: step.params,
    success: threw ? false : !(result && typeof result === 'object' && result.success === false),
    duration,
  };
  if (!threw) record.result = result;

  if (step.expect === undefined) {
    if (!record.success) {
      record.error = threw ? errorMessage : (result.error || 'Command reported failure');
    }
    return record;
  }

  const { met, unmet } = evaluateExpectations(step.expect, { result, errorMessage });
  record.success = unmet.length === 0;
  record.expect = step.expect;
  record.expectations = { met, unmet };
  if (threw) record.commandError = errorMessage;
  if (unmet.length > 0) record.error = `Unmet expectations: ${unmet.join('; ')}`;
  return record;
}

const delay = (ms, signal = null) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

// UMM flushes its log buffer only after more than 0.5s of summed Time.deltaTime
export const UMM_FLUSH_WAIT_MS = 600;

const STALL_PING_MS = 1000;

const activeLogRuns = new Set();

function liftReport(record, reply) {
  let value = replyResult(reply);
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (err) {
      record.success = false;
      record.error = `report: the step's result is not JSON (${err.message})`;
      return null;
    }
  }
  if (!isPlainObject(value)) {
    record.success = false;
    record.error = 'report: the step\'s result is not a JSON object';
    return null;
  }
  delete record.result;
  record.reportLifted = true;
  return value;
}

async function afterStep(step, result, record, context) {
  let after = result;
  const fields = {};
  if (Object.hasOwn(step, 'image')) {
    const { crop, scale = 1, name = `shot${record.step}` } = step.image;
    try {
      const input = after?.path;
      if (typeof input !== 'string' || input === '') throw new Error(`the screenshot's reply names no file, got ${JSON.stringify(input)}`);
      const output = `${input.replace(/\.png$/i, '')}-${name}.png`;
      let size;
      if (crop !== undefined || scale > 1) {
        const shaped = await shapePng({ ffmpeg: ffmpegProgram().program, input, output, crop, scale, signal: context.signal });
        size = [shaped.width, shaped.height];
      } else {
        await fs.copyFile(input, output);
        size = pngSize(output);
      }
      after = { ...after, image: { path: output, width: size[0], height: size[1] } };
    } catch (err) {
      throw new Error(`The image could not be cut: ${err.message}`);
    }
  }
  if (Object.hasOwn(step, 'read')) fields.threw = after.threw;
  return { result: after, fields };
}

function stepContext({ client, sleep, now, signal, hold }) {
  return {
    client, sleep, now, signal, hold,
    advance: async (frames, ended) => {
      if (!hold?.held) throw new Error('The run does not hold the game in lockstep, so no frames can be advanced');
      await advanceFrames(client, frames, advancePace(now), ended && (async () => {
        if (signal?.aborted) throw canceledError('the wait');
        return ended();
      }));
    },
  };
}

async function runStep(step, index, { client, owner = client, sleep, now, signal, hold = null, stuckReason, screenshots = null }) {
  const conditioned = conditionedStep(step) && !Object.hasOwn(step, 'record');
  const command = conditioned || Object.hasOwn(step, 'read') || Object.hasOwn(step, 'waitFor') ? null : toolCommand(step.command, step.sendParams ?? step.params ?? {});
  const { method, params } = command ?? {};
  const held = Boolean(hold?.held);
  const rate = hold?.rate ?? LOCKSTEP_FPS;
  const timeout = held && command ? commandTimeout(method, params, { lockstep: true, rate }) : null;
  const context = stepContext({ client, sleep, now, signal, hold });
  const started = now();
  const settling = step.command === 'wait_for_game';
  const poll = settling ? { timeout: 60, ...step.params } : step.until;
  const untilFrames = poll ? framesOf(poll.timeout * 1000, rate) : 0;
  const intervalFrames = poll ? Math.max(1, framesOf((poll.interval ?? 1) * 1000, rate)) : 0;
  const deadline = poll && !held ? started + poll.timeout * 1000 : null;
  const intervalMs = poll ? (poll.interval ?? 1) * 1000 : 0;

  let attempts = 0;
  let advanced = 0;
  let outcome;
  let record;
  for (;;) {
    attempts++;
    const attemptStarted = now();
    try {
      let result;
      if (conditioned) {
        await context.advance(0);
        const bound = planBound(step.params, rate);
        const drive = isDrive(step.params);
        const runner = drive ? 'PointDriver' : 'PlanRunner';
        const includes = drive ? ['BroMakerIssues', runner, 'ReadPath']
          : [...new Set([...planConditions(step.params).flatMap(({ cond }) => conditionIncludes(cond)), runner])].sort();
        // Keep each name's source the same and the script loaded: Mono never frees a compiled class, and the game aborts after enough of them
        const kind = drive ? 'Drive' : includes.includes('EventHook') ? 'PlanEvents' : 'Plan';
        const name = `${STEP_SCRIPT_PREFIX}${kind}`;
        let state = null;
        let loaded = null;
        let ended;
        let thrown = null;
        try {
          const armed = await client.sendCommand('execute_script', {
            source: includeClasses(`public class UnityInspectorStep${kind}
{
    private static ${runner} runner;

    public static void Main()
    {
        try
        {
            runner = ${runner}.Arm(ScriptContext.GetArg("plan", ""), int.Parse(ScriptContext.GetArg("rate", "")));
        }
        catch (Exception ex)
        {
            if (ex is ReadPath.ReadPathException && ex.InnerException == null) throw;
            // The mod's error for a Main() that threw leaves out the outer exception's type and every stack
            throw new Exception(ex.ToString());
        }
        GameObject host = new GameObject(ScriptContext.GetArg("object", ""));
        host.tag = "Unpausable";
        Object.DontDestroyOnLoad(host);
        ScriptContext.GameObjects.Add(host);
        PlanRunnerHost ticking = host.AddComponent<PlanRunnerHost>();
        ticking.Runner = runner;
        Func<bool> ended = () => ticking.State != null && ticking.Runner.Done;
        if (!ended()) Unity_Inspector_Mod.Lockstep.HoldWhen = ended;
    }

    public static void Unload()
    {
        if (runner != null) runner.Release();
        Unity_Inspector_Mod.Lockstep.HoldWhen = null;
    }

    public class PlanRunnerHost : MonoBehaviour
    {
        public ${runner} Runner;
        private int ticked = -1;
        private string state;

        public string State
        {
            get
            {
                if (ticked == Time.frameCount) return state;
                ticked = Time.frameCount;
                Dictionary<string, object> fields = new Dictionary<string, object>();
                fields["frame"] = ticked;
                try
                {
                    Runner.Tick();
                }
                catch (Exception ex)
                {
                    Runner.Release();
                    fields["done"] = true;
                    fields["error"] = ex is ReadPath.ReadPathException && ex.InnerException == null ? ex.Message : ex.ToString();
                    state = ReadPath.Json(fields);
                    return state;
                }
                fields["done"] = Runner.Done;
                state = ReadPath.Json(fields);
                if (Runner.Done) state = state.Substring(0, state.Length - 1) + ",\\"result\\":" + Runner.Result() + "}";
                return state;
            }
        }
    }

${includes.map((include) => `    // #include ${include}`).join('\n')}
}
`, includes),
            name,
            args: { plan: JSON.stringify(step.params), object: name, rate: String(rate) },
          });
          if (armed?.success !== true) {
            loaded = armed?.loaded === true;
            const compiler = armed?.compilerErrors ? `\ncompiler errors:\n${[armed.compilerErrors].flat().join('\n')}` : '';
            ended = { success: false, error: `The conditioned plan could not be started: ${withoutUnloadAdvice(armed?.error ?? 'no reply')}${compiler}` };
          } else {
            loaded = true;
            let instanceId = null;
            const read = async () => {
              const target = instanceId === null ? { path: `/${name}` } : { instanceId };
              const reply = await client.sendCommand('inspect_component', { ...target, componentType: 'PlanRunnerHost', memberPath: 'State' });
              if (reply?.success === false) throw new Error(`The plan runner could not be read: ${reply.error ?? 'no error given'}`);
              if (instanceId === null) instanceId = reply.instanceId;
              const state = JSON.parse(reply?.value);
              if (!isPlainObject(state) || typeof state.done !== 'boolean') throw new Error(`The plan runner's state is not one: ${JSON.stringify(reply?.value)}`);
              return state;
            };
            state = await read();
            if (!state.done) await context.advance(bound, async () => (state = await read()).done);
            if (!state.done) ended = { success: false, error: `The conditioned plan had not ended after ${bound} frames, its bound` };
            else if (state.error !== undefined) ended = { success: false, error: state.error };
            else ended = state.result;
          }
        } catch (err) {
          thrown = err;
        }
        let left = null;
        if (loaded !== false && !state?.done) {
          let unloadError = null;
          try {
            const reply = await client.sendCommand('unload_script', { name });
            if (reply?.success === false) unloadError = String(reply.error ?? 'the unload failed');
          } catch (err) {
            unloadError = err.message;
          }
          if (unloadError && !(loaded === null && /^Script not found/.test(unloadError))) left = `the plan runner script ${name} was not unloaded: ${unloadError}`;
        }
        if (thrown) {
          if (left) thrown.message = `${thrown.message}; ${left}`;
          throw thrown;
        }
        result = left ? { ...ended, error: `${ended.error}; ${left}` } : ended;
      } else if (Object.hasOwn(step, 'read')) {
        reading: {
          const resolves = step.read.map((decl, index) => `        readers[${index}] = ReadPath.Resolve(${csString(decl.name)}, ${csString(decl.of)}, ${csString(decl.path)}, ${decl.pick === undefined ? 'null' : csString(decl.pick)});`);
          const code = `
ReadPath.Reader[] readers = new ReadPath.Reader[${step.read.length}];
System.Collections.Generic.Dictionary<string, object> reply = new System.Collections.Generic.Dictionary<string, object>();
try
{
${resolves.join('\n')}
    System.Collections.Generic.Dictionary<string, object> values = new System.Collections.Generic.Dictionary<string, object>();
    object[] read = ReadPath.ReadAll(readers);
    int threw = 0;
    for (int i = 0; i < readers.Length; i++)
    {
        if (ReadPath.HoldsThrew(read[i])) threw++;
        values[readers[i].Name] = read[i];
    }
    reply["ok"] = true;
    reply["values"] = values;
    reply["threw"] = threw;
}
catch (ReadPath.ReadPathException ex)
{
    reply["ok"] = false;
    reply["error"] = ex.InnerException == null ? ex.Message : ex.ToString();
}
return ReadPath.Json(reply);
`;
          const sent = await sendDeclaredOnce(client, declareOnce(['ReadPath', 'BroMakerIssues'], code), { owner });
          if (!sent || sent.success === false) {
            const compiler = sent?.compilerErrors ? `\ncompiler errors:\n${sent.compilerErrors}` : '';
            const stack = sent?.stackTrace ? `\n${sent.stackTrace}` : '';
            result = { success: false, error: `The read failed in the game: ${sent?.error ?? 'no reply'}${stack}${compiler}` };
            break reading;
          }
          let answer;
          try {
            answer = JSON.parse(sent.result);
          } catch (err) {
            result = { success: false, error: `The read's reply is not JSON (${err.message}): ${JSON.stringify(sent.result)}` };
            break reading;
          }
          result = answer.ok !== true ? { success: false, error: answer.error } : { success: true, result: answer.values, threw: answer.threw };
        }
      } else if (Object.hasOwn(step, 'waitFor')) {
        await context.advance(0);
        const { cond, within } = step.waitFor;
        const describe = (each) => {
          if (typeof each === 'string') return each;
          if (each.event !== undefined) return `a call of ${each.event}${each.on !== undefined ? ` on ${each.on}` : ''}`;
          const member = (read) => `${read.of}${read.path ? `.${read.path}` : ''}`;
          return `${member(each)} ${each.op} ${isPlainObject(each.value) ? member(each.value) : JSON.stringify(each.value)}`;
        };
        const text = Array.isArray(cond) ? cond.map(describe).join(' and ') : describe(cond);
        const includes = conditionIncludes(cond);
        const kind = includes.includes('EventHook') ? 'WaitEvents' : 'Wait';
        const name = `${STEP_SCRIPT_PREFIX}${kind}`;
        let loaded = null;
        let ended;
        let thrown = null;
        try {
          const armed = await client.sendCommand('execute_script', {
            source: includeClasses(`public class UnityInspectorStep${kind}
{
    public static void Main()
    {
        try
        {
            Conditions.ConditionWatcher watcher = Conditions.Arm(ScriptContext.GetArg("cond", ""), ScriptContext.GetArg("object", ""), ScriptContext.GameObjects);
            if (!watcher.Judge()) Unity_Inspector_Mod.Lockstep.HoldWhen = watcher.Judge;
        }
        catch (Exception ex)
        {
            if (ex is ReadPath.ReadPathException && ex.InnerException == null) throw;
            // The mod's error for a Main() that threw leaves out the outer exception's type and every stack
            throw new Exception(ex.ToString());
        }
    }

    public static void Unload()
    {
        Unity_Inspector_Mod.Lockstep.HoldWhen = null;
    }

${includes.map((include) => `    // #include ${include}`).join('\n')}
}
`, includes),
            name,
            args: { cond: JSON.stringify(cond), object: name },
          });
          if (armed?.success !== true) {
            loaded = armed?.loaded === true;
            const compiler = armed?.compilerErrors ? `\ncompiler errors:\n${[armed.compilerErrors].flat().join('\n')}` : '';
            ended = { success: false, error: `waitFor: ${text} could not be armed: ${withoutUnloadAdvice(armed?.error ?? 'no reply')}${compiler}` };
          } else {
            loaded = true;
            let instanceId = null;
            const read = async () => {
              const target = instanceId === null ? { path: `/${name}` } : { instanceId };
              const reply = await client.sendCommand('inspect_component', { ...target, componentType: 'ConditionWatcher', memberPath: 'Verdict' });
              if (reply?.success === false) throw new Error(`The watcher could not be read: ${reply.error ?? 'no error given'}`);
              if (instanceId === null) instanceId = reply.instanceId;
              const verdict = JSON.parse(reply?.value);
              if (!isPlainObject(verdict) || typeof verdict.holds !== 'boolean') throw new Error(`The watcher's verdict is not one: ${JSON.stringify(reply?.value)}`);
              return verdict;
            };
            const waitStarted = now();
            let verdict = await read();
            const startFrame = verdict.frame;
            if (!verdict.holds) await context.advance(within, async () => (verdict = await read()).holds);
            const frames = verdict.frame - startFrame;
            const timing = { frames, frame: verdict.frame, values: verdict.values, msPerFrame: Math.round(((now() - waitStarted) / Math.max(1, frames)) * 100) / 100 };
            ended = verdict.holds ? { success: true, ...timing }
              : { success: false, error: `waitFor: ${text} still false after ${frames} frames; last values: ${JSON.stringify(verdict.values)}`, ...timing };
          }
        } catch (err) {
          thrown = err;
        }
        let left = null;
        if (loaded !== false && ended?.success !== true) {
          let unloadError = null;
          try {
            const reply = await client.sendCommand('unload_script', { name });
            if (reply?.success === false) unloadError = String(reply.error ?? 'the unload failed');
          } catch (err) {
            unloadError = err.message;
          }
          if (unloadError && !(loaded === null && /^Script not found/.test(unloadError))) left = `the watcher script ${name} was not unloaded: ${unloadError}`;
        }
        if (thrown) {
          if (left) thrown.message = `${thrown.message}; ${left}`;
          throw thrown;
        }
        result = left ? { ...ended, error: `${ended.error}; ${left}` } : ended;
      } else {
        const progress = method === 'execute_script' && params.compileOnly !== true && typeof params.source === 'string' ? installProgressCode(params.source) : null;
        const lines = method === 'execute_code' && typeof step.params?.code === 'string' ? step.params.code.split('\n') : [];
        const included = lines.map((line) => INCLUDE_LINE.exec(line)?.[1]).filter(Boolean);
        const once = command.once ?? (included.length > 0 && lines.every((line) => INCLUDE_LINE.test(line) || line.trim() === '') ? declareOnce(included, '') : null);
        if (progress) {
          result = await loadResumingInstall({ sendCommand: (sent, sentParams) => client.sendCommand(sent, sentParams, held ? commandTimeout(sent, sentParams, { lockstep: true }) : null) },
            params, progress, { signal, tool: 'run_test_script' });
        } else {
          result = once ? await sendDeclaredOnce(client, once, { owner, timeoutMs: timeout }) : await client.sendCommand(method, params, timeout);
        }
      }
      if (step.command === 'take_screenshot') result = await screenshotReply(command, result, client);
      if (settling && result?.success !== false) result = typeof result?.result === 'string' ? { success: false, error: result.result } : { success: true };
      outcome = { result };
    } catch (err) {
      outcome = { errorMessage: err.message, canceled: err.code === COMMAND_CANCELED || Boolean(signal?.aborted) };
    }
    record = buildStepResult(step, index, now() - attemptStarted, outcome);
    if (outcome.canceled) {
      record.success = false;
      record.canceled = true;
      record.error = `The run was canceled before the step's command answered (${outcome.errorMessage})`;
    }

    if (!poll || record.success || signal?.aborted) break;
    if (outcome.errorMessage && isGoneMessage(outcome.errorMessage)) break;
    if (await stuckReason() || signal?.aborted) break;
    const remaining = deadline === null ? Infinity : deadline - now();
    if (remaining <= 0) break;
    if (held) {
      const frames = Math.min(intervalFrames, untilFrames - advanced);
      if (frames <= 0) break;
      try {
        await advanceFrames(client, frames, advancePace(now));
      } catch (err) {
        const canceled = err.code === COMMAND_CANCELED || Boolean(signal?.aborted);
        outcome = { errorMessage: err.message, canceled };
        record.success = false;
        record.error = `The game was not advanced ${frames} frames to the next attempt: ${err.message}`;
        if (canceled) record.canceled = true;
        break;
      }
      advanced += frames;
    } else {
      await sleep(Math.min(intervalMs, remaining), signal);
    }
    if (signal?.aborted) break;
  }

  if (!outcome.errorMessage && !(isPlainObject(outcome.result) && outcome.result.success === false)) {
    try {
      const after = await afterStep(step, outcome.result, record, context);
      outcome.result = after.result;
      record = Object.assign(buildStepResult(step, index, record.duration, outcome), after.fields);
    } catch (err) {
      record.success = false;
      record.error = err.message;
    }
  }
  if (screenshots !== null && step.command === 'take_screenshot') {
    const { path: shot, image } = outcome.result ?? {};
    for (const [from, name] of [[shot, path.basename(String(shot))], [image?.path, `${step.image?.name ?? `shot${record.step}`}.png`]]) {
      if (typeof from !== 'string' || from === '') continue;
      const to = path.join(screenshots, name);
      // Every screenshot writer deletes all but the newest 50 files of the folder the shot is in
      try {
        await fs.mkdir(screenshots, { recursive: true });
        await fs.copyFile(from, `${to}.part`);
        await fs.rename(`${to}.part`, to);
      } catch (err) {
        console.error(`${from} was not copied to ${to}: ${err.message}`);
        await fs.rm(`${to}.part`, { force: true }).catch(() => {});
      }
    }
  }
  if (poll) {
    record.duration = now() - started;
    record.attempts = attempts;
    if (held) record.frames = advanced;
  }

  const report = step.report && record.success ? liftReport(record, outcome.result) : null;
  return { record, report, errorMessage: outcome.errorMessage ?? null, result: outcome.result };
}

function canceledLine(results, total) {
  const last = results[results.length - 1];
  if (last?.canceled) return `The run was canceled during step ${last.step} of ${total}, before its command answered`;
  return `The run was canceled after ${results.length} of ${total} steps`;
}

export function failureLine(record) {
  const unmet = record.expectations?.unmet?.[0];
  const own = [record.error, record.commandError, record.result?.success === false ? record.result.error : null]
    .filter(Boolean).map((text) => String(text).trim().split('\n')[0]).filter((text) => !text.startsWith('Unmet expectations: '));
  const error = unmet === undefined ? own[0] ?? 'failed' : own.length === 0 || own.some((text) => unmet.endsWith(`: ${text}`) && own[0].endsWith(text)) ? unmet : `${own[0]}; ${unmet}`;
  return { step: record.step, command: record.command, error };
}

async function gameGoneReason(errorMessage, isRunning) {
  if (!errorMessage) return null;
  let alive = null;
  try {
    alive = await isRunning();
  } catch {
    alive = null;
  }
  if (alive === true) return null;
  if (alive === false || isGoneMessage(errorMessage)) return errorMessage;
  return null;
}

async function logDeltaFor(baseline, started) {
  if (baseline.error) return { error: baseline.error };
  try {
    return await collectLogDelta(baseline.snapshot, { started });
  } catch (err) {
    return { error: `Log delta failed: ${err.message}` };
  }
}

async function optional(read) {
  try {
    return await read();
  } catch {
    return null;
  }
}

export const savedPending = (savers) => (value) => {
  const names = new Set();
  substitute(value, {}, names);
  return [...names].some((name) => savers.has(name));
};

export const SCREENSHOTS_META = 'unity-inspector/screenshots';

const HOLD_GONE = /^lockstep is not begun|^lockstep ended before the game was held again/;

const RUN_STOOD_DOWN = 'The MCP server shut down mid-run, and its own teardown takes the run out of the game.';

export async function runTestScript(scriptNameOrPath, gameClient, options = {}) {
  const causes = {};
  const reply = await runPrepared(scriptNameOrPath, gameClient, options, causes);
  return Object.assign(reply, causes);
}

async function runPrepared(scriptNameOrPath, gameClient, options, causes) {
  const {
    args: givenArgs = {},
    logPaths = null,
    gameStart = async () => null,
    crashLog = null,
    toolArguments = null,
    sleep = delay,
    now = Date.now,
    isRunning = () => isGameRunning(gameClient.gameConfig ?? undefined),
    refreshLogs = null,
    unfetchedLogs = "The remote game is gone, so its log was not fetched after the run: read it on the game's own machine",
    signal = null,
    clip = null,
    screenshots = null,
    running = null,
    direct = false,
  } = options;
  const standingDown = () => running?.stopping === true;
  const keep = (fields) => { if (running && !standingDown()) Object.assign(running, fields); };
  let place = 'before step 1';
  let stepsOver = false;
  let unanswered = null;
  let stuck = null;
  const stuckReason = async () => {
    const cancelable = !stepsOver && !signal?.aborted;
    while (unanswered !== null && stuck === null && !standingDown() && !(cancelable && signal?.aborted)) {
      const stall = unanswered;
      stall.since ??= now();
      const left = () => stall.since + NO_PROGRESS_MS - now();
      let answered = false;
      const pingedAt = now();
      try {
        answered = (await gameClient.sendCommand('ping', {}, null, { budgetMs: Math.max(DEFAULT_COMMAND_TIMEOUT_MS, left()) }))?.mainThreadAnswered !== false;
      } catch (err) {
        if (err.lostConnection) causes.connectionLost ??= err.message;
        answered = ![COMMAND_TIMEOUT, HANDSHAKE_TIMEOUT, COMMAND_CANCELED].includes(err.code);
      }
      if (answered) unanswered = null;
      // The mod holds an unanswered ping for a second
      else if (left() > 0) await sleep(Math.max(0, pingedAt + STALL_PING_MS - now()), cancelable ? signal : null);
      else {
        stuck = stall;
        causes.mainThreadAnswered = false;
        // Lockstep keeps holding a game that comes back until its owner's connection closes or sends nothing for 120 s
        gameClient.disconnect('The run ended on a game whose main thread stopped answering');
      }
    }
    return stuck?.why ?? null;
  };
  // Once the shutdown teardown starts it owns every removal, and any command of the run's would race it
  const sendCommand = (method, params, timeoutMs, options) => {
    if (standingDown()) return Promise.reject(new Error(RUN_STOOD_DOWN));
    if (stuck !== null) return Promise.reject(new Error(`the game's main thread stopped answering, so ${method} was not sent`));
    if (unanswered !== null && method !== 'ping') {
      const cancelable = !stepsOver && !signal?.aborted;
      return stuckReason().then(() => {
        if (cancelable && signal?.aborted) throw canceledError(method);
        return sendCommand(method, params, timeoutMs, options);
      });
    }
    if (running && method === 'execute_script' && typeof params?.name === 'string') keep({ scripts: new Set([...running.scripts ?? [], params.name]) });
    const sent = gameClient.sendCommand(method, params, timeoutMs, options);
    Promise.resolve(sent).then((reply) => {
      if (reply?.mainThreadAnswered === false) unanswered ??= { why: String(reply.error ?? `${method} got no answer from it`), place };
      if (method === 'lockstep' && params?.action !== 'begin' && reply?.success === false && HOLD_GONE.test(String(reply.error ?? ''))) causes.holdLost ??= String(reply.error);
    }, (err) => {
      if (err?.code === COMMAND_TIMEOUT) unanswered ??= { why: err.message, place };
      if (err?.lostConnection) causes.connectionLost ??= err.message;
    });
    if (running && method === 'unload_script' && typeof params?.name === 'string') {
      sent.then((reply) => {
        if (reply?.success !== false) keep({ scripts: new Set([...running.scripts ?? []].filter((name) => name !== params.name)) });
      }, () => {});
    }
    return sent;
  };
  const unityClient = new Proxy(gameClient, {
    get(target, key) {
      if (key === 'sendCommand') return sendCommand;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  let prepared;
  try {
    prepared = await prepareTestScript(scriptNameOrPath, givenArgs ?? {}, { toolArguments });
  } catch (err) {
    console.error(`Error running test script: ${err.message}`);
    return { error: err.message, scriptPath: scriptNameOrPath, passed: false, refused: true };
  }
  const { script, steps, cleanup, args, savers } = prepared;
  const saved = new Map();
  const filling = { saved, savers, toolArguments, script };
  const namesLevelSeed = stepsNameLevelSeed([...steps, ...cleanup]);
  const swapsBro = [...steps, ...cleanup].some((step) => step.command === 'swap_bro');

  const holdToEnd = holdsToEnd(script);
  const namedRate = Number.isInteger(script.frameRate) ? script.frameRate : null;

  const pending = savedPending(savers);
  let clipRun = null;
  if (clip !== null && clip !== undefined) {
    try {
      clipRun = await prepareClip({ clip, steps, cleanup, pending, rate: rateOf(script) });
    } catch (err) {
      return { error: err.message, scriptPath: scriptNameOrPath, passed: false, refused: true };
    }
  } else {
    const unrecorded = [
      ...steps.flatMap((step, index) => (isRecordedConditionedPlan(step) ? [`step ${index + 1}: a "simulate_input" plan with "cond" or "until" and a "record" runs only in the recorder, so it needs "clip"`] : [])),
      ...cleanup.flatMap((step, index) => (isRecordedConditionedPlan(step) ? [`cleanup step ${index + 1}: a "simulate_input" plan with "cond" or "until" and a "record" runs only in the recorder, which runs only on a main step of a run with "clip"`] : [])),
    ];
    if (unrecorded.length > 0) return { error: `Nothing was run: ${unrecorded.join('; ')}`, scriptPath: scriptNameOrPath, passed: false, refused: true };
  }

  const declaresType = (step, name) => {
    if (!isPlainObject(step) || !(step.command === 'execute_code' || (step.command === 'execute_script' && (step.sendParams ?? step.params)?.compileOnly !== true))) return false;
    const source = (step.sendParams ?? step.params)?.[INCLUDING_PARAMS[step.command]];
    if (typeof source !== 'string' || step[SAVED]?.has('params')) return true;
    return [...source.matchAll(DECLARED_TYPE)].some((match) => match[1] === name);
  };
  const groups = [
    { refusal: 'the clip cannot be recorded' },
    { refusal: 'a step\'s declared reads cannot resolve' },
    { refusal: 'the script cannot run' },
  ];
  const entries = { methods: [], roots: [], callers: [], issues: [] };
  const add = (wanted, group, turn) => {
    for (const list of Object.keys(entries)) {
      entries[list].push(...(wanted?.[list] ?? []).map((entry) => ({ ...entry, group, turn: turn ?? { label: 'step', index: entry.step } })));
    }
  };
  const refusalOf = (failing) => groups.map((group, at) => [group.refusal, failing.filter((entry) => entry.group === at)])
    .filter(([, some]) => some.length > 0)
    .map(([refusal, some]) => `${refusal}: ${some.map(({ where, problem }) => `${where}: ${problem}`).join('; ')}`)
    .join('; and ');
  const lateCallers = new Map();
  try {
    for (const [index, record] of clipRun?.sources ?? []) {
      if (!isPlainObject(record) || !(Object.hasOwn(record, 'columns') || Object.hasOwn(record, 'events'))) continue;
      const where = `step ${index + 1}`;
      const methods = [];
      const roots = Array.isArray(record.columns) ? typedRoots(record.columns, where, pending) : [];
      const issues = issuesRoots(record.columns, where, pending);
      for (const event of Array.isArray(record.events) ? record.events : []) {
        const entry = isPlainObject(event) ? event : { method: event };
        const values = Array.isArray(entry.values) ? entry.values : [];
        if (typeof entry.method === 'string' && !pending(entry.method)) {
          const methodArgs = values.filter((value) => isPlainObject(value) && typeof value.of === 'string' && ARG_ROOT.test(value.of) && !pending(value.name) && !pending(value.path))
            .map((value) => [value.name ?? '', value.of, value.path ?? '']);
          methods.push({ where, method: entry.method, ...(methodArgs.length > 0 ? { after: entry.when === 'after', args: methodArgs } : {}) });
        }
        roots.push(...typedRoots(values, where, pending));
        issues.push(...issuesRoots(entry.values, where, pending));
      }
      add({ methods, roots, issues }, 0, { label: 'step', index });
    }
    for (const [list, label] of [[steps, 'step'], [cleanup, 'cleanup step']]) {
      for (const [index, step] of list.entries()) {
        if (!isPlainObject(step)) continue;
        const where = `${label} ${index + 1}`;
        if (Object.hasOwn(step, 'read')) add({ roots: typedRoots(step.read, where, pending), issues: issuesRoots(step.read, where, pending) }, 1, { label, index });
        if (Object.hasOwn(step, 'waitFor') && isPlainObject(step.waitFor)) {
          const { roots, issues, events } = conditionResolves(step.waitFor.cond, where, pending);
          add({ roots, issues, methods: events }, 1, { label, index });
        }
      }
    }
    if (Array.isArray(script.steps) && script.steps.some(conditionedStep)) {
      const wanted = { roots: [], issues: [], methods: [] };
      steps.forEach((step, index) => {
        if (!conditionedStep(step)) return;
        for (const { cond, path: at } of planConditions(step.params)) {
          const { roots = [], issues = [], events = [] } = conditionResolves(cond, `step ${index + 1}, "params.${at}"`, pending);
          wanted.roots.push(...roots.map((entry) => ({ ...entry, step: index })));
          wanted.issues.push(...issues.map((entry) => ({ ...entry, step: index })));
          wanted.methods.push(...events.map((entry) => ({ ...entry, step: index })));
        }
      });
      add(wanted, 2);
    }
    if (Object.hasOwn(script, 'expectCallers')) {
      add({ callers: script.expectCallers.map(({ record, caller }) => ({ where: `the expected caller on record "${record}"`, caller, step: recordIndex(steps, record) })) }, 2);
    }
    const unresolved = await resolveInGame(unityClient, entries, { owner: gameClient });
    const refused = unresolved.filter((entry) => {
      const { method, root, caller, turn } = entry;
      let owner;
      if (root) owner = root[1].replace(/^(type|find):/, '');
      else {
        const named = (method ?? caller).replace(/\(.*$/, '');
        owner = named.slice(0, named.lastIndexOf('.'));
      }
      const name = owner.split(/[.+]/).pop();
      const cleaning = turn.label === 'cleanup step';
      return !((cleaning ? steps : steps.slice(0, turn.index)).some((step) => declaresType(step, name))
        || (cleaning && cleanup.slice(0, turn.index).some((step) => declaresType(step, name))));
    });
    if (refused.length > 0) return { error: `Nothing was run, since ${refusalOf(refused)}`, scriptPath: scriptNameOrPath, passed: false, refused: true };
    for (const entry of unresolved.filter((each) => each.caller !== undefined)) {
      const key = `${entry.turn.label} ${entry.turn.index}`;
      lateCallers.set(key, [...(lateCallers.get(key) ?? []), entry]);
    }
  } catch (err) {
    return { error: `Nothing was run, since ${err.message}`, scriptPath: scriptNameOrPath, passed: false };
  }
  const lateProblem = async (label, index) => {
    const late = lateCallers.get(`${label} ${index}`);
    if (!late) return null;
    try {
      const failing = await resolveInGame(unityClient, { callers: late }, { owner: gameClient });
      return failing.length > 0 ? capitalized(refusalOf(failing)) : null;
    } catch (err) {
      return capitalized(err.message);
    }
  };

  const endHold = async () => {
    try {
      const ended = await lockstep(unityClient, 'end');
      if (ended.ended === false) causes.holdLost ??= 'lockstep had already ended when the run ended it';
      return null;
    } catch (err) {
      return err.message;
    }
  };
  let hold = null;
  let startFrame = null;
  if (clipRun || holdToEnd) {
    try {
      const begun = await lockstep(unityClient, 'begin');
      if (Number.isInteger(begun?.frame)) startFrame = begun.frame;
    } catch (err) {
      const lacks = lacksLockstep(err);
      const error = !lacks ? `Nothing was run, since lockstep could not hold the game: ${err.message}`
        : `Nothing was run: the Unity Inspector Mod in this game lacks lockstep, which ${clipRun ? 'a clip run' : 'a held run'} needs so every take reaches each step in the same state. Update the mod.`;
      return { error, scriptPath: scriptNameOrPath, passed: false, ...(lacks ? { refused: true } : {}) };
    }
  }
  if (clipRun) {
    let refusal = null;
    let unchanging = false;
    try {
      const listed = await unityClient.sendCommand('list_active_scripts', {});
      const own = new Set([...steps, ...cleanup]
        .map((step) => (step.command === 'execute_script' ? step.sendParams ?? step.params : null))
        .filter((params) => params && !params.compileOnly)
        .map((params) => params.name));
      const foreign = (Array.isArray(listed?.scripts) ? listed.scripts : []).map((loaded) => loaded?.name)
        .filter((name) => typeof name === 'string' && !name.startsWith(RECORDER_SCRIPT_PREFIX) && !name.startsWith(STEP_SCRIPT_PREFIX) && !own.has(name));
      if (foreign.length > 0) {
        const named = foreign.map((name) => `"${name}"`).join(', ');
        refusal = `Nothing was run: ${foreign.length === 1 ? `the script ${named} is` : `the scripts ${named} are`} loaded and this run does not load `
          + `${foreign.length === 1 ? 'it' : 'them'}, and a loaded script's patches and objects can change what the clip records. `
          + `Unload ${foreign.length === 1 ? 'it' : 'each'} with unload_script, then run again.`;
      }
    } catch (err) {
      refusal = `Nothing was run, since the loaded scripts could not be listed: ${err.message}`;
    }
    if (!refusal) {
      try {
        const problems = await sizeScreens(clipRun, unityClient);
        if (problems.length > 0) {
          refusal = `Nothing was run, since the clip cannot be recorded: ${problems.join('; ')}`;
          unchanging = true;
        }
      } catch (err) {
        refusal = `Nothing was run, since ${err.message}`;
      }
    }
    if (refusal) {
      const refused = { error: refusal, scriptPath: scriptNameOrPath, passed: false, ...(unchanging ? { refused: true } : {}) };
      const left = await endHold();
      if (left !== null) refused.lockstep = `not ended: ${left}`;
      return refused;
    }
  }
  let rate = LOCKSTEP_FPS;
  if (namedRate !== null) {
    let refusal = null;
    try {
      const set = await unityClient.sendCommand('execute_code', { code: `UnityEngine.Time.captureFramerate = ${namedRate};\nreturn UnityEngine.Time.captureFramerate;` });
      if (set?.success === false) refusal = `Nothing was run, since the game's frame rate could not be set to ${namedRate}: ${set.error ?? 'execute_code failed'}`;
      else if (set?.result !== namedRate) refusal = `Nothing was run: the game's capture frame rate read ${JSON.stringify(set?.result ?? null)} once set to ${namedRate}`;
      else rate = set.result;
    } catch (err) {
      refusal = `Nothing was run, since the game's frame rate could not be set to ${namedRate}: ${err.message}`;
    }
    if (refusal) {
      const refused = { error: refusal, scriptPath: scriptNameOrPath, passed: false };
      const left = await endHold();
      if (left !== null) refused.lockstep = `not ended: ${left}`;
      return refused;
    }
  }
  let keepAlive = null;
  if (clipRun || holdToEnd) {
    hold = { held: true, release: holdToEnd ? null : clipRun.last, rate };
    // The mod drops a hold after 120 s with no command from its owner; a ping queues behind a command in flight
    keepAlive = setInterval(() => {
      if (hold.held) unityClient.sendCommand('ping', {}).catch(() => {});
    }, clipTiming.keepAliveMs);
  }
  let loadsFrom = null;
  if (hold && [...steps, ...cleanup].some(savesFrame)) {
    // A lambda compiled by execute_code outlives the call, so the hook is subscribed once per launch
    const code = `var d = System.AppDomain.CurrentDomain;
var loads = d.GetData("${SCENE_LOADS_SLOT}") as System.Collections.Generic.List<int>;
if (loads == null)
{
    var kept = new System.Collections.Generic.List<int>();
    UnityEngine.SceneManagement.SceneManager.sceneLoaded += (scene, mode) => { if (mode == UnityEngine.SceneManagement.LoadSceneMode.Single) kept.Add(UnityEngine.Time.frameCount); };
    d.SetData("${SCENE_LOADS_SLOT}", kept);
    loads = kept;
}
return loads.Count;`;
    try {
      const marked = await unityClient.sendCommand('execute_code', { code });
      if (Number.isInteger(marked?.result)) loadsFrom = marked.result;
    } catch {}
  }
  const clips = [];

  let baseline = null;
  let logRun = null;
  if (logPaths) {
    try {
      if (refreshLogs) await refreshLogs();
      baseline = { snapshot: await snapshotLogs(await logPaths(), await optional(gameStart)), since: Date.now() };
    } catch (err) {
      baseline = { error: `Log baseline failed: ${err.message}` };
    }
    logRun = { overlapped: activeLogRuns.size > 0 };
    for (const other of activeLogRuns) other.overlapped = true;
    activeLogRuns.add(logRun);
  }

  const context = { client: unityClient, owner: gameClient, sleep, now, signal, hold, stuckReason, screenshots };
  const startTime = now();
  const results = [];
  const reports = [];
  let lastError = null;
  let runError = null;
  let gone = null;
  let canceled = false;
  const lostReason = async (errorMessage) => {
    if (await stuckReason()) return `The game's main thread stopped answering (${stuck.why})`;
    gone ??= await gameGoneReason(errorMessage, isRunning);
    return gone === null ? null : `The game is gone (${gone})`;
  };

  console.error(`Executing script: ${script.name || scriptNameOrPath}`);
  console.error(`Steps: ${steps.length}`);

  let heldOrder = false;
  const captures = clipRun !== null || steps.some((step) => isPlainObject(step) && step.command === 'take_screenshot');
  try {
    if (hold && captures && !signal?.aborted) {
      heldOrder = true;
      keep({ heldOrder: true });
      try {
        const ranked = await sendDeclaredOnce(unityClient, opaqueOrderHold(), { owner: gameClient });
        if (ranked?.success === false) throw new Error(String(ranked.error ?? 'the gate did not open'));
      } catch (err) {
        throw new Error(`No step was run, since the held frames could not be given one draw order: ${err.message}`);
      }
    }
    if ((namesLevelSeed || swapsBro) && !signal?.aborted) {
      keep({ broSelection: swapsBro });
      try {
        const code = [LEVEL_SEED_UNHOOK_CODE, `try { ${BRO_SELECTION_RESTORE_CODE} } catch (System.Exception) { }`, ...(swapsBro ? [BRO_SELECTION_RECORD_CODE] : [])].join('\n');
        const begun = await unityClient.sendCommand('execute_code', { code });
        if (begun?.success === false) throw new Error(String(begun.error ?? 'execute_code failed'));
      } catch (err) {
        throw new Error(`No step was run, since an earlier run's leftovers could not be undone or the bro selection recorded: ${err.message}`);
      }
    }
    if (namesLevelSeed && !signal?.aborted) {
      keep({ levelSeed: true });
      try {
        const held = await sendDeclaredOnce(unityClient, declareOnce(['LevelSeed'], '\nLevelSeed.Hold();'), { owner: gameClient });
        if (held?.success === false) throw new Error(String(held.error ?? 'the hold failed'));
      } catch (err) {
        throw new Error(`No step was run, since the level seed could not hold the game's state at the run's start: ${err.message}`);
      }
      try {
        await installLevelSeed(unityClient, { signal });
      } catch (err) {
        throw new Error(`No step was run, since the level seed could not install: ${err.message}`);
      }
    }
    if (hold && !direct && !signal?.aborted) {
      hold.runClock = true;
      keep({ runClock: true });
      try {
        await installLevelSeed(unityClient, { signal, slice: () => sendDeclaredOnce(unityClient, declareOnce(['LevelSeed'], `\nreturn LevelSeed.HoldRunClock(${rate}, ${LEVEL_SEED_SLICE_MS});`), { owner: gameClient }) });
      } catch (err) {
        throw new Error(`No step was run, since the run's real clock could not be held: ${err.message}`);
      }
    }
    for (let i = 0; i < steps.length; i++) {
      if (standingDown()) break;
      if (signal?.aborted) {
        canceled = true;
        break;
      }
      const filled = fillSaved(steps[i], i, 'step', filling);
      const { step } = filled;
      place = `at step ${i + 1} ${stepName(step)}`;
      let { problem } = filled;
      if (!problem && clipRun?.deferred.has(i)) {
        const problems = await settleRecord(clipRun, i, step.record, { client: unityClient });
        if (problems.length > 0) problem = problems.join('; ');
      }
      if (!problem) problem = await lateProblem('step', i);
      console.error(`Step ${i + 1}/${steps.length}: ${stepName(step)}`);

      let outcome;
      if (problem) {
        outcome = { record: unfilledRecord(step, i, problem), report: null, errorMessage: null };
        if (hold?.held && hold.release === i) {
          hold.held = false;
          await letRunClockGo(unityClient, hold);
          await lockstep(unityClient, 'run').catch(() => {});
        }
      } else if (clipRun?.records.has(i)) {
        const stepStarted = now();
        const claims = running && {
          add: (token) => keep({ claims: new Set([...running.claims ?? [], token]) }),
          delete: (token) => keep({ claims: new Set([...running.claims ?? []].filter((held) => held !== token)) }),
        };
        const recording = await recordClip(clipRun, { client: unityClient, step, index: i, signal, isRunning, hold, claims, now });
        if (recording.failure) {
          const record = buildStepResult(step, i, now() - stepStarted, { errorMessage: recording.failure });
          if (recording.canceled) Object.assign(record, { success: false, canceled: true });
          if (!record.success) record.error = `The clip was not recorded: ${recording.failure}`;
          outcome = { record, report: null, errorMessage: recording.failure };
        } else {
          let result = recording.plan;
          let fields = {};
          let failed = null;
          try {
            if (!(isPlainObject(result) && result.success === false)) {
              ({ result, fields } = await afterStep(step, result, buildStepResult(step, i, now() - stepStarted, { result }), stepContext(context)));
            }
          } catch (err) {
            failed = err.message;
          }
          const record = Object.assign(buildStepResult(step, i, now() - stepStarted, { result }), fields);
          if (failed !== null) {
            record.success = false;
            record.error = failed;
          }
          const findings = [
            recording.stillsMissed && `a still missed its frames: ${recording.stillsMissed}`,
            recording.findings && `the record's checks failed: ${recording.findings}`,
          ].filter(Boolean).join('; ');
          if (findings) {
            record.error = record.success ? capitalized(findings) : `${record.error}; ${findings}`;
            record.success = false;
          }
          outcome = { record, report: step.report && record.success ? liftReport(record, result) : null, errorMessage: null, result };
          clips.push(recording.clip);
        }
      } else {
        outcome = await runStep(step, i, context);
      }
      const { record, report, errorMessage } = outcome;
      saveValue(saved, step, record, outcome.result);
      results.push(record);
      lastError = errorMessage;
      // Scripts stall the game on purpose, and the steps they expect to go unanswered pass
      if (record.success) unanswered = null;
      if (report) reports.push(report);
      if (signal?.aborted) {
        canceled = true;
        break;
      }

      if (!record.success) {
        console.error(`Step ${i + 1} failed: ${record.error}`);
        if (!script.continueOnFailure || await lostReason(errorMessage) || signal?.aborted) break;
      }

      if (step.wait) place = `in step ${i + 1}'s wait`;
      if (step.wait && hold?.held) {
        const frames = framesOf(step.wait, hold.rate);
        console.error(`Advancing ${frames} frames...`);
        try {
          await advanceFrames(unityClient, frames, advancePace(now));
        } catch (err) {
          if (signal?.aborted) {
            canceled = true;
            break;
          }
          throw new Error(`step ${i + 1}'s wait of ${frames} frames did not run: ${err.message}`);
        }
      } else if (step.wait) {
        console.error(`Waiting ${step.wait}ms...`);
        await sleep(step.wait, signal);
      }
    }
    if (signal?.aborted) canceled = true;
  } catch (err) {
    runError = capitalized(err.message);
    lastError ??= err.message;
  }

  stepsOver = true;
  if (await stuckReason()) runError = `The game's main thread stopped answering, so the run ended ${stuck.place}: ${stuck.why}`;
  const lostAfterSteps = cleanup.length > 0 || hold ? await lostReason(lastError) : null;
  let lockstepLeft = null;
  let heldOrderLeft = null;
  let loadFrames = null;
  if (hold) {
    clearInterval(keepAlive);
    hold.held = false;
    if (!lostAfterSteps && loadsFrom !== null) {
      const code = `var loads = System.AppDomain.CurrentDomain.GetData("${SCENE_LOADS_SLOT}") as System.Collections.Generic.List<int>;
if (loads == null || loads.Count < ${loadsFrom}) return null;
var text = new System.Text.StringBuilder();
for (int i = ${loadsFrom}; i < loads.Count; i++) text.Append(i > ${loadsFrom} ? "," : "").Append(loads[i]);
return text.ToString();`;
      try {
        const read = await unityClient.sendCommand('execute_code', { code });
        if (typeof read?.result === 'string' && /^(?:-?[0-9]+(?:,-?[0-9]+)*)?$/.test(read.result)) loadFrames = read.result === '' ? [] : read.result.split(',').map(Number);
      } catch {}
    }
    if (!lostAfterSteps) await letRunClockGo(unityClient, hold);
    keep({ runClock: false });
    if (!lostAfterSteps && heldOrder) {
      try {
        const closed = await unityClient.sendCommand('execute_code', { code: OPAQUE_ORDER_LET_CODE });
        if (closed?.success === false) heldOrderLeft = String(closed.error ?? 'the gate did not close');
      } catch (err) {
        heldOrderLeft = err.message;
      }
    }
    keep({ heldOrder: false });
    if (!lostAfterSteps) {
      lockstepLeft = await endHold();
    }
    const lost = causes.holdLost === undefined ? null : `The run lost its hold on the game: ${causes.holdLost}`;
    const after = [!lostAfterSteps ? hold.clockProblem : null, lost].filter(Boolean);
    const failed = results.find((record) => !record.success);
    if (after.length > 0) {
      const first = runError ?? (failed ? `Step ${failed.step} ${failed.command} failed: ${failureLine(failed).error}` : null);
      runError = [first, ...after].filter(Boolean).join('; ');
    }
  }

  const cleanupResults = [];
  let cleanupSkipped = null;
  if (cleanup.length > 0) {
    const lost = lostAfterSteps ?? await lostReason(null);
    if (lost) {
      cleanupSkipped = `${lost}, so no cleanup step ran`;
    } else {
      for (let i = 0; i < cleanup.length; i++) {
        if (standingDown()) break;
        const filled = fillSaved(cleanup[i], i, 'cleanup step', filling);
        const { step } = filled;
        const problem = filled.problem ?? await lateProblem('cleanup step', i);
        console.error(`Cleanup step ${i + 1}/${cleanup.length}: ${stepName(step)}`);

        let outcome;
        try {
          outcome = problem
            ? { record: unfilledRecord(step, i, problem), report: null, errorMessage: null }
            : await runStep(step, i, { ...context, signal: null });
        } catch (err) {
          outcome = {
            record: { step: i + 1, command: stepName(step), params: step.params, success: false, error: err.message },
            report: null,
            errorMessage: err.message,
          };
        }
        saveValue(saved, step, outcome.record, outcome.result);
        cleanupResults.push(outcome.record);
        if (outcome.report) reports.push(outcome.report);
        if (outcome.errorMessage) lastError = outcome.errorMessage;
        if (outcome.record.success) unanswered = null;

        const lost = await lostReason(outcome.errorMessage);
        if (lost) {
          const left = cleanup.length - i - 1;
          if (left > 0) cleanupSkipped = `${lost}; ${left} cleanup step(s) did not run`;
          break;
        }

        if (step.wait) {
          try {
            await sleep(step.wait);
          } catch {}
        }
      }
    }
  }

  if (standingDown()) {
    clearInterval(keepAlive);
    if (logRun) activeLogRuns.delete(logRun);
    return { scriptName: script.name || scriptNameOrPath, passed: false, error: RUN_STOOD_DOWN, totalSteps: steps.length, completedSteps: results.length, results };
  }

  const undo = async (code) => {
    if (await lostReason(lastError)) return null;
    try {
      const result = await unityClient.sendCommand('execute_code', { code });
      return result?.success === false ? String(result.error ?? 'the removal failed') : null;
    } catch (err) {
      return err.message;
    }
  };
  const levelSeedHookLeft = namesLevelSeed ? await undo(LEVEL_SEED_UNHOOK_CODE) : null;
  const broSelectionLeft = swapsBro ? await undo(BRO_SELECTION_RESTORE_CODE) : null;
  keep({ levelSeed: false, broSelection: false });

  const successCount = results.filter((r) => r.success).length;
  const stepsPassed = !canceled && runError === null && results.length === steps.length
    && successCount === steps.length;
  const cleanupPassed = cleanupSkipped === null
    && cleanupResults.length === cleanup.length
    && cleanupResults.every((r) => r.success);
  const reportsPassed = reports.every((report) => report.passed !== false);

  const reply = {
    scriptName: script.name || scriptNameOrPath,
    description: script.description,
    passed: stepsPassed && cleanupPassed && reportsPassed,
    ...(Object.keys(args).length > 0 ? { args } : {}),
    totalSteps: steps.length,
    completedSteps: results.length,
    successfulSteps: successCount,
    failedSteps: results.length - successCount,
    totalDuration: now() - startTime,
    ...(startFrame !== null ? { startFrame } : {}),
    ...(hold ? { frameRate: causes.holdLost !== undefined || hold.clockProblem ? null : { fps: rate, held: true } } : {}),
    ...(loadFrames !== null ? { loadFrames } : {}),
    ...(runError !== null ? { error: runError } : {}),
    ...(canceled ? { canceled: canceledLine(results, steps.length) } : {}),
    results,
  };
  if (script.continueOnFailure) {
    reply.failures = [
      ...results.filter((r) => !r.success).map((r) => failureLine(r)),
      ...cleanupResults.filter((r) => !r.success).map((r) => ({ ...failureLine(r), cleanup: true })),
    ];
  }
  if (cleanup.length > 0) {
    reply.cleanup = cleanupResults;
    if (cleanupSkipped) reply.cleanupSkipped = cleanupSkipped;
  }
  if (clipRun) reply.clips = clips;
  if (levelSeedHookLeft) reply.levelSeedHook = `not removed: ${levelSeedHookLeft}`;
  if (broSelectionLeft) reply.broSelection = `not restored: ${broSelectionLeft}`;
  if (lockstepLeft) reply.lockstep = `not ended: ${lockstepLeft}`;
  if (heldOrderLeft) reply.heldOrder = `not let go: ${heldOrderLeft}`;
  if (reports.length === 1) reply.report = reports[0];
  else if (reports.length > 1) reply.report = reports;
  if (baseline) {
    const alive = await optional(isRunning);
    const lost = await lostReason(lastError);
    const ended = alive === false || gone !== null;
    const answers = !ended && lost === null;
    let refreshError = answers || !refreshLogs || !baseline.snapshot ? null
      : ended ? unfetchedLogs : "The game's main thread stopped answering, so its log was not fetched after the run";
    const refresh = async () => {
      if (!answers || !refreshLogs || !baseline.snapshot) return;
      try {
        await refreshLogs();
        refreshError = null;
      } catch (err) {
        refreshError = `Log refresh failed: ${err.message}`;
      }
    };
    await refresh();
    if (answers && baseline.snapshot && (await readsUmmLog(baseline.snapshot))) {
      await sleep(UMM_FLUSH_WAIT_MS);
      await refresh();
    }
    reply.logs = refreshError ? { error: refreshError } : await logDeltaFor(baseline, ended ? null : await optional(gameStart));
    activeLogRuns.delete(logRun);
    if (logRun.overlapped && !reply.logs.error) reply.logs.overlappingRun = true;
    if (ended && crashLog && baseline.since) {
      const tail = await optional(() => crashLog(baseline.since));
      if (tail) reply.logs.crashLog = tail;
    }
  }

  return reply;
}

export const STEP_PREVIEW_MAX_CHARS = 300;
export const REPORT_FIELD_MAX_CHARS = 2000;
const BULKY_REPORT_FIELDS = new Set(['events', 'stuck', 'survey']);

const REPLY_LEVELS = [
  { previews: true },
  { previews: false },
  { previews: false, logs: false },
  { previews: false, logs: false, report: 'trimmed' },
  { previews: false, logs: false, report: false },
  { previews: false, logs: false, report: false, steps: false },
];

const DROPPED_RUN_FIELDS = new Set(['description', 'failures']);

function stepPreview(record) {
  const text = String(record.error ?? 'failed');
  if (text.length <= STEP_PREVIEW_MAX_CHARS) return { preview: text };
  return { preview: text.slice(0, STEP_PREVIEW_MAX_CHARS), truncated: true };
}

function compactStep(record, previews) {
  const step = { step: record.step, command: record.command, passed: false };
  if (previews) Object.assign(step, stepPreview(record));
  return step;
}

function trimReport(report, dropped) {
  if (!isPlainObject(report)) return report;
  const kept = {};
  for (const [key, value] of Object.entries(report)) {
    const bulky = key !== 'checks'
      && (BULKY_REPORT_FIELDS.has(key) || (JSON.stringify(value)?.length ?? 0) > REPORT_FIELD_MAX_CHARS);
    if (bulky) dropped.add(`report.${key}`);
    else kept[key] = value;
  }
  return kept;
}

function shapeReply(full, level, file, maxChars) {
  const reply = {};
  const shed = { logs: [], reportFields: [], report: [], steps: [] };
  for (const [key, value] of Object.entries(full)) {
    if (DROPPED_RUN_FIELDS.has(key)) continue;
    if (key === 'results' || key === 'cleanup') {
      if (level.steps === false) shed.steps.push(key === 'results' ? 'the failed steps' : 'the failed cleanup steps');
      else reply[key] = value.filter((record) => !record.success).map((record) => compactStep(record, level.previews));
    } else if (key === 'logs' && level.logs === false) {
      shed.logs.push('logs');
    } else if (key === 'report' && level.report === false) {
      shed.report.push('report');
    } else if (key === 'report' && level.report === 'trimmed') {
      const dropped = new Set();
      reply.report = Array.isArray(value) ? value.map((one) => trimReport(one, dropped)) : trimReport(value, dropped);
      shed.reportFields.push(...dropped);
    } else {
      reply[key] = value;
    }
    if (key === 'passed') Object.assign(reply, file);
  }
  const omitted = [...shed.logs, ...shed.reportFields, ...shed.report, ...shed.steps];
  if (level.steps !== false && !level.previews) omitted.unshift('the failed steps\' previews');
  if (omitted.length > 0) {
    reply.omitted = `Left out to fit ${maxChars} characters: ${omitted.join(', ')}`
      + (file.resultsFile ? '; resultsFile has them' : '');
  }
  return reply;
}

export async function compactTestScriptReply(full, { script, maxChars = REPLY_MAX_CHARS, ...files } = {}) {
  if (!Array.isArray(full?.results)) return full;

  let file;
  try {
    file = { resultsFile: await writeReplyFile(path.basename(String(script ?? 'script')).replace(/\.json$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-') || 'script', full, files) };
  } catch (err) {
    file = { resultsFileError: `the full results could not be written: ${err.message}` };
  }

  let reply = null;
  for (const level of REPLY_LEVELS) {
    reply = shapeReply(full, level, file, maxChars);
    if (JSON.stringify(reply).length <= maxChars) return reply;
  }
  return reply;
}
