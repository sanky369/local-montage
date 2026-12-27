import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  REPO_ROOT,
  buildAugmentedEnv,
  type AudioCue,
} from '@local-montage/shared';

const execFileAsync = promisify(execFile);

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

/** Scripts written without spaces between words. */
const UNSPACED=/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

/** Split one unspaced run into words. Closing punctuation stays with the word before it, opening with the one after. */
function segmentRun(chars:string[]):string[][]{
  const text=chars.join('');
  const locale=/[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text)?'ja':undefined;
  const starts=new Set<number>();
  let opening=false;
  for(const {segment,index,isWordLike} of new Intl.Segmenter(locale,{granularity:'word'}).segment(text)){
    const opens=/^[\p{Ps}\p{Pi}]/u.test(segment);
    if(!index||((isWordLike||opens)&&!opening))starts.add(index);
    opening=opens||(opening&&!isWordLike);
  }
  const words:string[][]=[];
  let offset=0;
  for(const char of chars){
    if(starts.has(offset))words.push([]);
    words.at(-1)!.push(char);
    offset+=char.length;
  }
  return words;
}

export function alignmentWords(alignment:{characters:string[];character_start_times_seconds:number[];character_end_times_seconds:number[]}):TranscriptWord[]{
  const {characters,character_start_times_seconds:starts,character_end_times_seconds:ends}=alignment;
  if(!characters.length||characters.length!==starts.length||starts.length!==ends.length)throw Error('Invalid character alignment');
  const runs:{from:number;chars:string[]}[]=[];
  let current:{from:number;chars:string[]}|undefined;
  characters.forEach((char,i)=>{
    if(!Number.isFinite(starts[i])||!Number.isFinite(ends[i])||starts[i]<0||ends[i]<starts[i])throw Error('Invalid character timing');
    if(!char.trim()){current=undefined;return;}
    if(!current){current={from:i,chars:[]};runs.push(current);}
    current.chars.push(char);
  });
  return runs.flatMap(({from,chars})=>{
    const words:TranscriptWord[]=[];
    let i=from;
    for(const part of UNSPACED.test(chars.join(''))?segmentRun(chars):[chars]){
      const word={word:part.join(''),start:starts[i],end:ends[i+part.length-1]};
      const last=words.at(-1);
      // A part spoken in no measurable time cannot be an anchor of its own.
      if(last&&word.end<=word.start){last.word+=word.word;last.end=Math.max(last.end,word.end);}
      else words.push(word);
      i+=part.length;
    }
    return words;
  });
}

export interface TranscriptionResult {
  engine: 'faster-whisper' | 'whisper' | 'hyperframes';
  text: string;
  words: TranscriptWord[];
  raw?: any;
}

export async function transcribeAudio(audioOrVideoPath: string): Promise<TranscriptionResult> {
  const absPath = path.resolve(audioOrVideoPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Audio/video file not found: ${absPath}`);
  }
  const env = buildAugmentedEnv();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'montage-transcribe-'));

  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    for (const cli of ['faster-whisper', 'whisper'] as const) {
      try {
        await execFileAsync(whichCmd, [cli], { env });
        await execFileAsync(
          cli,
          [absPath, '--output_format', 'json', '--word_timestamps', 'True', '--output_dir', tmpDir],
          { env, maxBuffer: 16 * 1024 * 1024 },
        );
        const base = path.basename(absPath, path.extname(absPath));
        const jsonPath = path.join(tmpDir, `${base}.json`);
        if (fs.existsSync(jsonPath)) {
          const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          const words: TranscriptWord[] = [];
          for (const seg of raw.segments || []) {
            for (const w of seg.words || []) {
              words.push({ word: String(w.word || '').trim(), start: Number(w.start || 0), end: Number(w.end || 0) });
            }
          }
          return { engine: cli, text: String(raw.text || '').trim(), words, raw };
        }
      } catch {
        // try next
      }
    }

    // Invoke hyperframes.mjs directly via process.execPath (no shell: true, safe on paths with spaces)
    const hfScript = path.join(REPO_ROOT, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs');
    const sidecar = path.join(path.dirname(absPath), 'transcript.json');
    const sidecarExisted = fs.existsSync(sidecar);
    // Only a sidecar this call created may be deleted; any other path is treated as pre-existing.
    const transcriptExisted = (p: string) => (path.resolve(p) === sidecar ? sidecarExisted : true);
    const { stdout } = await execFileAsync(
      process.execPath,
      [hfScript, 'transcribe', absPath, '--json', '--no-runtime-install'],
      // cwd is the temp folder, never the project: the CLI writes sidecars to cwd and a lingering
      // child would otherwise keep the project folder locked on Windows
      { env, cwd: tmpDir, maxBuffer: 16 * 1024 * 1024, timeout: 300_000 },
    ).catch((err: any) => {
      // A non-zero exit that still printed a JSON verdict is reported below with its reason
      if (typeof err?.stdout === 'string' && err.stdout.includes('{')) return { stdout: err.stdout as string };
      throw err;
    });
    const jsonLine = stdout.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || stdout;
    const raw = JSON.parse(jsonLine);
    if (raw && raw.ok === false) {
      throw new Error(
        `No local transcription engine is available (${raw.reason || 'unknown reason'}). ` +
          `Install one with: npx ${raw.install || 'hyperframes models install parakeet'}`,
      );
    }
    // Newer CLIs (parakeet engine) print only a summary and write the words to raw.transcriptPath,
    // which lands next to the audio file. Read it, and remove it if this call created it.
    let rawWords: any[] = raw.words || [];
    if (!rawWords.length && typeof raw.transcriptPath === 'string' && fs.existsSync(raw.transcriptPath)) {
      const parsed = JSON.parse(fs.readFileSync(raw.transcriptPath, 'utf8'));
      rawWords = Array.isArray(parsed) ? parsed : parsed.words || [];
      if (!transcriptExisted(raw.transcriptPath)) {
        try {
          fs.rmSync(raw.transcriptPath, { force: true });
        } catch {
          // left in place: harmless sidecar
        }
      }
    }
    const words: TranscriptWord[] = rawWords.map((w: any) => ({
      word: String(w.word || w.text || '').trim(),
      start: Number(w.start ?? w.startSec ?? 0),
      end: Number(w.end ?? w.endSec ?? 0),
    }));
    return {
      engine: 'hyperframes',
      text: String(raw.text || words.map((w) => w.word).join(' ')).trim(),
      words,
      raw,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    } catch {
      // temp folder: the OS cleans it up
    }
  }
}

export interface LocalSfxMatch {
  name: string;
  path: string;
  sizeBytes: number;
  ext: string;
}

const AUDIO_EXTS = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a', '.aac']);

export function searchLocalSfx(query: string, projectDir?: string): LocalSfxMatch[] {
  const dirs: string[] = [];
  if (projectDir) dirs.push(path.join(projectDir, 'assets', 'sfx'));
  dirs.push(path.join(REPO_ROOT, 'assets', 'sfx'));
  if (process.env.LOCAL_SFX_DIR?.trim()) dirs.push(path.resolve(process.env.LOCAL_SFX_DIR.trim()));

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const matches: LocalSfxMatch[] = [];
  const seen = new Set<string>();

  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (!AUDIO_EXTS.has(ext)) continue;
        const abs = path.resolve(full);
        if (seen.has(abs)) continue;
        const lower = full.toLowerCase();
        if (terms.length === 0 || terms.every((t) => lower.includes(t))) {
          seen.add(abs);
          matches.push({
            name: entry.name,
            path: abs,
            sizeBytes: fs.statSync(abs).size,
            ext,
          });
        }
      }
    }
  };

  for (const d of dirs) walk(d);
  return matches.sort((a, b) => a.name.localeCompare(b.name));
}

export interface GenerateAudioInput {
  timing?:boolean;
  projectDir: string;
  audioCacheRoot?: string;
  kind: 'voice' | 'sfx' | 'music';
  prompt: string;
  voiceId?: string;
  durationSec?: number;
  provider?: 'elevenlabs' | 'fal' | 'local';
}

export interface GenerateAudioResult {
  alignmentPath?:string;
  ok: boolean;
  cached?: boolean;
  provider?: string;
  filePath?: string;
  message?: string;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function generateAudioAsset(input: GenerateAudioInput): Promise<GenerateAudioResult> {
  if (input.provider === 'local') {
    const matches = searchLocalSfx(input.prompt, input.projectDir);
    if (matches.length > 0) {
      return { ok: true, cached: true, provider: 'local', filePath: matches[0].path };
    }
    return {
      ok: false,
      provider: 'local',
      message: `No local SFX matching "${input.prompt}" found under assets/sfx or LOCAL_SFX_DIR.`,
    };
  }

  const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
  const falKey = process.env.FAL_KEY?.trim();

  const chosenProvider =
    input.provider ||
    (elevenKey ? 'elevenlabs' : falKey ? 'fal' : null);

  if (!chosenProvider || (chosenProvider === 'elevenlabs' && !elevenKey) || (chosenProvider === 'fal' && !falKey)) {
    return {
      ok: false,
      message:
        `Generative audio (${input.kind}) requires a BYOK API key in .env: set ELEVENLABS_API_KEY (TTS, SFX, Music) or FAL_KEY (fallback SFX/Music). Local SFX and existing WAV/MP3 files continue to work without any key.`,
    };
  }

  const cacheBase = input.audioCacheRoot || input.projectDir;
  const cacheDir = path.join(cacheBase, '.montage', 'audio-cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const keyHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        timing: input.timing||undefined,
        provider: chosenProvider,
        kind: input.kind,
        prompt: input.prompt,
        voiceId: input.voiceId || '',
        durationSec: input.durationSec ?? null,
      }),
    )
    .digest('hex')
    .slice(0, 24);

  const outPath = path.join(cacheDir, `${input.kind}_${keyHash}.mp3`);
  const timing=input.timing&&input.kind==='voice'&&chosenProvider==='elevenlabs';
  const alignmentPath=timing?outPath+'.alignment.json':undefined;
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0 && (!alignmentPath||fs.existsSync(alignmentPath))) {
    return { ok: true, cached: true, provider: chosenProvider, filePath: outPath,alignmentPath };
  }

  if (chosenProvider === 'elevenlabs' && elevenKey) {
    if (input.kind === 'voice') {
      const voiceId = input.voiceId || 'JBFqnCBsd6RMkjVDRZzb';
      const res = await fetchWithTimeout(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}${timing?'/with-timestamps':''}`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': elevenKey,
            'Content-Type': 'application/json',
            Accept: timing?'application/json':'audio/mpeg',
          },
          body: JSON.stringify({
            text: input.prompt,
            model_id: 'eleven_multilingual_v2',
          }),
        },
      );
      if (!res.ok) {
        return { ok: false, provider: 'elevenlabs', message: `ElevenLabs TTS failed (${res.status}): ${await res.text()}` };
      }
      if(alignmentPath){
        const body=await res.json() as {audio_base64:string;alignment:Parameters<typeof alignmentWords>[0];normalized_alignment:unknown};
        const bytes=Buffer.from(body.audio_base64,'base64');
        if(!bytes.length||!body.alignment)throw Error('Missing speech audio or alignment');
        fs.writeFileSync(alignmentPath,JSON.stringify({sha256:crypto.createHash('sha256').update(bytes).digest('hex'),
          words:alignmentWords(body.alignment),alignment:body.alignment,normalized_alignment:body.normalized_alignment}));
        fs.writeFileSync(outPath,bytes);
      }else fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
      return { ok: true, cached: false, provider: 'elevenlabs', filePath: outPath,alignmentPath };
    }

    if (input.kind === 'sfx') {
      const res = await fetchWithTimeout('https://api.elevenlabs.io/v1/sound-generation', {
        method: 'POST',
        headers: {
          'xi-api-key': elevenKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: input.prompt,
          ...(input.durationSec ? { duration_seconds: Math.min(22, Math.max(0.5, input.durationSec)) } : {}),
        }),
      });
      if (!res.ok) {
        return { ok: false, provider: 'elevenlabs', message: `ElevenLabs SFX failed (${res.status}): ${await res.text()}` };
      }
      fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
      return { ok: true, cached: false, provider: 'elevenlabs', filePath: outPath };
    }

    const res = await fetchWithTimeout('https://api.elevenlabs.io/v1/music', {
      method: 'POST',
      headers: {
        'xi-api-key': elevenKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        prompt: input.prompt,
        music_length_ms: Math.round((input.durationSec || 30) * 1000),
      }),
    });
    if (!res.ok) {
      return { ok: false, provider: 'elevenlabs', message: `ElevenLabs Music failed (${res.status}): ${await res.text()}` };
    }
    fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
    return { ok: true, cached: false, provider: 'elevenlabs', filePath: outPath };
  }

  if (chosenProvider === 'fal' && falKey) {
    const endpoint =
      input.kind === 'voice'
        ? 'https://fal.run/fal-ai/kokoro/american-english'
        : 'https://fal.run/fal-ai/stable-audio';
    const body =
      input.kind === 'voice'
        ? { prompt: input.prompt }
        : { prompt: input.prompt, seconds_total: input.durationSec || 10 };

    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Key ${falKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      return { ok: false, provider: 'fal', message: `fal.ai audio failed (${res.status}): ${await res.text()}` };
    }
    const json: any = await res.json();
    const audioUrl = json?.audio?.url || json?.audio_file?.url;
    if (!audioUrl) {
      return { ok: false, provider: 'fal', message: `fal.ai returned unexpected response: ${JSON.stringify(json)}` };
    }
    const dl = await fetchWithTimeout(audioUrl, { method: 'GET' });
    if (!dl.ok) {
      return { ok: false, provider: 'fal', message: `fal.ai audio download failed (${dl.status})` };
    }
    fs.writeFileSync(outPath, Buffer.from(await dl.arrayBuffer()));
    return { ok: true, cached: false, provider: 'fal', filePath: outPath };
  }

  return { ok: false, message: 'No supported generative audio provider available.' };
}

export async function resolveAudioCueFile(
  projectDir: string,
  cue: AudioCue,
  audioCacheRoot?: string,
): Promise<string | null> {
  if (cue.filePath) {
    const abs = path.isAbsolute(cue.filePath) ? cue.filePath : path.resolve(projectDir, cue.filePath);
    if (!fs.existsSync(abs)) {
      throw new Error(`Audio cue "${cue.id}" file not found: ${abs}`);
    }
    return abs;
  }
  if (cue.prompt) {
    const gen = await generateAudioAsset({
      projectDir,
      audioCacheRoot,
      kind: cue.type,
      prompt: cue.prompt,
      voiceId: cue.voiceId,
      durationSec: cue.durationSec,
      provider: cue.provider,
    });
    if (!gen.ok || !gen.filePath) {
      throw new Error(`Audio cue "${cue.id}" generation failed: ${gen.message}`);
    }
    return gen.filePath;
  }
  return null;
}
