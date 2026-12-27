import {resolveEdit} from '@local-montage/compositor';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { StorySchema, TimelineSchema, newStory, planStory } from '@local-montage/shared';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  NormalizedBBoxSchema,
  NoteSchema,
  ProjectConfigSchema,
  getProjectDir,
  getProjectsRoot,
  type LiveRenderEvent,
  type Note,
} from '@local-montage/shared';
import {
  drawAnnotationOnFramePng,
  extractCroppedRegionPng,
  extractExactFramePng,
  getCutDir,
  probeMedia,
  renderEventBus,
  resolveCutHash,
  versionBranch,
  versionLog,
} from '@local-montage/compositor';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_DIST =
  [
    path.resolve(__dirname, '..', 'client'),
    path.resolve(__dirname, '..', 'dist', 'client'),
    path.resolve(__dirname, '..', '..', 'dist', 'client'),
  ].find((p) => fs.existsSync(path.join(p, 'index.html'))) ||
  path.resolve(__dirname, '..', 'client');

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SLUG_RE = /^[a-zA-Z0-9_-]+$/;
const HASH_RE = /^[a-fA-F0-9]{6,40}$/;
const NOTE_ID_RE = /^[a-zA-Z0-9_-]+$/;

const CreateNoteBodySchema = z.object({
  cutHash: z.string().regex(HASH_RE),
  timestampSec: z.number().nonnegative(),
  frame: z.number().int().nonnegative(),
  shape: z.enum(['rect', 'ellipse']).default('rect'),
  bbox: NormalizedBBoxSchema,
  text: z.string().min(1),
});

const PatchNoteBodySchema = z.object({
  status: z.enum(['open', 'resolved']),
  resolvedInCutHash: z.string().optional(),
});

const SwitchBranchSchema = z.object({
  branch: z.string().regex(/^[a-zA-Z0-9._/-]+$/),
  createIfMissing: z.boolean().default(false),
});

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function validateHostAndOrigin(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const hostHdr = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (hostHdr && !ALLOWED_HOSTS.has(hostHdr)) {
    sendJson(res, 403, { error: `Forbidden Host: ${hostHdr}` });
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) {
        sendJson(res, 403, { error: `Forbidden Origin: ${origin}` });
        return false;
      }
    } catch {
      sendJson(res, 403, { error: 'Invalid Origin' });
      return false;
    }
  }
  return true;
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function streamFileWithRange(req: http.IncomingMessage, res: http.ServerResponse, filePath: string, contentType: string): void {
  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;

  const pipeStream = (stream: fs.ReadStream) => {
    stream.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Stream read error' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  };

  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number.parseInt(m[1], 10);
      const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
      if (start >= total || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        'Content-Type': contentType,
      });
      pipeStream(fs.createReadStream(filePath, { start, end }));
      return;
    }
  }

  res.writeHead(200, {
    'Content-Length': String(total),
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
  });
  pipeStream(fs.createReadStream(filePath));
}

function loadNotes(projectDir: string): Note[] {
  const p = path.join(projectDir, '.montage', 'notes.json');
  if (!fs.existsSync(p)) return [];
  return z.array(NoteSchema).parse(JSON.parse(fs.readFileSync(p, 'utf8')));
}

function saveNotes(projectDir: string, notes: Note[]): void {
  const p = path.join(projectDir, '.montage', 'notes.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(notes, null, 2), 'utf8');
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};

function serveStatic(reqPath: string, res: http.ServerResponse): void {
  if (!fs.existsSync(CLIENT_DIST)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body style="background:#090b10;color:#fff;font-family:sans-serif;padding:24px"><h1>local-montage Review Studio</h1><p>Run npm run build to compile client assets.</p></body></html>');
    return;
  }
  const cleanRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  let target = path.resolve(CLIENT_DIST, cleanRel);
  const rel = path.relative(CLIENT_DIST, target);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(CLIENT_DIST, 'index.html');
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
  const stream = fs.createReadStream(target);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function assertSlugParam(raw: string, res: http.ServerResponse): string | null {
  const slug = decodeURIComponent(raw);
  if (!SLUG_RE.test(slug)) {
    sendJson(res, 400, { error: `Invalid project slug: ${slug}` });
    return null;
  }
  return slug;
}

/** Resolve :slug/:hash to an existing cut folder, answering 400/404 itself. Never creates anything. */
function resolveCutDirParam(slug: string, rawHash: string, res: http.ServerResponse): string | null {
  if (!HASH_RE.test(rawHash)) {
    sendJson(res, 400, { error: 'Invalid cut hash' });
    return null;
  }
  const dir = getProjectDir(slug);
  if (!fs.existsSync(path.join(dir, 'project.json'))) {
    sendJson(res, 404, { error: `Project ${slug} not found` });
    return null;
  }
  try {
    return getCutDir(dir, resolveCutHash(dir, rawHash));
  } catch {
    sendJson(res, 404, { error: `Cut ${rawHash} not found` });
    return null;
  }
}

export async function startStudioServer(port = 4320, host = '127.0.0.1') {
  const sseClients = new Set<http.ServerResponse>();
  const lastSeenByProject = new Map<string, string>();

  const broadcastEvent = (ev: LiveRenderEvent) => {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(line);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  renderEventBus.on('event', broadcastEvent);

  const pollTimer = setInterval(() => {
    try {
      const root = getProjectsRoot();
      if (!fs.existsSync(root)) return;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const stPath = path.join(root, entry.name, '.montage', 'live-status.json');
        if (!fs.existsSync(stPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(stPath, 'utf8'));
        const prevTs = lastSeenByProject.get(entry.name) || '';
        let maxTs = prevTs;
        for (const ev of (parsed.events || []) as LiveRenderEvent[]) {
          if (ev.timestamp > prevTs) {
            broadcastEvent(ev);
            if (ev.timestamp > maxTs) maxTs = ev.timestamp;
          }
        }
        if (maxTs > prevTs) lastSeenByProject.set(entry.name, maxTs);
      }
    } catch {
      // ignore transient read races
    }
  }, 700);

  const server = http.createServer(async (req, res) => {
    if (!validateHostAndOrigin(req, res)) return;
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const p = url.pathname;
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && p === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && p === '/api/projects') {
        const root = getProjectsRoot();
        const projects: any[] = [];
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const cfgPath = path.join(root, entry.name, 'project.json');
          if (!fs.existsSync(cfgPath)) continue;
          try {
            const cfg = ProjectConfigSchema.parse(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
            projects.push(cfg);
          } catch {
            // ignore invalid
          }
        }
        sendJson(res, 200, { ok: true, projects });
        return;
      }

      const sheet = p.match(/^\/api\/projects\/([\w-]+)\/cuts\/([a-f0-9]+)\/board\/(shots-\d+\.png)$/);
      if (sheet && method === 'GET') {
        const cut = resolveCutDirParam(sheet[1],sheet[2],res);
        if (cut) streamFileWithRange(req,res,path.join(cut,'review',sheet[3]),'image/png');
        return;
      }
      const board = p.match(/^\/api\/projects\/([\w-]+)\/cuts\/([a-f0-9]+)\/board$/);
      if (board && (method === 'GET' || method === 'PUT')) {
        const cut = resolveCutDirParam(board[1],board[2],res);
        if (!cut) return;
        const payload = method==='PUT' ? await readJsonBody(req) : null;
        const dir = getProjectDir(board[1]);
        const file = path.join(dir,'story.json');
        const read = (name:string) => fs.existsSync(name) ? JSON.parse(fs.readFileSync(name,'utf8')) : null;
        const timeline = TimelineSchema.parse(read(path.join(dir,'timeline.json')));
        const current = StorySchema.parse(read(file) ?? newStory(timeline));
        const revision = (story:unknown) => createHash('sha256').update(JSON.stringify([story,timeline])).digest('hex');
        if (payload && payload.revision !== revision(current)) {
          sendJson(res,409,{error:'Storyboard changed on disk. Reload before editing.'}); return;
        }
        const story = payload ? StorySchema.parse(payload.story) : current;
        const {warnings,shots,events,captions} = resolveEdit(timeline,story);
        if (payload) {
          for (const s of story.shots) {
            const prev = current.shots.find(t=>t.id===s.id)!;
            if (JSON.stringify(s.takes)!==JSON.stringify(prev.takes)) {
              sendJson(res,400,{error:'Register source files in story.json first.'}); return;
            }
          }
          fs.writeFileSync(file+'.tmp', JSON.stringify(story,null,2));
          fs.renameSync(file+'.tmp',file);
        }
        sendJson(res,200,{story,revision:revision(story),warnings,shots,events,captions,
          cutEdit:read(path.join(cut,'edit.json')),
          qa:read(path.join(cut,'review/review.json')), picks:read(path.join(cut,'picks.json'))??[]});
        return;
      }
      const cutsMatch = p.match(/^\/api\/projects\/([^/]+)\/cuts$/);
      if (method === 'GET' && cutsMatch) {
        const slug = assertSlugParam(cutsMatch[1], res);
        if (!slug) return;
        const dir = getProjectDir(slug);
        if (!fs.existsSync(dir)) {
          sendJson(res, 404, { error: `Project ${slug} not found` });
          return;
        }
        const log = versionLog(dir, 50);
        sendJson(res, 200, { ok: true, ...log });
        return;
      }

      const branchMatch = p.match(/^\/api\/projects\/([^/]+)\/branch$/);
      if (method === 'POST' && branchMatch) {
        const slug = assertSlugParam(branchMatch[1], res);
        if (!slug) return;
        const dir = getProjectDir(slug);
        if (!fs.existsSync(dir)) {
          sendJson(res, 404, { error: `Project ${slug} not found` });
          return;
        }
        const body = SwitchBranchSchema.parse(await readJsonBody(req));
        const switched = versionBranch(dir, body.branch, body.createIfMissing);
        sendJson(res, 200, { ok: true, ...switched });
        return;
      }

      const videoMatch = p.match(/^\/api\/projects\/([^/]+)\/cuts\/([^/]+)\/video$/);
      if (method === 'GET' && videoMatch) {
        const slug = assertSlugParam(videoMatch[1], res);
        if (!slug) return;
        const cutDir = resolveCutDirParam(slug, decodeURIComponent(videoMatch[2]), res);
        if (!cutDir) return;
        streamFileWithRange(req, res, path.join(cutDir, 'cut.mp4'), 'video/mp4');
        return;
      }

      const posterMatch = p.match(/^\/api\/projects\/([^/]+)\/cuts\/([^/]+)\/poster$/);
      if (method === 'GET' && posterMatch) {
        const slug = assertSlugParam(posterMatch[1], res);
        if (!slug) return;
        const cutDir = resolveCutDirParam(slug, decodeURIComponent(posterMatch[2]), res);
        if (!cutDir) return;
        streamFileWithRange(req, res, path.join(cutDir, 'poster.png'), 'image/png');
        return;
      }

      const notesMatch = p.match(/^\/api\/projects\/([^/]+)\/notes$/);
      if (notesMatch && method === 'GET') {
        const slug = assertSlugParam(notesMatch[1], res);
        if (!slug) return;
        const dir = getProjectDir(slug);
        if (!fs.existsSync(dir)) {
          sendJson(res, 404, { error: `Project ${slug} not found` });
          return;
        }
        sendJson(res, 200, { ok: true, notes: loadNotes(dir) });
        return;
      }

      if (notesMatch && method === 'POST') {
        const slug = assertSlugParam(notesMatch[1], res);
        if (!slug) return;
        const dir = getProjectDir(slug);
        if (!fs.existsSync(dir)) {
          sendJson(res, 404, { error: `Project ${slug} not found` });
          return;
        }
        const body = CreateNoteBodySchema.parse(await readJsonBody(req));
        let resolvedHash: string;
        try {
          resolvedHash = resolveCutHash(dir, body.cutHash);
        } catch {
          sendJson(res, 404, { error: `Cut ${body.cutHash} not found` });
          return;
        }
        const mp4Path = path.join(getCutDir(dir, resolvedHash), 'cut.mp4');
        if (!fs.existsSync(mp4Path)) {
          sendJson(res, 404, { error: `Cut MP4 not found for hash ${resolvedHash}` });
          return;
        }

        const probe = await probeMedia(mp4Path);
        const fps = probe.fps || 24;

        const noteId = `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const notesImgDir = path.join(dir, '.montage', 'notes');
        fs.mkdirSync(notesImgDir, { recursive: true });
        const rawFramePath = path.join(notesImgDir, `${noteId}_raw.png`);
        const fullFramePath = path.join(notesImgDir, `${noteId}_full.png`);
        const cropFramePath = path.join(notesImgDir, `${noteId}_crop.png`);

        await extractExactFramePng(mp4Path, body.frame, fps, rawFramePath);
        await extractCroppedRegionPng(rawFramePath, body.bbox, cropFramePath, 0.15);
        await drawAnnotationOnFramePng(rawFramePath, body.bbox, body.shape, fullFramePath);
        fs.rmSync(rawFramePath, { force: true });

        const note: Note = NoteSchema.parse({
          id: noteId,
          cutHash: resolvedHash,
          timestampSec: body.timestampSec,
          frame: body.frame,
          shape: body.shape,
          bbox: body.bbox,
          text: body.text,
          status: 'open',
          fullFramePath,
          cropFramePath,
          createdAt: new Date().toISOString(),
        });

        const existing = loadNotes(dir);
        existing.unshift(note);
        saveNotes(dir, existing);

        broadcastEvent({
          type: 'note_created',
          projectSlug: slug,
          timestamp: note.createdAt,
          cutHash: resolvedHash,
          message: body.text,
        });

        sendJson(res, 201, { ok: true, note });
        return;
      }

      const notePatchMatch = p.match(/^\/api\/projects\/([^/]+)\/notes\/([^/]+)$/);
      if (notePatchMatch && method === 'PATCH') {
        const slug = assertSlugParam(notePatchMatch[1], res);
        if (!slug) return;
        const noteId = decodeURIComponent(notePatchMatch[2]);
        if (!NOTE_ID_RE.test(noteId)) {
          sendJson(res, 400, { error: 'Invalid note ID' });
          return;
        }
        const dir = getProjectDir(slug);
        const body = PatchNoteBodySchema.parse(await readJsonBody(req));
        const notes = loadNotes(dir);
        const found = notes.find((n) => n.id === noteId);
        if (!found) {
          sendJson(res, 404, { error: `Note ${noteId} not found` });
          return;
        }
        found.status = body.status;
        if (body.status === 'resolved') {
          found.resolvedAt = new Date().toISOString();
          if (body.resolvedInCutHash) found.resolvedInCutHash = body.resolvedInCutHash;
        } else {
          delete found.resolvedAt;
          delete found.resolvedInCutHash;
        }
        saveNotes(dir, notes);
        sendJson(res, 200, { ok: true, note: found });
        return;
      }

      const noteImgMatch = p.match(/^\/api\/projects\/([^/]+)\/notes\/([^/]+)\/image\/(full|crop)$/);
      if (noteImgMatch && method === 'GET') {
        const slug = assertSlugParam(noteImgMatch[1], res);
        if (!slug) return;
        const noteId = decodeURIComponent(noteImgMatch[2]);
        if (!NOTE_ID_RE.test(noteId)) {
          sendJson(res, 400, { error: 'Invalid note ID' });
          return;
        }
        const kind = noteImgMatch[3];
        const dir = getProjectDir(slug);
        const notes = loadNotes(dir);
        const found = notes.find((n) => n.id === noteId);
        if (!found) {
          sendJson(res, 404, { error: `Note ${noteId} not found` });
          return;
        }
        const imgPath = kind === 'crop' ? found.cropFramePath : found.fullFramePath;
        streamFileWithRange(req, res, imgPath, 'image/png');
        return;
      }

      if (p.startsWith('/api/')) {
        sendJson(res, 404, { error: `Unknown API route: ${p}` });
        return;
      }

      serveStatic(p, res);
    } catch (err: any) {
      const status = err?.name === 'ZodError' ? 400 : 500;
      sendJson(res, status, { error: err?.message || String(err) });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, host, () => resolve());
  });

  console.log(`[local-montage] Review Studio listening at http://${host}:${port}`);

  return {
    server,
    close: async () => {
      clearInterval(pollTimer);
      renderEventBus.off('event', broadcastEvent);
      for (const c of sseClients) {
        c.end();
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number.parseInt(process.env.STUDIO_PORT || '4320', 10);
  startStudioServer(port, '127.0.0.1').catch((err) => {
    console.error('[local-montage] Studio startup error:', err);
    process.exit(1);
  });
}
