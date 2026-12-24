import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';

import { LOG_NAMES, archiveLogFiles, endedLogs, validateEnded } from './format/archive.js';

const ENDED_WAIT_MS = 120000;
const ENDED_POLL_MS = 500;

let endedWaitMs = ENDED_WAIT_MS;

export function setEndedWait(ms = ENDED_WAIT_MS) {
  endedWaitMs = ms;
}

export async function copyLaunchArchive({ instanceDir, seq, destDir, resultsRoot, placed, stoppedAt }) {
  const archive = path.join(instanceDir, 'launches', String(seq));
  const deadline = stoppedAt === null ? 0 : stoppedAt + endedWaitMs;
  let ended = null;
  for (;;) {
    try {
      const value = JSON.parse(await fs.readFile(path.join(archive, 'ended'), 'utf-8'));
      if (validateEnded(value).length === 0) ended = value;
    } catch {}
    const left = deadline - Date.now();
    if (ended || left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(ENDED_POLL_MS, left)));
  }

  const hasHostLog = await fs.access(path.join(archive, 'host-launch.log')).then(() => true, () => false);
  const files = archiveLogFiles({ placed: placed || hasHostLog });
  const names = [...new Set([...Object.values(files), 'launch.log'])];
  const { missing, cut } = ended ? endedLogs(ended.logs) : { missing: LOG_NAMES, cut: [] };
  const copied = await copyLogs({ sources: Object.fromEntries(names.map((name) => [name, path.join(archive, name)])), files, lost: [...missing, ...cut], destDir, resultsRoot });
  return { ...copied, how: ended?.how ?? null };
}

export async function copyLogs({ sources, files = archiveLogFiles({ placed: false }), lost = [], destDir, resultsRoot }) {
  await fs.mkdir(destDir, { recursive: true });
  const copies = {};
  for (const [name, source] of Object.entries(sources)) {
    let bytes;
    try {
      bytes = await fs.readFile(source);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const dest = path.join(destDir, name);
    await fs.writeFile(dest, bytes);
    copies[name] = {
      path: path.relative(resultsRoot, dest).split(path.sep).join('/'),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  const logs = {};
  for (const key of LOG_NAMES) logs[key] = lost.includes(key) ? 'missing' : copies[files[key]] ?? 'missing';
  return { logs };
}
