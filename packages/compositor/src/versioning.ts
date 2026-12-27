import {resolveEdit} from './edit.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  CutManifestSchema,
  TimelineSchema, StorySchema, planStory,
  type CutManifest,
  type Timeline,
} from '@local-montage/shared';
import { extractFramePng, transitionOverlapSec } from './ffmpeg.js';

// A ref name or hash, optionally followed by ancestry suffixes such as HEAD~1, HEAD^, main~2^2
const GIT_REF_RE = /^[a-zA-Z0-9._/-]+(?:[~^][0-9]*)*$/;

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || !GIT_REF_RE.test(trimmed)) {
    throw new Error(`Invalid Git ref/hash: "${ref}"`);
  }
  return trimmed;
}

/** Files a cut generates itself. They follow from other inputs, so they are not a change of their own. */
function withoutGenerated(projectDir: string, files: string[]): string[] {
  let outputs: string[] = [];
  try {
    const timeline = TimelineSchema.parse(JSON.parse(fs.readFileSync(path.join(projectDir, 'timeline.json'), 'utf8')));
    outputs = timeline.textures.map((t) => path.posix.normalize(t.outputPath.replace(/\\/g, '/')));
  } catch {
    // An unreadable timeline names no outputs, so every change counts.
  }
  return files.filter((f) => !outputs.some((o) => f === o || f.startsWith(o + '/')));
}

function git(projectDir: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: projectDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

export function resolveCutHash(projectDir: string, ref: string): string {
  const safeRef = validateGitRef(ref);
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory does not exist: ${projectDir}`);
  }
  ensureProjectGitRepo(projectDir);
  return git(projectDir, ['rev-parse', '--short=8', safeRef]);
}

export function ensureProjectGitRepo(projectDir: string): void {
  fs.mkdirSync(projectDir, { recursive: true });
  const gitignorePath = path.join(projectDir, '.gitignore');
  const expectedEntries = [
    '.montage/cache/',
    '.montage/cuts/',
    '.montage/audio-cache/',
    '.montage/tmp/',
    '.montage/live-status.json',
    '.montage/notes/*.png',
    'deliveries/',
    'shots/**/.hyperframes/',
    '**/.tmp_transcribe/',
    '*.blend1',
    '__pycache__/',
    // Old in-project download caches; helpers now use the shared <repo>/.cache/downloads
    'assets/polyhaven/',
    'assets/terrain/',
    'assets/molecules/',
    '*.pyc',
  ];

  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, expectedEntries.join('\n') + '\n', 'utf8');
  } else {
    const cur = fs.readFileSync(gitignorePath, 'utf8');
    const missing = expectedEntries.filter((e) => !cur.includes(e));
    if (missing.length > 0) {
      fs.writeFileSync(gitignorePath, cur.trimEnd() + '\n' + missing.join('\n') + '\n', 'utf8');
    }
  }

  // Never let git rewrite line endings: a checkout (deliver worktree, restore) must be byte-identical
  // to what was committed, or every shot's cache key changes and deliver re-renders the whole film.
  const gitattributesPath = path.join(projectDir, '.gitattributes');
  if (!fs.existsSync(gitattributesPath)) {
    fs.writeFileSync(gitattributesPath, '* -text\n', 'utf8');
  } else if (!/^\* -text\s*$/m.test(fs.readFileSync(gitattributesPath, 'utf8'))) {
    fs.writeFileSync(gitattributesPath, '* -text\n' + fs.readFileSync(gitattributesPath, 'utf8'), 'utf8');
  }
  const gitConfigPath = path.join(projectDir, '.git', 'config');
  if (fs.existsSync(gitConfigPath) && !/autocrlf\s*=\s*false/.test(fs.readFileSync(gitConfigPath, 'utf8'))) {
    // Existing repos: also covers commits made before .gitattributes was added
    git(projectDir, ['config', 'core.autocrlf', 'false']);
  }

  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    git(projectDir, ['init', '-b', 'main']);
    git(projectDir, ['config', 'core.autocrlf', 'false']);
    git(projectDir, ['config', 'user.name', 'local-montage']);
    git(projectDir, ['config', 'user.email', 'studio@local-montage.local']);
    git(projectDir, ['add', '-A']);
    git(projectDir, ['commit', '--allow-empty', '-m', 'init: project scaffold']);
  }
}

export function getCurrentBranch(projectDir: string): string {
  ensureProjectGitRepo(projectDir);
  try {
    return git(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'main';
  } catch {
    return 'main';
  }
}

export function getCutDir(projectDir: string, hash: string): string {
  if (!/^[a-zA-Z0-9]+$/.test(hash)) {
    throw new Error(`Invalid cut hash: "${hash}"`);
  }
  const safe = hash;
  return path.join(projectDir, '.montage', 'cuts', safe);
}

export function computeTimelineLayout(timeline: Timeline): {
  totalDurationSec: number;
  videoIntervals: Array<{ clipId: string; sourcePath: string; startSec: number; endSec: number }>;
  overlayIntervals: Array<{ clipId: string; sourcePath: string; startSec: number; endSec: number }>;
} {
  const videoIntervals: Array<{ clipId: string; sourcePath: string; startSec: number; endSec: number }> = [];
  let cursor = 0;

  for (let i = 0; i < timeline.tracks.video.length; i++) {
    const v = timeline.tracks.video[i];
    // Same rule the compositor uses: the limit is the running length so far, not the previous clip
    const trOverlap = i > 0 ? transitionOverlapSec(cursor, v.durationSec, v.transitionIn) : 0;
    const startSec = Math.max(0, cursor - trOverlap);
    const endSec = startSec + v.durationSec;
    videoIntervals.push({
      clipId: v.id,
      sourcePath: v.sourcePath,
      startSec,
      endSec,
    });
    cursor = endSec;
  }

  const overlayIntervals = timeline.tracks.overlays.map((ov) => ({
    clipId: ov.id,
    sourcePath: ov.sourcePath,
    startSec: ov.startSec,
    endSec: ov.startSec + ov.durationSec,
  }));

  return {
    totalDurationSec: cursor,
    videoIntervals,
    overlayIntervals,
  };
}

export function freezeCut(projectDir: string, message: string): string {
  ensureProjectGitRepo(projectDir);
  git(projectDir, ['add', '-A']);
  git(projectDir, ['commit', '--allow-empty', '-m', message]);
  return git(projectDir, ['rev-parse', '--short=8', 'HEAD']);
}

export function commitCut(
  projectDir: string,
  input: {
    message: string;
    mode: 'animatic' | 'draft' | 'final';
    durationSec: number;
    width: number;
    height: number;
    fps: number;
    renderedMp4Path: string;
    frozenHash?: string;
    posterPath: string;
    filmstripPaths: string[];
    cachedShots: string[];
    renderedShots: string[];
    stageTimingsMs: Record<string, number>;
  },
): CutManifest {
  const hash = input.frozenHash ? resolveCutHash(projectDir, input.frozenHash) : freezeCut(projectDir, input.message);
  const branch = getCurrentBranch(projectDir);
  const cutDir = getCutDir(projectDir, hash);
  fs.mkdirSync(cutDir, { recursive: true });

  const destMp4 = path.join(cutDir, 'cut.mp4');
  const destPoster = path.join(cutDir, 'poster.png');
  fs.copyFileSync(input.renderedMp4Path, destMp4);
  fs.copyFileSync(input.posterPath, destPoster);

  const destFilmstrip: string[] = [];
  for (let i = 0; i < input.filmstripPaths.length; i++) {
    const dest = path.join(cutDir, `strip_${String(i + 1).padStart(2, '0')}.png`);
    fs.copyFileSync(input.filmstripPaths[i], dest);
    destFilmstrip.push(dest);
  }

  const manifest: CutManifest = CutManifestSchema.parse({
    hash,
    branch,
    message: input.message,
    mode: input.mode,
    timestamp: new Date().toISOString(),
    durationSec: input.durationSec,
    width: input.width,
    height: input.height,
    fps: input.fps,
    mp4Path: destMp4,
    posterPath: destPoster,
    filmstripPaths: destFilmstrip,
    cachedShots: input.cachedShots,
    renderedShots: input.renderedShots,
    stageTimingsMs: input.stageTimingsMs,
  });

  fs.writeFileSync(path.join(cutDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export function versionLog(projectDir: string, limit = 50): {
  currentBranch: string;
  branches: string[];
  cuts: Array<{
    hash: string;
    message: string;
    timestamp: string;
    hasCutArtifact: boolean;
    manifest: CutManifest | null;
  }>;
} {
  ensureProjectGitRepo(projectDir);
  const currentBranch = getCurrentBranch(projectDir);
  const branchesRaw = git(projectDir, ['branch', '--format=%(refname:short)']);
  const branches = branchesRaw.split(/\r?\n/).map((b) => b.trim()).filter(Boolean);

  const rawLog = git(projectDir, ['log', '--abbrev=8', '-n', String(limit), '--format=%h%x09%aI%x09%s']);
  const cuts = rawLog
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [rawHash, timestamp, ...msgParts] = line.split('\t');
      const hash = rawHash.length === 8 ? rawHash : resolveCutHash(projectDir, rawHash);
      const message = msgParts.join('\t');
      const manifestPath = path.join(getCutDir(projectDir, hash), 'manifest.json');
      let manifest: CutManifest | null = null;
      if (fs.existsSync(manifestPath)) {
        try {
          manifest = CutManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
        } catch {
          manifest = null;
        }
      }
      return {
        hash,
        message,
        timestamp,
        hasCutArtifact: Boolean(manifest && fs.existsSync(manifest.mp4Path)),
        manifest,
      };
    });

  return { currentBranch, branches, cuts };
}

function readCutManifest(projectDir: string, hash: string): CutManifest | null {
  const manifestPath = path.join(getCutDir(projectDir, hash), 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return CutManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  } catch {
    return null;
  }
}

/** Manifest of the cut rendered at exactly this ref, or null when that commit was never rendered as a cut. */
export function getCutManifestForRef(projectDir: string, ref: string): CutManifest | null {
  return readCutManifest(projectDir, resolveCutHash(projectDir, ref));
}

/** Most recent cut of one of the given modes in the current branch's whole history (no commit limit). */
export function findLatestCut(projectDir: string, modes: Array<CutManifest['mode']>): CutManifest | null {
  ensureProjectGitRepo(projectDir);
  const hashes = git(projectDir, ['log', '--abbrev=8', '--format=%h']).split(/\r?\n/).filter(Boolean);
  for (const hash of hashes) {
    const manifest = readCutManifest(projectDir, hash);
    if (manifest && modes.includes(manifest.mode) && fs.existsSync(manifest.mp4Path)) return manifest;
  }
  return null;
}

/**
 * Project files that differ between a cut commit and the current working tree.
 * `.montage/` is left out: review notes are written there after a cut and do not change the film.
 */
export function changedPathsSinceCut(projectDir: string, cutHash: string): string[] {
  const resolved = resolveCutHash(projectDir, cutHash);
  const scope = ['--', '.', ':(exclude).montage'];
  const tracked = git(projectDir, ['diff', '--name-only', resolved, ...scope]);
  const untracked = git(projectDir, ['ls-files', '--others', '--exclude-standard', ...scope]);
  const files = [...new Set([...tracked.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean))];
  return withoutGenerated(projectDir, files);
}

export function versionBranch(projectDir: string, branchName: string, create = true): { branch: string; created: boolean } {
  const safeBranch = validateGitRef(branchName);
  ensureProjectGitRepo(projectDir);
  const existing = git(projectDir, ['branch', '--list', safeBranch]);
  if (existing) {
    git(projectDir, ['checkout', safeBranch]);
    return { branch: safeBranch, created: false };
  }
  if (!create) {
    throw new Error(`Branch "${safeBranch}" does not exist`);
  }
  git(projectDir, ['checkout', '-b', safeBranch]);
  return { branch: safeBranch, created: true };
}

export function versionRestore(projectDir: string, targetHash: string): { restoredFrom: string; newCommitHash: string } {
  const resolved = resolveCutHash(projectDir, targetHash);
  ensureProjectGitRepo(projectDir);

  // Snapshot any dirty working tree changes before restoring so nothing is lost
  const status = git(projectDir, ['status', '--porcelain']);
  if (status.length > 0) {
    git(projectDir, ['add', '-A']);
    git(projectDir, ['commit', '--allow-empty', '-m', `wip: auto-snapshot before restore to ${resolved}`]);
  }

  // --no-overlay removes files added after resolved commit while keeping ignored artifacts untouched
  git(projectDir, ['checkout', '--no-overlay', resolved, '--', '.']);
  git(projectDir, ['add', '-A']);
  git(projectDir, ['commit', '--allow-empty', '-m', `restore: from ${resolved}`]);
  const newCommitHash = git(projectDir, ['rev-parse', '--short=8', 'HEAD']);
  return { restoredFrom: resolved, newCommitHash };
}

export async function versionDiff(
  projectDir: string,
  hashA: string,
  hashB: string,
): Promise<{
  hashA: string;
  hashB: string;
  changedFiles: string[];
  changedShots: string[];
  framePairs: Array<{ timestampSec: number; pngA: string; pngB: string }>;
}> {
  const resA = resolveCutHash(projectDir, hashA);
  const resB = resolveCutHash(projectDir, hashB);

  const diffRaw = git(projectDir, ['diff', '--name-only', resA, resB]);
  const changedFiles = diffRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const changedShots = changedFiles.filter((f) => f.startsWith('shots/') || f.startsWith('assets/'));

  const mp4A = path.join(getCutDir(projectDir, resA), 'cut.mp4');
  const mp4B = path.join(getCutDir(projectDir, resB), 'cut.mp4');
  const framePairs: Array<{ timestampSec: number; pngA: string; pngB: string }> = [];

  if (fs.existsSync(mp4A) && fs.existsSync(mp4B)) {
    const manA = JSON.parse(fs.readFileSync(path.join(getCutDir(projectDir, resA), 'manifest.json'), 'utf8'));
    const manB = JSON.parse(fs.readFileSync(path.join(getCutDir(projectDir, resB), 'manifest.json'), 'utf8'));
    const dur = Math.max(0.5, Math.min(Number(manA.durationSec || 1), Number(manB.durationSec || 1)));
    const diffOutDir = path.join(projectDir, '.montage', 'tmp', `diff_${resA}_${resB}`);
    fs.mkdirSync(diffOutDir, { recursive: true });

    const sampleTimes = [dur * 0.25, dur * 0.75];
    for (let i = 0; i < sampleTimes.length; i++) {
      const t = Number(sampleTimes[i].toFixed(2));
      const pngA = path.join(diffOutDir, `a_${i}.png`);
      const pngB = path.join(diffOutDir, `b_${i}.png`);
      await extractFramePng(mp4A, t, pngA);
      await extractFramePng(mp4B, t, pngB);
      framePairs.push({ timestampSec: t, pngA, pngB });
    }
  }

  return { hashA: resA, hashB: resB, changedFiles, changedShots, framePairs };
}

export function versionBlame(
  projectDir: string,
  timestampSec: number,
  cutHash?: string,
): {
  timestampSec: number;
  cutHash: string;
  matches: Array<{
    clipId: string;
    track: 'video' | 'overlay';
    sourcePath: string;
    lastCommitHash: string | null;
    lastCommitMessage: string | null;
    lastCommitDate: string | null;
  }>;
} {
  ensureProjectGitRepo(projectDir);
  const hash = cutHash ? resolveCutHash(projectDir, cutHash) : git(projectDir, ['rev-parse', '--short=8', 'HEAD']);
  let timelineRaw: string;
  try {
    timelineRaw = git(projectDir, ['show', `${hash}:timeline.json`]);
  } catch {
    timelineRaw = fs.readFileSync(path.join(projectDir, 'timeline.json'), 'utf8');
  }
  const story=git(projectDir,['ls-tree','--name-only',hash,'--','story.json'])?
    StorySchema.parse(JSON.parse(git(projectDir,['show',hash+':story.json']))):undefined;
  const {timeline}=resolveEdit(TimelineSchema.parse(JSON.parse(timelineRaw)),story);
  const layout = computeTimelineLayout(timeline);

  const matches: Array<{
    clipId: string;
    track: 'video' | 'overlay';
    sourcePath: string;
    lastCommitHash: string | null;
    lastCommitMessage: string | null;
    lastCommitDate: string | null;
  }> = [];

  const lookupCommit = (relPath: string) => {
    try {
      const line = git(projectDir, ['log', '--abbrev=8', '-n', '1', '--format=%h%x09%aI%x09%s', hash, '--', relPath]);
      if (!line) return { h: null, d: null, m: null };
      const [h, d, ...m] = line.split('\t');
      return { h, d, m: m.join('\t') };
    } catch {
      return { h: null, d: null, m: null };
    }
  };

  for (const v of layout.videoIntervals) {
    if (timestampSec >= v.startSec && timestampSec <= v.endSec) {
      const info = lookupCommit(v.sourcePath);
      matches.push({
        clipId: v.clipId,
        track: 'video',
        sourcePath: v.sourcePath,
        lastCommitHash: info.h,
        lastCommitMessage: info.m,
        lastCommitDate: info.d,
      });
    }
  }

  for (const ov of layout.overlayIntervals) {
    if (timestampSec >= ov.startSec && timestampSec <= ov.endSec) {
      const info = lookupCommit(ov.sourcePath);
      matches.push({
        clipId: ov.clipId,
        track: 'overlay',
        sourcePath: ov.sourcePath,
        lastCommitHash: info.h,
        lastCommitMessage: info.m,
        lastCommitDate: info.d,
      });
    }
  }

  return { timestampSec, cutHash: hash, matches };
}

export function createCutWorktree(projectDir: string, cutHash: string, worktreeDir: string): string {
  const resolved = resolveCutHash(projectDir, cutHash);
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
  if (fs.existsSync(worktreeDir)) {
    removeCutWorktree(projectDir, worktreeDir);
  }
  git(projectDir, ['worktree', 'add', '--detach', worktreeDir, resolved]);
  return resolved;
}

export function removeCutWorktree(projectDir: string, worktreeDir: string): void {
  try {
    git(projectDir, ['worktree', 'remove', '--force', worktreeDir]);
  } catch {
    try {
      fs.rmSync(worktreeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    } catch {
      // ignore
    }
    try {
      git(projectDir, ['worktree', 'prune']);
    } catch {
      // ignore
    }
  }
}

export function assertSamePictureInputs(dir:string,a:string,b:string){
  const files=git(dir,['diff','--name-only',validateGitRef(a),validateGitRef(b),'--','.',':(exclude).montage']);
  const changes=withoutGenerated(dir,files.split(/\r?\n/).filter(Boolean)).join('\n');
  if(changes)throw Error('Inputs changed during final submission. Review a new draft: '+changes);
}
