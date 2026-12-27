import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { REPO_ROOT } from '@local-montage/shared';

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const renderSlot = path.join(REPO_ROOT, '.tools', 'render-slot');
/** Windows reports these while another process is opening or deleting the same file. */
const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];

/** When the program using this id started, or null when that cannot be read. */
async function startedAt(pid: number): Promise<number | null> {
  if (pid === process.pid) return performance.timeOrigin;
  try {
    const { stdout } =
      process.platform === 'win32'
        ? await run(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`,
            ],
            { windowsHide: true, timeout: 15000 },
          )
        : await run('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
    const time = Date.parse(stdout.trim());
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

function readLock(slot: string): { raw: string; pid: number; at: number } | null {
  try {
    const raw = fs.readFileSync(slot, 'utf8');
    const written = fs.statSync(slot).mtimeMs;
    try {
      // Locks from earlier versions hold only the process id.
      const lock = JSON.parse(raw);
      return typeof lock === 'number'
        ? { raw, pid: lock, at: written }
        : { raw, pid: Number(lock.pid) || 0, at: Number(lock.at) || written };
    } catch {
      return { raw, pid: 0, at: written };
    }
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** True when the render that wrote this lock can no longer be running. */
async function abandoned(lock: { pid: number; at: number }): Promise<boolean> {
  // An unreadable lock may be one that is being written right now.
  if (!(lock.pid > 0)) return Date.now() - lock.at > 10000;
  try {
    process.kill(lock.pid, 0);
  } catch (e: any) {
    if (e.code === 'ESRCH') return true;
  }
  const started = await startedAt(lock.pid);
  return started !== null && started > lock.at + 2000;
}

/** Remove exactly the abandoned lock that was inspected. One process at a time may do this. */
function clear(slot: string, raw: string) {
  const guard = slot + '.takeover';
  try {
    fs.writeFileSync(guard, String(process.pid), { flag: 'wx' });
  } catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
    const age = Date.now() - (fs.statSync(guard, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > 10000) fs.rmSync(guard, { force: true });
    return;
  }
  try {
    if (readLock(slot)?.raw === raw) fs.rmSync(slot, { force: true });
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/**
 * Run `task` while holding the machine's only render slot. Without `wait` a busy slot is an error. With it,
 * the call keeps trying, and `wait` may throw to give up.
 */
export async function withRenderSlot<T>(
  task: () => Promise<T>,
  wait?: () => void,
  slot = renderSlot,
): Promise<T> {
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() });
  // Asking the system when a process started is slow, so a live owner is only re-checked every minute.
  let live = { raw: '', until: 0 };
  let transient = 0;
  while (true) {
    wait?.();
    try {
      fs.writeFileSync(slot, mine, { flag: 'wx' });
      break;
    } catch (e: any) {
      if (TRANSIENT.includes(e.code) && transient++ < 40) {
        await sleep(50);
        continue;
      }
      if (e.code !== 'EEXIST') throw e;
    }
    try {
      const lock = readLock(slot);
      if (!lock) continue;
      if (lock.raw !== live.raw || Date.now() > live.until) {
        if (await abandoned(lock)) {
          clear(slot, lock.raw);
          await sleep(20);
          continue;
        }
        live = { raw: lock.raw, until: Date.now() + 60000 };
      }
    } catch (e: any) {
      if (!TRANSIENT.includes(e.code) || transient++ >= 40) throw e;
      await sleep(50);
      continue;
    }
    if (!wait) throw Error('Renderer busy. Queue the job or retry after the active render.');
    transient = 0;
    await sleep(500);
  }
  try {
    return await task();
  } finally {
    for (let i = 0; ; i++) {
      try {
        if (readLock(slot)?.raw === mine) fs.rmSync(slot, { force: true });
        break;
      } catch (e: any) {
        if (!TRANSIENT.includes(e.code) || i >= 40) throw e;
        await sleep(50);
      }
    }
  }
}
