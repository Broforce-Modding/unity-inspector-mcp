import { createHash } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

export const INCLUDE_SOURCES = {
  PlainBackdrop: path.join(LIB_DIR, 'backdrop.cs'),
  SceneCrop: path.join(LIB_DIR, 'scene-crop.cs'),
  LiveClaim: path.join(LIB_DIR, 'live-claim.cs'),
  LevelSeed: path.join(LIB_DIR, 'level-seed.cs'),
  FreshPool: path.join(LIB_DIR, 'fresh-pool.cs'),
  PhaseClock: path.join(LIB_DIR, 'phase-clock.cs'),
  TieBreak: path.join(LIB_DIR, 'tie-break.cs'),
  ...Object.fromEntries(readdirSync(path.join(LIB_DIR, 'includes')).map((file) => /^([A-Za-z_][A-Za-z0-9_]*)\.cs$/.exec(file)).filter(Boolean)
    .sort((a, b) => a[1].localeCompare(b[1])).map(([file, name]) => [name, path.join(LIB_DIR, 'includes', file)])),
};

export const LEVEL_SEED_RESTORE_SLOT = 'unity-inspector-mcp.level-seed.restore';
export const LEVEL_SEED_RESIDENT_SLOT = 'UnityInspector.LevelSeed.Resident';
export const LEVEL_SEED_UNHOOK_CODE = `try { var restore = System.AppDomain.CurrentDomain.GetData("${LEVEL_SEED_RESTORE_SLOT}") as System.Action; `
  + `if (restore != null) restore(); System.AppDomain.CurrentDomain.SetData("${LEVEL_SEED_RESTORE_SLOT}", null); } `
  + `finally { var resident = System.AppDomain.CurrentDomain.GetData("${LEVEL_SEED_RESIDENT_SLOT}") as object[]; `
  + `if (resident != null) ((System.Type)resident[1]).GetMethod("Deactivate").Invoke(null, null); }`;
export const LEVEL_SEED_RUN_CLOCK_END = `var resident = System.AppDomain.CurrentDomain.GetData("${LEVEL_SEED_RESIDENT_SLOT}") as object[]; `
  + `if (resident != null) ((System.Type)resident[1]).GetMethod("EndRunClock").Invoke(null, null);`;
export const LEVEL_SEED_RUN_CLOCK_END_CODE = `var resident = System.AppDomain.CurrentDomain.GetData("${LEVEL_SEED_RESIDENT_SLOT}") as object[]; `
  + `return resident == null ? UnityEngine.Time.captureFramerate : (int)((System.Type)resident[1]).GetMethod("EndRunClock").Invoke(null, null);`;
const BRO_SELECTION_SLOT = 'unity-inspector-mcp.bro-selection.restore';
export const BRO_SELECTION_RECORD_CODE = `var swapMain = System.AppDomain.CurrentDomain.GetAssemblies().Where(a => !Unity_Inspector_Mod.ScriptCompiler.IsGenerated(a))
    .Select(a => a.GetType("Swap_Bros_Mod.Main", false)).FirstOrDefault(t => t != null);
if (swapMain != null && System.AppDomain.CurrentDomain.GetData("${BRO_SELECTION_SLOT}") == null)
{
    var swap = HarmonyLib.Traverse.Create(swapMain);
    var settings = swap.Field("settings");
    var chosen = settings.Field("alwaysChosen").GetValue<bool>();
    var ignored = settings.Field("ignoreCurrentUnlocked").GetValue<bool>();
    var held = (int[])settings.Field("selGridInt").GetValue<int[]>().Clone();
    var listed = swap.Field("currentBroList").GetValue<System.Collections.Generic.List<string>>();
    var names = held.Select(at => at >= 0 && at < listed.Count ? listed[at] : null).ToArray();
    System.AppDomain.CurrentDomain.SetData("${BRO_SELECTION_SLOT}", (System.Action)(() =>
    {
        settings.Field("alwaysChosen").SetValue(chosen);
        settings.Field("ignoreCurrentUnlocked").SetValue(ignored);
        if (settings.Field("enableBromaker").GetValue<bool>()) swap.Method("LoadCustomBros").GetValue();
        settings.Field("selGridInt").SetValue(held.Clone());
        swap.Method("CreateBroList").GetValue();
        var list = swap.Field("currentBroList").GetValue<System.Collections.Generic.List<string>>();
        var selection = settings.Field("selGridInt").GetValue<int[]>();
        var missing = new System.Collections.Generic.List<string>();
        for (int i = 0; i < held.Length; i++)
        {
            int at = names[i] == null ? held[i] : list.IndexOf(names[i]);
            if (names[i] != null && at < 0) missing.Add(names[i]);
            else selection[i] = at;
        }
        if (missing.Count > 0) throw new System.Exception("Swap Bros Mod's bro list no longer holds " + string.Join(", ", missing.ToArray()));
        System.AppDomain.CurrentDomain.SetData("${BRO_SELECTION_SLOT}", null);
    }));
}`;
export const BRO_SELECTION_RESTORE_CODE = `var putBack = System.AppDomain.CurrentDomain.GetData("${BRO_SELECTION_SLOT}") as System.Action; if (putBack != null) putBack();`;
export const OPAQUE_ORDER_RESIDENT_SLOT = 'UnityInspector.OpaqueOrder.Resident';
export const OPAQUE_ORDER_LET_CODE = `var resident = System.AppDomain.CurrentDomain.GetData("${OPAQUE_ORDER_RESIDENT_SLOT}") as object[]; `
  + `if (resident != null) ((System.Type)resident[1]).GetMethod("Hold").Invoke(null, new object[] { false });`;
const SOURCE_HASH_TOKEN = '@source-hash@';
export const LEVEL_SEED_SLICE_MS = 3000;
export const opaqueOrderHold = () => declareOnce(['OpaqueOrder'], '\nOpaqueOrder.Hold(true);');
export const LEVEL_SEED_SLICE_CODE = `return LevelSeed.InstallStep(${LEVEL_SEED_SLICE_MS});`;
// At least 2: one stall can be one-time costs (JIT, a library's first use) that the next slice no longer pays
const LEVEL_SEED_STALLS = 2;

export async function installLevelSeed(client, { signal = null, afterSlice = null, slice = () => client.sendCommand('execute_code', { code: LEVEL_SEED_SLICE_CODE }) } = {}) {
  let progress = null;
  let stage = null;
  let last = null;
  let stalls = 0;
  while (!signal?.aborted) {
    const reply = await slice();
    if (afterSlice) await afterSlice();
    let moved = false;
    if (reply?.success === false) {
      if (reply.stopped !== true && reply.mainThreadAnswered !== false) throw new Error(String(reply.error ?? 'the install failed'));
      last = String(reply.error ?? JSON.stringify(reply));
    } else {
      const step = JSON.parse(reply?.result);
      if (step.done) return;
      moved = progress === null || step.progress > progress;
      ({ progress, stage } = step);
      last = reply.result;
    }
    stalls = moved ? 0 : stalls + 1;
    if (stalls >= LEVEL_SEED_STALLS) {
      throw new Error(`the install moved no further in ${LEVEL_SEED_STALLS} slices in a row, ${stage ? `at its ${stage} stage` : 'with no slice answering'}; the last slice answered: ${last}`);
    }
  }
}

export const INCLUDE_LINE = /^[ \t]*\/\/ #include (\S+)[ \t]*\r?$/;
const TAIL_LINE = /^[ \t]*\}?[ \t]*\r?$/;

function stamped(name) {
  const source = readFileSync(INCLUDE_SOURCES[name], 'utf-8');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const body = source.includes(SOURCE_HASH_TOKEN) ? source.replaceAll(SOURCE_HASH_TOKEN, hash) : `    public const string SourceHash = "${hash}";\n${source}`;
  return { hash, declared: `public class ${name}\n{\n${body}}\n` };
}

export function classSource(name) {
  return stamped(name).declared;
}

export const STALE_INCLUDE_MARK = 'unity-inspector-mcp: an include this code names is not declared in the game at its source hash';
const declaredIncludes = new WeakMap();

export function declareOnce(names, statements) {
  const stamps = names.map((name) => ({ name, ...stamped(name) }));
  const keys = stamps.map(({ name, hash }) => `${name}@${hash}`);
  const code = (declaring) => {
    const classes = stamps.filter((_, i) => declaring.has(keys[i])).map(({ declared }) => declared).join('\n');
    const checked = stamps.filter((_, i) => !declaring.has(keys[i]));
    if (checked.length === 0) return `${classes}${statements}`;
    return `${classes}${classes ? '\n' : ''}if (${checked.map(({ name, hash }) => `${name}.SourceHash != "${hash}"`).join(' || ')}) return "${STALE_INCLUDE_MARK}";\n${statements.replace(/^\n/, '')}`;
  };
  return { keys, code, full: code(new Set(keys)) };
}

// A token names one run of the mod's server, so a new game starts with no record; a dropped connection may come back to another game
function declaredIn(owner) {
  if (owner.isConnected?.() === false) {
    declaredIncludes.delete(owner);
    return null;
  }
  const game = owner.tokenDigest ?? null;
  let known = declaredIncludes.get(owner);
  if (known?.game !== game) declaredIncludes.set(owner, known = { game, keys: new Set() });
  return known.keys;
}

export async function sendDeclaredOnce(client, { keys, code, full }, { owner = client, timeoutMs = null } = {}) {
  const known = declaredIn(owner);
  const missing = new Set(keys.filter((key) => !known?.has(key)));
  if (missing.size < keys.length) {
    const reply = await client.sendCommand('execute_code', { code: code(missing) }, timeoutMs);
    const missed = reply?.result === STALE_INCLUDE_MARK
      || (reply?.success === false && reply.stopped !== true && reply.stackTrace == null && /\berror CS\d{4}\b/.test(String(reply.error ?? '')));
    if (!missed) {
      for (const key of keys) declaredIn(owner)?.add(key);
      return reply;
    }
  }
  const reply = await client.sendCommand('execute_code', { code: full }, timeoutMs);
  for (const key of keys) {
    if (reply?.success === false) declaredIn(owner)?.delete(key);
    else declaredIn(owner)?.add(key);
  }
  return reply;
}

const LEVEL_SEED_NOTE = 'If this code set the level seed, level loads and spawns stay seeded, campaign progress is not saved and '
  + `Swap Bros Mod's selection stays put until execute_code runs: ${LEVEL_SEED_UNHOOK_CODE}`;
const LEVEL_SEED_SET = /\bLevelSeed\s*\.\s*Set\s*\(/;

export async function sendGameCode(client, { method, params }) {
  if (method === 'compile_script' || !LEVEL_SEED_SET.test(params.code ?? params.source)) return client.sendCommand(method, params);
  try {
    await installLevelSeed(client, { slice: () => sendDeclaredOnce(client, declareOnce(['LevelSeed'], `\n${LEVEL_SEED_SLICE_CODE}`)) });
  } catch (err) {
    throw new Error(`Nothing was run, since the level seed could not install: ${err.message}`);
  }
  try {
    return { ...await client.sendCommand(method, params), levelSeed: LEVEL_SEED_NOTE };
  } catch (err) {
    throw Object.assign(new Error(`${err.message}\n${LEVEL_SEED_NOTE}`), err);
  }
}

export function includeLines(source, names = Object.keys(INCLUDE_SOURCES)) {
  const at = new Map();
  source.split('\n').forEach((line, index) => {
    const match = INCLUDE_LINE.exec(line);
    if (!match) return;
    const name = match[1];
    if (!names.includes(name)) throw new Error(`The script includes "${name}", which is not one of ${names.join(', ')}`);
    if (at.has(name)) throw new Error(`The script has more than one "// #include ${name}" line`);
    at.set(name, index);
  });
  return at;
}

export function includeClasses(scriptSource, names, required = names) {
  const lines = scriptSource.split('\n');
  const at = includeLines(scriptSource, names);
  for (const name of required) {
    if (!at.has(name)) throw new Error(`The script has no "// #include ${name}" line to take the ${name} class`);
  }

  const first = Math.min(...at.values());
  const included = new Map([...at].map(([name, index]) => [index, name]));
  for (let index = first; index < lines.length; index++) {
    if (!included.has(index) && !TAIL_LINE.test(lines[index])) {
      throw new Error(`The script has code after its "// #include ${included.get(first)}" line: the include lines must close its class`);
    }
  }
  return lines.map((line, index) => (included.has(index) ? `${classSource(included.get(index))}${line.endsWith('\r') ? '\r' : ''}` : line)).join('\n');
}
