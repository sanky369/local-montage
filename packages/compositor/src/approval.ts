import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO_ROOT } from '@local-montage/shared';
import { getCutDir, getCutManifestForRef } from './versioning.js';
import { fileDigest } from './edit.js';

function draftFor(dir: string, ref: string) {
  const draft = getCutManifestForRef(dir, ref);
  if (!draft || draft.mode !== 'draft' || !fs.existsSync(draft.mp4Path))
    throw Error('Draft review required: expected a rendered draft');
  return { draft, file: path.join(getCutDir(dir, draft.hash), 'approval.json') };
}
export function approveDraft(dir: string, ref: string, resolution: string, profile = 'web') {
  const { draft, file } = draftFor(dir, ref);
  if (!['1080p', '4k'].includes(resolution) || !['web', 'prores', 'dnxhr'].includes(profile))
    throw Error('Expected delivery resolution and profile');
  const record = {
    hash: draft.hash,
    resolution,
    profile,
    approvedAt: new Date().toISOString(),
    draftDigest: fileDigest(draft.mp4Path),
  };
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, file);
  return record;
}
export function requireApproval(dir: string, ref: string, resolution: string, profile = 'web') {
  const { draft, file } = draftFor(dir, ref);
  if (!fs.existsSync(file))
    throw Error('Draft approval required. Record the user’s approval with draft_approve first.');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    record.hash !== draft.hash ||
    record.resolution !== resolution ||
    record.profile !== profile ||
    !record.approvedAt ||
    record.draftDigest !== fileDigest(draft.mp4Path)
  )
    throw Error('Approval mismatch: review the exact draft, resolution and profile');
  return draft.hash;
}

const slot = path.join(REPO_ROOT, '.tools', 'render-slot');
export async function withRenderSlot<T>(task: () => Promise<T>, wait?: () => void): Promise<T> {
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  while (true) {
    wait?.();
    try {
      fs.writeFileSync(slot, String(process.pid), { flag: 'wx' });
      break;
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      let pid: number;
      try {
        pid = Number(fs.readFileSync(slot, 'utf8'));
      } catch (err: any) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      if (!pid && fs.existsSync(slot) && Date.now() - fs.statSync(slot).mtimeMs > 10000) {
        fs.rmSync(slot, { force: true });
        continue;
      }
      if (pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (err: any) {
          if (err.code === 'ESRCH') {
            fs.rmSync(slot, { force: true });
            continue;
          }
        }
      }
      if (!wait) throw Error('Renderer busy. Queue the job or retry after the active render.');
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try {
    return await task();
  } finally {
    fs.rmSync(slot, { force: true });
  }
}
