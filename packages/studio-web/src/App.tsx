import { Board } from './Board.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface ProjectConfig {
  slug: string;
  title: string;
  width: number;
  height: number;
  fps: number;
  aspect: string;
}

interface CutManifest {
  hash: string;
  branch: string;
  message: string;
  mode: 'animatic' | 'draft' | 'final';
  timestamp: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  cachedShots: string[];
  renderedShots: string[];
}

interface CutEntry {
  hash: string;
  message: string;
  timestamp: string;
  hasCutArtifact: boolean;
  manifest: CutManifest | null;
}

interface NoteItem {
  id: string;
  cutHash: string;
  timestampSec: number;
  frame: number;
  shape: 'rect' | 'ellipse';
  bbox: { x: number; y: number; w: number; h: number };
  text: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

interface LiveEvent {
  type: string;
  projectSlug?: string;
  timestamp: string;
  stage?: string;
  shotId?: string;
  cacheStatus?: 'hit' | 'miss';
  elapsedMs?: number;
  message?: string;
  cutHash?: string;
}

function formatTimecode(sec: number, fps: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const remSec = Math.floor(safe % 60);
  const frames = Math.floor((safe - Math.floor(safe)) * fps + 1e-4) % Math.max(1, fps);
  return `${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}.${String(frames).padStart(2, '0')}`;
}

export default function App() {
  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const [activeSlug, setActiveSlug] = useState<string>('');
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string>('main');
  const [cuts, setCuts] = useState<CutEntry[]>([]);
  const [activeHash, setActiveHash] = useState<string>('');
  const [compareHash, setCompareHash] = useState<string>('');
  const [mode, setMode] = useState<'player' | 'diff'>('player');
  const [wipePercent, setWipePercent] = useState<number>(50);

  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [liveEvents, setLiveEvents] = useState<LiveEvent[]>([]);
  const [errorBanner, setErrorBanner] = useState<string>('');

  const [point,setPoint] = useState<{x:number,y:number,time:number}>();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const diffARef = useRef<HTMLVideoElement | null>(null);
  const diffBRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const [annotating, setAnnotating] = useState(false);
  const [drawShape, setDrawShape] = useState<'rect' | 'ellipse'>('rect');
  const [drawing, setDrawing] = useState(false);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftBox, setDraftBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [noteText, setNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const activeProject = useMemo(
    () => projects.find((p) => p.slug === activeSlug) || null,
    [projects, activeSlug],
  );
  const renderedCuts = useMemo(() => cuts.filter((c) => c.hasCutArtifact && c.manifest), [cuts]);
  const activeCut = useMemo(
    () => renderedCuts.find((c) => c.hash === activeHash) || renderedCuts[0] || null,
    [renderedCuts, activeHash],
  );
  const fps = activeCut?.manifest?.fps || activeProject?.fps || 24;

  const refreshProjects = useCallback(async () => {
    const res = await fetch('/api/projects');
    const data = await res.json();
    const list: ProjectConfig[] = data.projects || [];
    setProjects(list);

    const params = new URLSearchParams(window.location.search);
    const urlProj = params.get('project');
    const urlCut = params.get('cut');

    if (urlProj && list.some((p) => p.slug === urlProj)) {
      setActiveSlug(urlProj);
      if (urlCut) setActiveHash(urlCut);
    } else if (!activeSlug && list.length > 0) {
      setActiveSlug(list[0].slug);
    }
  }, [activeSlug]);

  const refreshProjectData = useCallback(async (slug: string) => {
    if (!slug) return;
    const [cutsRes, notesRes] = await Promise.all([
      fetch(`/api/projects/${encodeURIComponent(slug)}/cuts`),
      fetch(`/api/projects/${encodeURIComponent(slug)}/notes`),
    ]);
    const cutsData = await cutsRes.json();
    const notesData = await notesRes.json();

    const list: CutEntry[] = cutsData.cuts || [];
    setBranches(cutsData.branches || ['main']);
    setCurrentBranch(cutsData.currentBranch || 'main');
    setCuts(list);
    setNotes(notesData.notes || []);

    const artifacts = list.filter((c) => c.hasCutArtifact);
    if (artifacts.length > 0) {
      setActiveHash((prev) => (prev && artifacts.some((a) => a.hash === prev) ? prev : artifacts[0].hash));
      setCompareHash((prev) =>
        prev && artifacts.some((a) => a.hash === prev)
          ? prev
          : artifacts.length > 1
            ? artifacts[1].hash
            : artifacts[0].hash,
      );
    }
  }, []);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  useEffect(() => {
    if (activeSlug) void refreshProjectData(activeSlug);
  }, [activeSlug, refreshProjectData]);

  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (msg) => {
      try {
        const ev: LiveEvent = JSON.parse(msg.data);
        setLiveEvents((prev) => [ev, ...prev].slice(0, 30));
        if ((ev.type === 'cut_done' || ev.type === 'note_created') && ev.projectSlug === activeSlug) {
          void refreshProjectData(activeSlug);
        }
      } catch {
        // ignore
      }
    };
    return () => es.close();
  }, [activeSlug, refreshProjectData]);

  const seekTo = useCallback(
    (t: number) => {
      const clamped = Math.max(0, Math.min(duration || 9999, t));
      setCurrentTime(clamped);
      if (mode === 'player' && videoRef.current) {
        videoRef.current.currentTime = clamped;
      } else {
        if (diffARef.current) diffARef.current.currentTime = clamped;
        if (diffBRef.current) diffBRef.current.currentTime = clamped;
      }
    },
    [duration, mode],
  );

  // Keep Wipe Diff videos synced on mode switch
  useEffect(() => {
    if (mode === 'diff') {
      setIsPlaying(false);
      if (diffARef.current) {
        diffARef.current.pause();
        diffARef.current.currentTime = currentTime;
      }
      if (diffBRef.current) {
        diffBRef.current.pause();
        diffBRef.current.currentTime = currentTime;
      }
    }
  }, [mode, activeHash, compareHash]);

  const togglePlay = useCallback(() => {
    if (annotating) return;
    if (mode === 'player' && videoRef.current) {
      if (videoRef.current.paused) {
        void videoRef.current.play();
        setIsPlaying(true);
      } else {
        videoRef.current.pause();
        setIsPlaying(false);
      }
    } else if (mode === 'diff' && diffARef.current && diffBRef.current) {
      if (diffARef.current.paused) {
        diffBRef.current.currentTime = diffARef.current.currentTime;
        void diffARef.current.play();
        void diffBRef.current.play();
        setIsPlaying(true);
      } else {
        diffARef.current.pause();
        diffBRef.current.pause();
        setIsPlaying(false);
      }
    }
  }, [annotating, mode]);

  const stepFrame = useCallback(
    (delta: number) => {
      if (mode === 'player' && videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
        setIsPlaying(false);
      }
      if (mode === 'diff') {
        if (diffARef.current && !diffARef.current.paused) diffARef.current.pause();
        if (diffBRef.current && !diffBRef.current.paused) diffBRef.current.pause();
        setIsPlaying(false);
      }
      seekTo(currentTime + delta / fps);
    },
    [currentTime, fps, mode, seekTo],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        stepFrame(1);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        stepFrame(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, stepFrame]);

  // Existing open notes at current timestamp for overlay rendering
  const visibleNotes = useMemo(
    () =>
      notes.filter(
        (n) =>
          n.status === 'open' &&
          (!activeCut || n.cutHash === activeCut.hash) &&
          Math.abs(n.timestampSec - currentTime) < 1.5 / Math.max(1, fps),
      ),
    [notes, activeCut, currentTime, fps],
  );

  // Draw active draft box + paused note boxes on canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const drawBox = (
      box: { x: number; y: number; w: number; h: number },
      shape: 'rect' | 'ellipse',
      stroke: string,
      fill: string,
    ) => {
      const x = box.x * canvas.width;
      const y = box.y * canvas.height;
      const w = box.w * canvas.width;
      const h = box.h * canvas.height;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 3;
      ctx.fillStyle = fill;
      if (shape === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
      }
    };

    for (const vn of visibleNotes) {
      drawBox(vn.bbox, vn.shape, '#38bdf8', 'rgba(56, 189, 248, 0.12)');
    }
    if (draftBox) {
      drawBox(draftBox, drawShape, '#f59e0b', 'rgba(245, 158, 11, 0.16)');
    }
  }, [draftBox, drawShape, visibleNotes, annotating]);

  const startAnnotation = () => {
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
      setIsPlaying(false);
    }
    setErrorBanner('');
    setAnnotating(true);
    setDraftBox(null);
    setNoteText('');
  };

  const onCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!annotating || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    setDrawing(true);
    setDragStart({ x: nx, y: ny });
    setDraftBox({ x: nx, y: ny, w: 0.01, h: 0.01 });
  };

  const onCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!drawing || !dragStart || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDraftBox({
      x: Math.min(dragStart.x, nx),
      y: Math.min(dragStart.y, ny),
      w: Math.max(0.02, Math.abs(nx - dragStart.x)),
      h: Math.max(0.02, Math.abs(ny - dragStart.y)),
    });
  };

  const onCanvasMouseUp = () => {
    setDrawing(false);
  };

  const saveNote = async () => {
    if (!activeSlug || !activeCut || !draftBox || !noteText.trim()) return;
    setSavingNote(true);
    setErrorBanner('');
    try {
      const frame = Math.floor(currentTime * fps + 1e-4);
      const res = await fetch(`/api/projects/${encodeURIComponent(activeSlug)}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cutHash: activeCut.hash,
          timestampSec: Number(currentTime.toFixed(4)),
          frame,
          shape: drawShape,
          bbox: draftBox,
          text: noteText.trim(),
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        setErrorBanner(errBody.error || `Failed to save note (HTTP ${res.status})`);
        return;
      }
      setAnnotating(false);
      setDraftBox(null);
      setNoteText('');
      await refreshProjectData(activeSlug);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Network error while saving note');
    } finally {
      setSavingNote(false);
    }
  };

  const toggleResolveNote = async (n: NoteItem) => {
    if (!activeSlug) return;
    await fetch(`/api/projects/${encodeURIComponent(activeSlug)}/notes/${encodeURIComponent(n.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: n.status === 'open' ? 'resolved' : 'open',
        resolvedInCutHash: activeCut?.hash,
      }),
    });
    await refreshProjectData(activeSlug);
  };

  const switchBranch = async (branch: string) => {
    if (!activeSlug || !branch || branch === currentBranch) return;
    const res = await fetch(`/api/projects/${encodeURIComponent(activeSlug)}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch, createIfMissing: false }),
    });
    if (res.ok) {
      await refreshProjectData(activeSlug);
    }
  };

  const currentFrame = Math.floor(currentTime * fps + 1e-4);

  return (
    <div className="flex h-screen w-screen flex-col bg-[#090b10] text-zinc-100 overflow-hidden">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 bg-[#0e1118] px-4">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded bg-indigo-600 text-xs font-bold">LM</span>
          <span className="font-semibold tracking-tight text-sm">local-montage Review Studio</span>
          {activeProject && (
            <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
              {activeProject.width}×{activeProject.height} · {fps} fps · {currentBranch}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setMode('player')}
            className={`rounded px-3 py-1 text-xs font-medium transition ${
              mode === 'player' ? 'bg-indigo-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
            }`}
          >
            Player
          </button>
          <button
            onClick={() => setMode('diff')}
            disabled={renderedCuts.length < 1}
            className={`rounded px-3 py-1 text-xs font-medium transition ${
              mode === 'diff' ? 'bg-indigo-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
            }`}
          >
            Wipe Diff
          </button>
          {mode === 'player' && activeCut && (
            <button
              onClick={() => (annotating ? setAnnotating(false) : startAnnotation())}
              className={`rounded px-3 py-1 text-xs font-medium transition ${
                annotating ? 'bg-amber-500 text-black' : 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
              }`}
            >
              {annotating ? 'Cancel Annotation' : 'Annotate Frame'}
            </button>
          )}
        </div>
      </header>

      {errorBanner && (
        <div className="flex items-center justify-between bg-red-950/80 border-b border-red-500/40 px-4 py-1.5 text-xs text-red-200">
          <span>{errorBanner}</span>
          <button onClick={() => setErrorBanner('')} className="text-red-300 hover:text-white">Dismiss</button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Left Sidebar: Projects, Branches & Git Cut History */}
        <aside className="flex w-76 shrink-0 flex-col border-r border-zinc-800/80 bg-[#0d1017]">
          <div className="border-b border-zinc-800/80 p-3 space-y-2">
            <div>
              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Project
              </label>
              <select
                value={activeSlug}
                onChange={(e) => setActiveSlug(e.target.value)}
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100"
              >
                {projects.length === 0 && <option value="">No projects yet</option>}
                {projects.map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.title} ({p.slug})
                  </option>
                ))}
              </select>
            </div>
            {branches.length > 0 && (
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Branch
                </label>
                <select
                  value={currentBranch}
                  onChange={(e) => void switchBranch(e.target.value)}
                  className="w-full rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs font-mono text-indigo-300"
                >
                  {branches.map((b) => (
                    <option key={b} value={b}>{b}</option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Git Cut History ({renderedCuts.length})
            </div>
            {renderedCuts.length === 0 && (
              <p className="text-xs text-zinc-500">Run cut via MCP to create the first commit.</p>
            )}
            {renderedCuts.map((c) => {
              const selected = activeCut?.hash === c.hash;
              const hits = c.manifest?.cachedShots?.length || 0;
              const renders = c.manifest?.renderedShots?.length || 0;
              return (
                <button
                  key={c.hash}
                  onClick={() => setActiveHash(c.hash)}
                  className={`w-full rounded-lg border p-2 text-left transition ${
                    selected
                      ? 'border-indigo-500 bg-indigo-950/30'
                      : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex gap-2">
                    <img
                      src={`/api/projects/${encodeURIComponent(activeSlug)}/cuts/${encodeURIComponent(c.hash)}/poster`}
                      alt={c.hash}
                      className="h-11 w-16 shrink-0 rounded border border-zinc-800 bg-black object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono text-xs text-indigo-300">{c.hash}</span>
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-300">
                          {c.manifest?.mode}
                        </span>
                      </div>
                      <div className="mt-0.5 line-clamp-1 text-xs font-medium text-zinc-100">{c.message}</div>
                      <div className="mt-0.5 flex items-center justify-between text-[10px] text-zinc-400">
                        <span>{c.manifest?.durationSec.toFixed(2)}s</span>
                        <span>{hits} hit · {renders} ren</span>
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </aside>

        {/* Center Video / Annotation / Wipe Diff Stage */}
        <main className="flex min-w-0 flex-1 flex-col bg-[#07090d]">
          {mode === 'diff' && activeCut && (
            <div className="flex items-center gap-3 border-b border-zinc-800 bg-[#0d1017] px-4 py-2 text-xs">
              <span>Cut A (Left):</span>
              <select
                value={activeHash}
                onChange={(e) => setActiveHash(e.target.value)}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono"
              >
                {renderedCuts.map((c) => (
                  <option key={c.hash} value={c.hash}>
                    {c.hash} — {c.message}
                  </option>
                ))}
              </select>
              <span>Cut B (Right):</span>
              <select
                value={compareHash}
                onChange={(e) => setCompareHash(e.target.value)}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono"
              >
                {renderedCuts.map((c) => (
                  <option key={c.hash} value={c.hash}>
                    {c.hash} — {c.message}
                  </option>
                ))}
              </select>
              <span className="ml-auto text-zinc-400">Wipe: {wipePercent}%</span>
            </div>
          )}

          <div className="relative flex min-h-0 flex-1 items-center justify-center p-4">
            {!activeCut ? (
              <div className="text-center text-sm text-zinc-500">
                Select or render a cut to begin frame-accurate review.
              </div>
            ) : mode === 'player' ? (
              <div className="relative flex max-h-full max-w-full items-center justify-center">
                <video
                  ref={videoRef}
                  key={`${activeSlug}-${activeCut.hash}`}
                  src={`/api/projects/${encodeURIComponent(activeSlug)}/cuts/${encodeURIComponent(activeCut.hash)}/video`}
                  className="max-h-[70vh] max-w-full rounded-lg border border-zinc-800 bg-black shadow-2xl"
                  onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                  onEnded={() => setIsPlaying(false)}
                  onClick={event=>{
                    if (!event.shiftKey) return togglePlay();
                    const rect=event.currentTarget.getBoundingClientRect();
                    event.currentTarget.pause();
                    setPoint({x:(event.clientX-rect.left)/rect.width,y:(event.clientY-rect.top)/rect.height,time:event.currentTarget.currentTime});
                  }}
                />
                {(annotating || (!isPlaying && visibleNotes.length > 0)) && (
                  <canvas
                    ref={canvasRef}
                    width={activeCut.manifest?.width || 960}
                    height={activeCut.manifest?.height || 540}
                    onMouseDown={onCanvasMouseDown}
                    onMouseMove={onCanvasMouseMove}
                    onMouseUp={onCanvasMouseUp}
                    className={`absolute inset-0 h-full w-full rounded-lg ${
                      annotating ? 'cursor-crosshair' : 'pointer-events-none'
                    }`}
                  />
                )}
              </div>
            ) : (
              <div className="relative max-h-[70vh] max-w-full overflow-hidden rounded-lg border border-zinc-800 bg-black">
                <video
                  ref={diffARef}
                  src={`/api/projects/${encodeURIComponent(activeSlug)}/cuts/${encodeURIComponent(activeCut.hash)}/video`}
                  className="max-h-[70vh] max-w-full block"
                  onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                  onTimeUpdate={(e) => {
                    const t = e.currentTarget.currentTime;
                    setCurrentTime(t);
                    if (diffBRef.current && Math.abs(diffBRef.current.currentTime - t) > 0.08) {
                      diffBRef.current.currentTime = t;
                    }
                  }}
                  onEnded={() => {
                    diffBRef.current?.pause();
                    setIsPlaying(false);
                  }}
                  muted
                />
                {compareHash && (
                  <video
                    ref={diffBRef}
                    src={`/api/projects/${encodeURIComponent(activeSlug)}/cuts/${encodeURIComponent(compareHash)}/video`}
                    className="absolute inset-0 h-full w-full object-contain"
                    style={{ clipPath: `inset(0 0 0 ${wipePercent}%)` }}
                    muted
                  />
                )}
                <div
                  className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-amber-400 shadow"
                  style={{ left: `${wipePercent}%` }}
                />
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={wipePercent}
                  onChange={(e) => setWipePercent(Number(e.target.value))}
                  className="absolute inset-x-0 bottom-3 mx-auto w-1/2 accent-amber-400"
                />
              </div>
            )}
          </div>

          {annotating && (
            <div className="flex items-center gap-3 border-t border-amber-500/30 bg-amber-950/20 px-4 py-2.5">
              <span className="text-xs font-medium text-amber-300">Draw region on frame {currentFrame}:</span>
              <select
                value={drawShape}
                onChange={(e) => setDrawShape(e.target.value as 'rect' | 'ellipse')}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs"
              >
                <option value="rect">Rectangle</option>
                <option value="ellipse">Ellipse</option>
              </select>
              <input
                type="text"
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="Describe what to fix in this region..."
                className="flex-1 rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-white"
              />
              <button
                onClick={saveNote}
                disabled={savingNote || !draftBox || !noteText.trim()}
                className="rounded bg-amber-500 px-3 py-1 text-xs font-semibold text-black disabled:opacity-40"
              >
                {savingNote ? 'Saving...' : 'Save Note'}
              </button>
            </div>
          )}

          <div className="border-t border-zinc-800/80 bg-[#0e1118] px-4 py-3">
            <div className="relative mb-2 flex items-center">
              <input
                type="range"
                min={0}
                max={Math.max(0.1, duration)}
                step={1 / fps}
                value={currentTime}
                onChange={(e) => seekTo(Number(e.target.value))}
                className="w-full accent-indigo-500"
              />
              {duration > 0 &&
                notes.map((n) => (
                  <button
                    key={n.id}
                    title={`${n.text} (${n.timestampSec.toFixed(2)}s)`}
                    onClick={() => seekTo(n.timestampSec)}
                    style={{ left: `${Math.min(99, Math.max(1, (n.timestampSec / duration) * 100))}%` }}
                    className={`absolute -top-1.5 h-3 w-2 -translate-x-1/2 rounded-sm ${
                      n.status === 'open' ? 'bg-amber-400' : 'bg-emerald-500/70'
                    }`}
                  />
                ))}
            </div>
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <button
                  onClick={togglePlay}
                  className="rounded bg-zinc-800 px-3 py-1 font-medium hover:bg-zinc-700"
                >
                  {isPlaying ? 'Pause' : 'Play'}
                </button>
                <button
                  onClick={() => stepFrame(-1)}
                  className="rounded bg-zinc-800 px-2 py-1 font-mono hover:bg-zinc-700"
                >
                  -1f
                </button>
                <button
                  onClick={() => stepFrame(1)}
                  className="rounded bg-zinc-800 px-2 py-1 font-mono hover:bg-zinc-700"
                >
                  +1f
                </button>
              </div>
              <div className="font-mono text-zinc-300">
                {formatTimecode(currentTime, fps)} / {formatTimecode(duration, fps)} · Frame {currentFrame}
              </div>
            </div>
          </div>
        </main>

        <aside className="flex w-80 shrink-0 flex-col border-l border-zinc-800/80 bg-[#0d1017]">
          <div className="flex-1 overflow-y-auto border-b border-zinc-800/80 p-3 space-y-2.5">
            {activeCut && <Board key={activeSlug+activeCut.hash} url={"/api/projects/"+activeSlug+"/cuts/"+activeCut.hash+"/board"} point={point} fps={fps} seek={seekTo}/>}
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Frame Notes ({notes.filter((n) => n.status === 'open').length} open)
              </span>
            </div>
            {notes.length === 0 && (
              <p className="text-xs text-zinc-500">Click Annotate Frame to circle an area and leave feedback.</p>
            )}
            {notes.map((n) => (
              <div
                key={n.id}
                className={`rounded-lg border p-2.5 space-y-2 ${
                  n.status === 'open' ? 'border-amber-500/40 bg-zinc-900/70' : 'border-zinc-800 bg-zinc-900/30 opacity-70'
                }`}
              >
                <div className="flex items-center justify-between text-[11px]">
                  <button
                    onClick={() => seekTo(n.timestampSec)}
                    className="font-mono text-amber-300 hover:underline"
                  >
                    f{n.frame} · {n.timestampSec.toFixed(2)}s
                  </button>
                  <button
                    onClick={() => void toggleResolveNote(n)}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      n.status === 'open'
                        ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                        : 'bg-zinc-800 text-zinc-400'
                    }`}
                  >
                    {n.status === 'open' ? 'Resolve' : 'Reopen'}
                  </button>
                </div>
                <img
                  src={`/api/projects/${encodeURIComponent(activeSlug)}/notes/${encodeURIComponent(n.id)}/image/crop`}
                  alt={n.text}
                  className="max-h-28 w-full rounded border border-zinc-800 object-contain bg-black cursor-pointer"
                  onClick={() => seekTo(n.timestampSec)}
                />
                <p className="text-xs text-zinc-200">{n.text}</p>
              </div>
            ))}
          </div>

          <div className="h-56 overflow-y-auto p-3 space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Live Render Feed (SSE)
            </div>
            {liveEvents.length === 0 && (
              <p className="text-xs text-zinc-500">Waiting for render events...</p>
            )}
            {liveEvents.map((ev, idx) => (
              <div key={idx} className="flex items-center justify-between gap-2 rounded bg-zinc-900/70 px-2 py-1 text-[11px]">
                <span className="truncate font-mono text-zinc-300">
                  {ev.type} {ev.shotId ? `(${ev.shotId})` : ''}
                </span>
                {ev.cacheStatus && (
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 text-[9px] font-bold uppercase ${
                      ev.cacheStatus === 'hit' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-indigo-500/20 text-indigo-300'
                    }`}
                  >
                    {ev.cacheStatus === 'hit' ? 'CACHE HIT' : 'RENDER'}
                  </span>
                )}
                {ev.elapsedMs !== undefined && (
                  <span className="shrink-0 font-mono text-zinc-500">{ev.elapsedMs}ms</span>
                )}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
