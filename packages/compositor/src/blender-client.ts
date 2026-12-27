import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  REPO_ROOT,
  buildAugmentedEnv,
  getBlenderWorkerUrl,
  resolveBlenderBin,
  type BlenderWorkerHealth,
} from '@local-montage/shared';

export class BlenderWorkerError extends Error {
  status: number;
  details: any;

  constructor(message: string, status: number, details: any) {
    super(message);
    this.name = 'BlenderWorkerError';
    this.status = status;
    this.details = details;
  }
}

export interface WorkerHealthExtended extends BlenderWorkerHealth {
  busy?: boolean;
  active_job_id?: string | null;
}

export class BlenderClient {
  private baseUrl: string;
  private spawnedProc: ChildProcess | null = null;
  private spawnPromise: Promise<void> | null = null;
  private authToken: string | null = null;
  private queueTail: Promise<void> = Promise.resolve();
  private exitHookRegistered = false;

  constructor(baseUrl: string = getBlenderWorkerUrl(), authToken?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authToken = authToken || null;
  }

  private registerExitHook() {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.on('exit', () => {
      if (this.spawnedProc && !this.spawnedProc.killed && this.spawnedProc.exitCode === null) {
        try {
          this.spawnedProc.kill();
        } catch {
          // ignore
        }
      }
    });
  }

  /** Token file shared by every process that talks to the worker on this port. */
  private tokenFilePath(): string {
    const port = new URL(this.baseUrl).port || '4322';
    return path.join(os.tmpdir(), `local-montage-worker-${port}.token`);
  }

  /** Load the token of an already-running worker. Returns true if the token changed. */
  private syncTokenFromFile(): boolean {
    try {
      const tok = fs.readFileSync(this.tokenFilePath(), 'utf8').trim();
      if (tok && tok !== this.authToken) {
        this.authToken = tok;
        return true;
      }
    } catch {
      // no token file: worker was started without one, or by an older build
    }
    return false;
  }

  /** fetch with auth; on 401 re-reads the shared token file once and retries. */
  private async authedFetch(
    url: string,
    init: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const { headers, ...rest } = init;
    let res = await fetch(url, { ...rest, headers: this.authHeaders(headers || {}) });
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      if (this.syncTokenFromFile()) {
        res = await fetch(url, { ...rest, headers: this.authHeaders(headers || {}) });
        if (res.status !== 401) return res;
        await res.body?.cancel().catch(() => {});
      }
      throw new BlenderWorkerError(
        `Blender worker at ${this.baseUrl} rejected this process (401). It was started by another process and no matching token was found at ${this.tokenFilePath()}. Stop that Blender worker and retry.`,
        401,
        { ok: false, error: 'Unauthorized' },
      );
    }
    return res;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { Connection: 'close', ...extra };
    if (this.authToken) h.Authorization = `Bearer ${this.authToken}`;
    return h;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queueTail.then(fn, fn);
    this.queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async health(timeoutMs = 2000): Promise<WorkerHealthExtended | null> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(`${this.baseUrl}/health`, {
        headers: { Connection: 'close' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      return (await res.json()) as WorkerHealthExtended;
    } catch {
      return null;
    }
  }

  async ensureRunning(): Promise<WorkerHealthExtended> {
    const existing = await this.health(1500);
    if (existing?.ok) {
      // A worker we did not spawn (another MCP process, or one that outlived a restart): adopt its token
      if (!this.spawnedProc || this.spawnedProc.exitCode !== null) this.syncTokenFromFile();
      return existing;
    }

    // Never kill a spawned process that is alive unless it has exited
    if (!this.spawnPromise) {
      this.spawnPromise = this._spawnWorker().finally(() => {
        this.spawnPromise = null;
      });
    }
    await this.spawnPromise;

    const ready = await this.health(3000);
    if (!ready?.ok) {
      throw new Error(`Blender worker failed health check at ${this.baseUrl}`);
    }
    return ready;
  }

  private async _spawnWorker(): Promise<void> {
    const blenderBin = resolveBlenderBin();
    if (!blenderBin) {
      throw new Error('Blender binary not found. Set BLENDER_BIN in .env or install Blender 5.3.');
    }

    const workerPy = path.join(REPO_ROOT, 'packages', 'blender-worker', 'worker.py');
    if (!fs.existsSync(workerPy)) {
      throw new Error(`Blender worker script missing: ${workerPy}`);
    }

    const port = new URL(this.baseUrl).port || '4322';
    const host = new URL(this.baseUrl).hostname || '127.0.0.1';

    if (this.spawnedProc && this.spawnedProc.exitCode === null && !this.spawnedProc.killed) {
      // Check health once more before tearing down an already running child
      const h = await this.health(1200);
      if (h?.ok) return;
      try {
        this.spawnedProc.kill();
      } catch {
        // ignore
      }
    }

    this.registerExitHook();
    // Fresh token per spawn, published for other local processes of this user
    this.authToken = crypto.randomBytes(24).toString('hex');
    try {
      fs.writeFileSync(this.tokenFilePath(), this.authToken, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // non-fatal: only this process will be able to use the worker
    }

    const proc = spawn(
      blenderBin,
      [
        '--background',
        '--factory-startup',
        '--python',
        workerPy,
        '--',
        '--host',
        host,
        '--port',
        port,
        '--token',
        this.authToken,
      ],
      {
        cwd: REPO_ROOT,
        env: buildAugmentedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    this.spawnedProc = proc;

    let recentLogs = '';
    proc.stdout?.on('data', (chunk) => {
      recentLogs = (recentLogs + chunk.toString()).slice(-4000);
    });
    proc.stderr?.on('data', (chunk) => {
      recentLogs = (recentLogs + chunk.toString()).slice(-4000);
    });

    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        throw new Error(`Blender worker exited early (code ${proc.exitCode}). Logs:\n${recentLogs}`);
      }
      const h = await this.health(1200);
      if (h?.ok) return;
      await new Promise((r) => setTimeout(r, 350));
    }

    throw new Error(`Timed out starting Blender worker at ${this.baseUrl}. Logs:\n${recentLogs}`);
  }

  async post<T = any>(route: string, body: Record<string, any> = {}, timeoutMs = 600000): Promise<T> {
    return this.enqueue(async () => {
      await this.ensureRunning();

      const doFetch = async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await this.authedFetch(`${this.baseUrl}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          const data: any = await res.json();
          if (!res.ok || data?.ok === false) {
            throw new BlenderWorkerError(
              data?.message || data?.error || `Blender worker HTTP ${res.status}`,
              res.status,
              data,
            );
          }
          return data as T;
        } finally {
          clearTimeout(timer);
        }
      };

      try {
        return await doFetch();
      } catch (err: any) {
        if (err instanceof BlenderWorkerError) throw err;
        const h = await this.health(1500);
        if (!h?.ok && (!this.spawnedProc || this.spawnedProc.exitCode !== null)) {
          await this.ensureRunning();
          return await doFetch();
        }
        throw err;
      }
    });
  }

  async run(params: {
    scriptPath?: string;
    source?: string;
    shotId?: string;
    projectDir?: string;
    clean?: boolean;
    width?: number;
    height?: number;
    fps?: number;
    params?: Record<string, any>;
  }) {
    return this.post('/run', {
      script_path: params.scriptPath,
      source: params.source,
      shot_id: params.shotId,
      project_dir: params.projectDir,
      clean: params.clean ?? false,
      width: params.width,
      height: params.height,
      fps: params.fps,
      params: params.params,
    });
  }

  async describe(params: {
    params?:Record<string,unknown>;
    scriptPath?: string;
    source?: string;
    shotId?: string;
    projectDir?: string;
    clean?: boolean;
    frame?: number;
    width?: number;
    height?: number;
    fps?: number;
  }) {
    return this.post('/describe', {
      params: params.params,
      script_path: params.scriptPath,
      source: params.source,
      shot_id: params.shotId,
      project_dir: params.projectDir,
      clean: params.clean ?? false,
      frame: params.frame,
      width: params.width,
      height: params.height,
      fps: params.fps,
    });
  }

  async astDeps(scriptPath: string, projectDir: string): Promise<string[]> {
    return (await this.dependencyGraph(scriptPath,projectDir)).files;
  }
  async dependencyGraph(scriptPath:string,projectDir:string){
    const res = await this.post<{ ok: true; files: string[]; helpers?:string[]|null }>('/ast_deps', {
      script_path: scriptPath,
      project_dir: projectDir,
    });
    return res;
  }

  async still(params: {
    params?:Record<string,unknown>;
    scriptPath?: string;
    source?: string;
    shotId?: string;
    projectDir?: string;
    clean?: boolean;
    frames?: number[];
    quality?: 'animatic' | 'draft' | 'final';
    engine?: string;
    width?: number;
    height?: number;
    fps?: number;
    samples?: number;
    outputDir?: string;
    transparent?: boolean;
  }) {
    return this.post<{
      ok: true;
      paths: string[];
      render_profile: any;
      elapsed_ms: number;
    }>('/still', {
      params: params.params,
      script_path: params.scriptPath,
      source: params.source,
      shot_id: params.shotId,
      project_dir: params.projectDir,
      clean: params.clean ?? false,
      frames: params.frames,
      quality: params.quality ?? 'draft',
      engine: params.engine,
      width: params.width,
      height: params.height,
      fps: params.fps,
      samples: params.samples,
      output_dir: params.outputDir,
      transparent: params.transparent ?? false,
    });
  }

  async render(params: {
    params?:Record<string,unknown>;
    scriptPath?: string;
    source?: string;
    shotId?: string;
    projectDir?: string;
    clean?: boolean;
    frameStart?: number;
    frameEnd?: number;
    quality?: 'animatic' | 'draft' | 'final';
    engine?: string;
    width?: number;
    height?: number;
    fps?: number;
    samples?: number;
    outputDir: string;
    format?: 'png_sequence' | 'mp4';
    resume?: boolean;
    transparent?: boolean;
  }) {
    return this.enqueue(async () => {
      await this.ensureRunning();

      const submitRes = await this.authedFetch(`${this.baseUrl}/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          async: true,
          params:params.params,
          resume: params.resume,
          script_path: params.scriptPath,
          source: params.source,
          shot_id: params.shotId,
          project_dir: params.projectDir,
          clean: params.clean ?? true,
          frame_start: params.frameStart,
          frame_end: params.frameEnd,
          quality: params.quality ?? 'draft',
          engine: params.engine,
          width: params.width,
          height: params.height,
          fps: params.fps,
          samples: params.samples,
          output_dir: params.outputDir,
          format: params.format ?? 'png_sequence',
          transparent: params.transparent ?? false,
        }),
      });
      const jobStart: any = await submitRes.json();
      if (!submitRes.ok || jobStart?.ok === false) {
        throw new BlenderWorkerError(
          jobStart?.message || jobStart?.error || `Blender worker HTTP ${submitRes.status}`,
          submitRes.status,
          jobStart,
        );
      }

      const jobId = jobStart.job_id as string;
      if (!jobId) {
        return jobStart;
      }

      // Poll /jobs/<id> (short requests never hit undici's 300s headersTimeout)
      while (true) {
        await new Promise((r) => setTimeout(r, 400));
        const pollRes = await this.authedFetch(`${this.baseUrl}/jobs/${encodeURIComponent(jobId)}`);
        const job: any = await pollRes.json();
        if (!pollRes.ok) {
          throw new BlenderWorkerError(job?.error || `Job poll failed (${pollRes.status})`, pollRes.status, job);
        }
        if (job.status === 'done') {
          return job.result as {
            ok: true;
            format: 'png_sequence' | 'mp4';
            frame_dir?: string;
            pattern?: string;
            frame_count?: number;
            mp4_path?: string;
            frame_start: number;
            frame_end: number;
            fps: number;
            render_profile: any;
            elapsed_ms: number;
          };
        }
        if (job.status === 'error') {
          const errObj = job.error || {};
          throw new BlenderWorkerError(
            errObj.message || 'Blender render job failed',
            400,
            errObj,
          );
        }
      }
    });
  }

  async shutdown(): Promise<void> {
    try {
      // Only stop a worker this process started; a shared worker belongs to its spawner
      const h = this.spawnedProc ? await this.health(800) : null;
      if (h?.ok) {
        await fetch(`${this.baseUrl}/shutdown`, {
          method: 'POST',
          headers: this.authHeaders({ 'Content-Type': 'application/json' }),
          body: '{}',
        }).catch(() => {});
      }
    } finally {
      if (this.spawnedProc && !this.spawnedProc.killed) {
        const proc = this.spawnedProc;
        // Wait for the process to be gone so callers can delete folders it had open
        const exited =
          proc.exitCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                proc.once('exit', () => resolve());
                setTimeout(resolve, 5000).unref();
              });
        proc.kill();
        await exited;
        try {
          if (fs.readFileSync(this.tokenFilePath(), 'utf8').trim() === this.authToken) {
            fs.rmSync(this.tokenFilePath(), { force: true });
          }
        } catch {
          // ignore
        }
      }
      this.spawnedProc = null;
    }
  }
}

export const sharedBlenderClient = new BlenderClient();
