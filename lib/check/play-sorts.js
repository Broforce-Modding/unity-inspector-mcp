import fs from 'fs/promises';
import path from 'path';
import { isDeepStrictEqual } from 'util';

import { checkPairs } from '../compare.js';
import { isPlainObject } from './format/shape.js';

export const playKey = ({ check, play, side }) => `${check}/${play}/${side}`;

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

const hashes = (roles, builds) => Object.fromEntries(Object.entries(roles).map(([role, { into }]) => [role, [into, builds[role]?.recordSha256 ?? builds[role]?.treeSha256]]));

export async function sortPlays({ out, checks }) {
  const sorts = new Map();
  const unsorted = new Map();
  for (const check of checks) {
    const judged = new Set(checkPairs(check.value, check.sides).filter(({ expected }) => expected !== 'either').flatMap(({ a, b }) => [a.play, b.play]));
    for (const { id, expect = [] } of check.plays) for (const item of expect) judged.add(id).add(item.to?.play ?? id);
    for (const row of check.rows) {
      const { steps, cleanup } = check.prepared[row.play][row.side];
      const films = [...steps, ...cleanup].some(({ command, record }) => command === 'take_screenshot' || (isPlainObject(record) && (record.video !== false || record.stills?.length > 0)));
      if (films && !judged.has(row.play)) sorts.set(playKey(row), 'film');
      else if (check.hasRoles) unsorted.set(playKey(row), check);
    }
  }

  const folder = path.dirname(out);
  for (const name of await fs.readdir(folder)) {
    const run = path.join(folder, name);
    const rows = await readJson(path.join(run, 'summary.json')).then(({ plays }) => plays.filter(({ status }) => status === 'complete')).catch(() => []);
    for (const row of rows) {
      const check = unsorted.get(playKey(row));
      if (check === undefined) continue;
      try {
        const [recorded, builds] = await Promise.all(['check.json', path.join('sides', row.side, 'builds.json')].map((file) => readJson(path.join(run, 'checks', row.check, file))));
        const [before, now] = [recorded, check.value].map(({ plays }) => plays.find(({ id }) => id === row.play));
        if (!isDeepStrictEqual(before, now)) continue;
        if (!isDeepStrictEqual(hashes(recorded.builds, builds), hashes(check.value.builds, check.builds[row.side].builds))) continue;
        sorts.set(playKey(row), 'replay');
        unsorted.delete(playKey(row));
      } catch {}
    }
  }
  return sorts;
}
