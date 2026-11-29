import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ProjectConfigSchema,
  getProjectDir,
  getProjectsRoot,
  type ProjectConfig,
} from '@local-montage/shared';
import { downscaleImagePng } from '@local-montage/compositor';

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const SLUG_RE = /^[a-zA-Z0-9_-]+$/;

export function assertValidSlug(slug: string): string {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid project slug "${slug}". Use only letters, numbers, '-' or '_'.`);
  }
  return slug;
}

export function resolveContainedPath(baseDir: string, relOrSubPath: string): string {
  const absBase = path.resolve(baseDir);
  const target = path.resolve(absBase, relOrSubPath);
  const rel = path.relative(absBase, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${relOrSubPath}" escapes project directory`);
  }
  return target;
}

export function pngToImageBlock(filePath: string): McpContentBlock | null {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) return null;
  const data = fs.readFileSync(abs).toString('base64');
  return { type: 'image', data, mimeType: 'image/png' };
}

export async function pngToPreviewImageBlock(filePath: string, maxWidth = 960): Promise<McpContentBlock | null> {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  if (stat.size <= 350_000) {
    return pngToImageBlock(abs);
  }
  const tmpOut = path.join(os.tmpdir(), `montage_prev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
  try {
    await downscaleImagePng(abs, maxWidth, tmpOut);
    return pngToImageBlock(tmpOut);
  } catch {
    return pngToImageBlock(abs);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
}

export function resolveExistingProjectDir(slug: string): string {
  assertValidSlug(slug);
  const dir = getProjectDir(slug);
  if (!fs.existsSync(dir)) {
    throw new Error(`Project "${slug}" does not exist under ${getProjectsRoot()}. Call project_create first.`);
  }
  return dir;
}

export function readProjectConfig(projectDir: string): ProjectConfig {
  const cfgPath = path.join(projectDir, 'project.json');
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`project.json missing in ${projectDir}`);
  }
  return ProjectConfigSchema.parse(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
}

export function okResult(payload: Record<string, any>, images: McpContentBlock[] = []) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
      ...images,
    ],
  };
}

export function errResult(toolName: string, err: unknown, startMs: number, hint?: string) {
  const elapsedMs = Date.now() - startMs;
  const anyErr = err as any;
  const payload = {
    ok: false,
    tool: toolName,
    error: anyErr?.message || String(err),
    details: anyErr?.details ?? undefined,
    hint: hint || 'Check file paths, Blender Python syntax, or run npm run doctor.',
    stage_timings_ms: { total_ms: elapsedMs },
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}
