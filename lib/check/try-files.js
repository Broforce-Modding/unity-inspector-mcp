import { createHash } from 'crypto';
import { existsSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { pngSize } from '../still-image.js';

const STILL_FILE = /^([a-z0-9-]{1,40}|step\d+)-still(\d+)-(\d+)-(?:scene|backdrop)\.png$/;

export const sha256File = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

export async function tryOutputs({ tryDir, full, steps }) {
  const sizeOf = (file) => {
    try {
      const [width, height] = pngSize(file);
      return { width, height };
    } catch (err) {
      if (err.code) throw err;
      return { width: null, height: null };
    }
  };
  const files = [];
  const missing = [];
  const holds = (step, file) => {
    if (existsSync(path.join(tryDir, file))) return true;
    missing.push(`${step}'s ${file} is not in the try's folder`);
    return false;
  };

  for (const [key, label] of [['results', 'step'], ['cleanup', 'cleanup step']]) {
    for (const step of Array.isArray(full[key]) ? full[key] : []) {
      if (step?.command !== 'take_screenshot') continue;
      if (typeof step.result?.path === 'string') holds(`${label} ${step.step}`, `screenshots/${path.basename(step.result.path)}`);
      const image = step.result?.image;
      if (key !== 'results' || typeof image?.path !== 'string') continue;
      const name = steps[step.step - 1]?.image?.name ?? `shot${step.step}`;
      const file = `screenshots/${name}.png`;
      const copied = path.join(tryDir, file);
      if (holds(`${label} ${step.step}`, file)) files.push({ path: file, kind: 'screenshot', ...sizeOf(copied), sha256: await sha256File(copied) });
    }
  }

  const clips = Array.isArray(full.clips) ? full.clips : [];
  const records = clips.map((clip) => ({
    name: clip.name ?? `step${clip.step}`,
    realFps: typeof clip.realFps === 'number' ? clip.realFps : null,
    longestFrameMs: typeof clip.longestFrameMs === 'number' ? clip.longestFrameMs : 0,
    threw: Number.isInteger(clip.threw) ? clip.threw : 0,
  }));
  for (const clip of clips) {
    const stem = `records/${clip.name ?? `step${clip.step}`}`;
    const made = [
      ...(clip.path ? [`${stem}.mp4`] : []),
      ...(clip.sidecar ? [`${stem}.frames.tsv`] : []),
      ...(clip.sidecar && steps[clip.step - 1]?.record?.events !== undefined ? [`${stem}.events.tsv`] : []),
      ...(Array.isArray(clip.stills) ? clip.stills : []).flatMap((still, at) => Array.from({ length: still.frames }, (_, frame) => ['scene', 'backdrop'].map((layer) => `${stem}-still${at + 1}-${frame}-${layer}.png`)).flat()),
    ];
    for (const file of made) holds(`step ${clip.step}`, file);
  }
  const recordsDir = path.join(tryDir, 'records');
  let names = [];
  try {
    names = (await fs.readdir(recordsDir)).sort();
  } catch {}
  for (const name of names) {
    const file = path.join(recordsDir, name);
    const clip = clips.find((entry) => `${entry.name ?? `step${entry.step}`}.mp4` === name);
    const record = records.find((entry) => name === `${entry.name}.mp4` || name === `${entry.name}.frames.tsv` || name === `${entry.name}.events.tsv`);
    const still = STILL_FILE.exec(name);
    let entry = null;
    if (clip) entry = { kind: 'clip', record: record.name, width: clip.width ?? null, height: clip.height ?? null };
    else if (record) entry = { kind: name.endsWith('.frames.tsv') ? 'frames' : 'events', record: record.name };
    else if (still) entry = { kind: 'still', record: still[1], still: Number(still[2]), frame: Number(still[3]), ...sizeOf(file) };
    if (entry) files.push({ path: `records/${name}`, ...entry, sha256: await sha256File(file) });
  }

  const results = path.join(tryDir, 'results.json');
  files.push({ path: 'results.json', kind: 'results', sha256: await sha256File(results) });
  return { files, records, missing };
}
