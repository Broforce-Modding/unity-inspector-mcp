import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { expectProblems, judgeExpect } = await import('../lib/compare/expect.js');

const scriptWith = (column) => ({
  steps: [{ command: 'simulate_input', params: {}, record: { name: 'run', seconds: 1, columns: [{ name: 'c', of: 'bro', path: 'x' }, column] } }],
});
const problemsFor = (item, scripts) => expectProblems([item], { at: 'play p expect', plays: [{ id: 'p' }], sides: ['head'], playId: 'p', scripts });
const emptyCellProblems = (item, scripts) => problemsFor(item, scripts).filter((problem) => /an empty rows cell reads null, never ""/.test(problem));

test('an expect item comparing "" to a rows cell is refused in value, in a value list, in a where and in a from anchor', () => {
  const scripts = { head: scriptWith({ name: 'd', of: 'bro', path: 'y' }) };
  const read = { on: '*', path: 'rows.run.c', agg: 'last', op: 'equals' };

  assert.equal(emptyCellProblems({ ...read, value: '' }, scripts).length, 1);
  assert.equal(emptyCellProblems({ ...read, op: 'notEquals', value: ['', 'x'] }, scripts).length, 1);
  assert.equal(emptyCellProblems({ on: '*', path: 'rows.run.c', agg: 'count', where: { cell: 'c', op: 'equals', value: '' }, op: '>', value: 0 }, scripts).length, 1);
  assert.equal(emptyCellProblems({ on: '*', path: 'rows.run.c', agg: 'count', where: [{ op: 'equals', value: 'x' }, { op: 'equals', value: '' }], op: '>', value: 0 }, scripts).length, 1);
  assert.equal(emptyCellProblems({ ...read, value: 1, from: { path: 'rows.run.c', op: 'equals', value: '' } }, scripts).length, 1);
  assert.deepEqual(emptyCellProblems({ ...read, value: 'x' }, scripts), [], 'a non-empty value is not refused');
  assert.deepEqual(emptyCellProblems({ on: '*', path: 'report.name', op: 'equals', value: '' }, scripts), [], 'a report value may be an empty string');
});

test('an expect item comparing "" to a pick: "all" column is allowed, in value, in a where and in a from anchor', () => {
  const scripts = { head: scriptWith({ name: 'all', of: 'find:Thing', path: 'name', pick: 'all' }) };
  const read = { on: '*', path: 'rows.run.all', agg: 'last', op: 'equals' };

  assert.deepEqual(problemsFor({ ...read, value: '' }, scripts), []);
  assert.deepEqual(problemsFor({ on: '*', path: 'rows.run.all', agg: 'count', where: { op: 'equals', value: '' }, op: '>', value: 0 }, scripts), []);
  assert.deepEqual(problemsFor({ on: '*', path: 'rows.run.c', agg: 'count', where: { cell: 'all', op: 'equals', value: '' }, op: '>', value: 0 }, scripts), [], 'a where reads the column its cell names');
  assert.deepEqual(problemsFor({ ...read, value: 1, from: { path: 'rows.run.all', op: 'equals', value: '' } }, scripts), []);
});

const savedTake = (value) => ({ script: { steps: [{ command: 'ping', save: 'x' }] }, results: { results: [{ success: true, result: value }] } });
const against = (play) => ({ on: 'head', path: 'saved.x', op: 'equals', to: { play, path: 'saved.x' } });

test('judgeExpect leaves an item reading a play the run left out unjudged, and judges one reading only kept plays', async () => {
  const leftOut = (play) => play === 'dropped';
  const items = [
    against('dropped'),
    { ...against('dropped'), text: 'named' },
    against('kept'),
    { on: 'head', path: 'saved.x', op: 'equals', value: 5 },
    { on: 'base', path: 'saved.x', op: 'equals', to: { play: 'dropped', path: 'saved.x' } },
  ];
  const judged = await judgeExpect(items, 'head', savedTake(5), () => savedTake(5), leftOut);

  assert.deepEqual(judged.map(({ holds }) => holds), [null, null, true, true], 'the item on another side is not judged here at all');
  assert.equal(judged[0].text, 'saved.x equals to dropped:saved.x');
  assert.equal(judged[1].text, 'named');
  assert.equal(judged[0].seen, null);
  assert.equal(judged[0].reason, 'play "dropped" was left out of the run by --only');
  assert.equal(judged[2].reason, undefined);
});

test('judgeExpect judges every item when nothing is left out', async () => {
  const judged = await judgeExpect([against('other')], 'head', savedTake(5), () => savedTake(6));
  assert.deepEqual(judged.map(({ holds, reason }) => [holds, reason]), [[false, undefined]]);
});

const THREW = '!NullReferenceException';

async function recordedTake(t, { hp, called }) {
  const tryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-expect-'));
  t.after(() => fs.rm(tryDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(tryDir, 'records'));
  await fs.writeFile(path.join(tryDir, 'records', 'r.frames.tsv'), `frame\tgameFrame\thp\tall\n${hp.map(([one, all], i) => `${i}\t${100 + i}\t${one}\t${all}\n`).join('')}`);
  await fs.writeFile(path.join(tryDir, 'records', 'r.events.tsv'), `gameFrame\tframe\tmethod\twhen\targs\tvalues\tcaller\n${called.map((values, i) => `${100 + i}\t${i}\tA.B\tbefore\t[]\t${JSON.stringify(values)}\t\n`).join('')}`);
  const record = {
    name: 'r', seconds: 1, events: [{ method: 'A.B', values: [{ name: 'hp', of: 'bro', path: 'health' }] }],
    columns: [{ name: 'hp', of: 'bro', path: 'health' }, { name: 'all', of: 'find:Mook', path: 'health', pick: 'all' }],
  };
  return {
    tryDir,
    script: { steps: [{ command: 'simulate_input', params: {}, record }, { read: [{ name: 'hp', of: 'bro', path: 'health' }], save: 'x' }, { command: 'simulate_input', params: {}, save: 'plan' }, { command: 'execute_code', params: {}, save: 'code' }] },
    results: { results: [{ success: true }, { success: true, result: { success: true, result: { hp: THREW }, threw: 1 } }, { success: true, result: { success: true, until: { met: false, values: { value: THREW } } } }, { success: true, result: { success: true, result: THREW } }] },
  };
}

const holdsOf = async (items, take) => (await judgeExpect(items.map((item) => ({ on: '*', ...item })), 'head', take, () => null)).map(({ holds }) => holds);

test('a declared read that threw holds under no op, absent included, in a row, a pick: "all" list, an event, a saved value and a member of one, and a real string opening with ! still reads as one', async (t) => {
  const take = await recordedTake(t, { hp: [[THREW, `[5,"${THREW}"]`], [THREW, THREW]], called: [{ hp: THREW }] });
  const reads = [
    { path: 'rows.r.hp', at: 0 }, { path: 'rows.r.hp', agg: 'last' }, { path: 'rows.r.all', at: 0 }, { path: 'rows.r.all', at: 1 },
    { path: 'events.r.A.B', agg: 'first', cell: 'values.hp' }, { path: 'saved.x.hp' }, { path: 'saved.x' }, { path: 'saved.plan.until.values.value' },
    { path: 'events.r.A.B', agg: 'last', cell: 'values.hp.x' }, { path: 'saved.x.hp.x' }, { path: 'saved.x.hp', agg: 'count' },
  ];
  for (const read of reads) {
    assert.deepEqual(await holdsOf([{ ...read, op: 'exists' }, { ...read, op: 'notEquals', value: 5 }, { ...read, op: 'equals', to: read }, { ...read, op: 'absent' }], take), [false, false, false, false], JSON.stringify(read));
  }
  assert.deepEqual(await holdsOf([{ path: 'saved.code.x', op: 'absent' }, { path: 'saved.code', op: 'exists' }], take), [true, true], 'a step that declares no read');
  for (const read of [{ path: 'rows.r.hp' }, { path: 'events.r.A.B', cell: 'values.hp' }]) {
    assert.deepEqual(await holdsOf([{ ...read, agg: 'distinct', op: '<', value: 2 }, { ...read, agg: 'list', op: 'notContains', value: 5 }], take), [false, false], JSON.stringify(read));
  }

  const texts = await recordedTake(t, { hp: [['!boss fight', '["!"]']], called: [{ hp: '!!' }] });
  assert.deepEqual(await holdsOf([
    { path: 'rows.r.hp', at: 0, op: 'equals', value: '!boss fight' }, { path: 'rows.r.all', at: 0, op: 'contains', value: '!' },
    { path: 'events.r.A.B', agg: 'first', cell: 'values.hp', op: 'equals', value: '!!' }, { path: 'saved.code', op: 'equals', value: THREW },
  ], texts), [true, true, true, true]);
});

test('a "where" that cannot read its cell on a row or call no other condition leaves out holds under no op, and exists and absent decide on a member the object lacks but not on a read that threw', async (t) => {
  for (const unread of [THREW, '!absent']) {
    const take = await recordedTake(t, { hp: [[7, '[]'], [unread, '[]']], called: [{ hp: 7 }, { hp: unread }] });
    const none = { agg: 'count', op: 'equals', value: 0 };
    for (const [spec, cell] of [[{ path: 'rows.r.hp' }, 'hp'], [{ path: 'events.r.A.B' }, 'values.hp']]) {
      const below = { cell, op: '<', value: 5 };
      assert.deepEqual(await holdsOf([
        { ...spec, ...none, where: below },
        { ...spec, ...none, where: [below, { cell, op: 'exists' }] },
        { ...spec, agg: 'count', op: 'equals', value: 1, where: { cell, op: 'absent' } },
      ], take), unread === THREW ? [false, false, false] : [false, true, true], `${spec.path} ${unread}`);
    }
  }
});

test('one read that threw among readable ones leaves an aggregate reading every value unread, first and last only at their end, and count and the frames standing', async (t) => {
  const mixed = async (...hp) => {
    const take = await recordedTake(t, { hp: hp.map((value) => [value, '[]']), called: hp.map((value) => ({ hp: value })) });
    take.results.results[1].result.result.hp = hp;
    return take;
  };
  const middle = await mixed(5, THREW, 5);
  const row = { path: 'rows.r.hp' };
  const call = { path: 'events.r.A.B', cell: 'values.hp' };
  const element = { path: 'saved.x.hp' };
  const every = [{ agg: 'distinct', op: 'equals', value: 1 }, { agg: 'values', op: 'equals', value: [5] }, { agg: 'list', op: 'equals', value: [5, 5] }, { agg: 'values', op: 'notContains', value: 7 }, { agg: 'list', op: 'absent' }];
  const numeric = [...['min', 'max', 'mean'].map((agg) => ({ agg, op: 'equals', value: 5 })), { agg: 'span', op: 'equals', value: 0 }];

  for (const [read, specs] of [[row, [...every, ...numeric]], [call, every], [element, every]]) {
    const judged = await judgeExpect(specs.map((spec) => ({ on: '*', ...read, ...spec })), 'head', middle, () => null);
    assert.deepEqual(judged.map(({ holds, seen }) => [holds, seen]), specs.map(() => [false, '1 of the 3 reads threw']), read.path);
  }

  const ends = [{ agg: 'first', op: 'equals', value: 5 }, { agg: 'last', op: 'equals', value: 5 }];
  for (const read of [row, call]) {
    assert.deepEqual(await holdsOf(ends.map((spec) => ({ ...read, ...spec })), middle), [true, true], read.path);
    assert.deepEqual(await holdsOf(ends.map((spec) => ({ ...read, ...spec })), await mixed(THREW, 5)), [false, true], read.path);
    assert.deepEqual(await holdsOf(ends.map((spec) => ({ ...read, ...spec })), await mixed(5, THREW)), [true, false], read.path);
  }
  assert.deepEqual(await holdsOf([
    { ...row, agg: 'count', op: 'equals', value: 3 }, { ...row, agg: 'lastFrame', op: 'equals', value: 2 }, { path: call.path, agg: 'count', op: 'equals', value: 3 }, { ...element, agg: 'count', op: 'equals', value: 3 },
  ], middle), [true, true, true, true]);

  assert.deepEqual(await holdsOf([{ ...row, ...every[0] }, { ...call, ...every[1] }, { ...row, ...numeric[0] }], await mixed(5, '!absent', 5)), [true, true, true], 'a member the object lacks is left out');
});

test('a "from" anchor is unread when a row whose read threw comes before the row that meets it, not after', async (t) => {
  const judge = async (value, ...hp) => (await judgeExpect([{ on: '*', path: 'rows.r.frame', at: 0, from: { path: 'rows.r.hp', op: '<', value: 5 }, op: 'equals', value }], 'head',
    await recordedTake(t, { hp: hp.map((each) => [each, '[]']), called: [] }), () => null))[0];

  assert.deepEqual(await judge(2, 7, THREW, 3).then(({ holds, seen }) => [holds, seen]), [false, 'the anchor is unread: rows.r.hp < 5: the read threw on frame 1, before any row met it']);
  assert.equal((await judge(2, 7, '!absent', 3)).holds, true);
  assert.equal((await judge(1, 7, 3, THREW)).holds, true);
});

test('an absent item, where or from holds on a member the object lacks and not on a read that threw', async (t) => {
  const row = { path: 'rows.r.hp' };
  const lacking = { agg: 'count', where: { op: 'absent' }, op: 'equals' };
  const readable = { agg: 'count', where: { op: 'exists' }, op: 'equals' };
  const anchored = { path: 'rows.r.frame', at: 0, from: { ...row, op: 'absent' }, op: 'equals', value: 2 };

  const threw = await recordedTake(t, { hp: [5, THREW, '!absent'].map((hp) => [hp, '[]']), called: [] });
  threw.results.results[1].result.result.list = [{ hp: 5 }, { hp: THREW }, THREW];
  const element = { path: 'saved.x.list' };
  const judged = await judgeExpect([
    { ...row, at: 1, op: 'absent' }, { path: 'saved.x.hp', op: 'absent' }, { ...row, ...lacking, value: 2 }, { ...row, ...readable, value: 1 },
    { ...element, agg: 'count', where: { cell: 'hp', op: 'absent' }, op: 'equals', value: 2 }, { ...row, at: 0, op: 'equals', to: { ...row, at: 1 } }, anchored,
  ].map((item) => ({ on: '*', ...item })), 'head', threw, () => null);
  const undecided = (count, noun) => `"where" could not read its cell on ${count} of 3 ${noun}s`;
  assert.deepEqual(judged.map(({ holds, seen }) => [holds, seen]), [
    [false, 'the read threw on frame 1'], [false, 'the read threw on saved.x.hp'], [false, undecided(1, 'row')], [false, undecided(1, 'row')],
    [false, undecided(2, 'element')], [false, { left: 5, right: 'the read threw on frame 1' }], [false, 'the anchor is unread: rows.r.hp absent: the read threw on frame 1, before any row met it'],
  ]);

  const gone = await recordedTake(t, { hp: [5, 6, '!absent'].map((hp) => [hp, '[]']), called: [] });
  gone.results.results[1].result.result.hp = '!absent';
  assert.deepEqual(await holdsOf([
    { ...row, at: 2, op: 'absent' }, { path: 'saved.x.hp', op: 'absent' }, { ...row, ...lacking, value: 1 }, { ...row, ...readable, value: 2 }, anchored,
  ], gone), [true, true, true, true, true]);
});
