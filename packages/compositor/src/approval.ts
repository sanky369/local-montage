import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getCutDir, getCutManifestForRef } from './versioning.js';
import { fileDigest } from './edit.js';

export type Approval = {
  hash: string;
  resolution: string;
  profile: string;
  approvedAt: string;
  draftDigest: string;
};

function draftFor(dir: string, ref: string) {
  const draft = getCutManifestForRef(dir, ref);
  if (!draft || draft.mode !== 'draft' || !fs.existsSync(draft.mp4Path))
    throw Error('Draft review required: expected a rendered draft');
  return draft;
}
/** Every delivery choice approved for a draft. Each has its own file, so one never replaces another. */
export function listApprovals(dir: string, hash: string): Approval[] {
  const folder = getCutDir(dir, hash);
  if (!fs.existsSync(folder)) return [];
  // approval.json is the single record written by earlier versions.
  return fs
    .readdirSync(folder)
    .filter((f) => /^approval(-\w+-\w+)?\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')));
}
export function approveDraft(dir: string, ref: string, resolution: string, profile = 'web'): Approval {
  const draft = draftFor(dir, ref);
  if (!['1080p', '4k'].includes(resolution) || !['web', 'prores', 'dnxhr'].includes(profile))
    throw Error('Expected delivery resolution and profile');
  const record = {
    hash: draft.hash,
    resolution,
    profile,
    approvedAt: new Date().toISOString(),
    draftDigest: fileDigest(draft.mp4Path),
  };
  const file = path.join(getCutDir(dir, draft.hash), 'approval-' + resolution + '-' + profile + '.json');
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, file);
  return record;
}
export function requireApproval(dir: string, ref: string, resolution: string, profile = 'web') {
  const draft = draftFor(dir, ref);
  const records = listApprovals(dir, draft.hash);
  if (!records.length)
    throw Error('Draft approval required. Record the user’s approval with draft_approve first.');
  const current = fileDigest(draft.mp4Path);
  if (
    !records.some(
      (r) =>
        r.hash === draft.hash &&
        r.resolution === resolution &&
        r.profile === profile &&
        r.approvedAt &&
        r.draftDigest === current,
    )
  )
    throw Error('Approval mismatch: review the exact draft, resolution and profile');
  return draft.hash;
}
