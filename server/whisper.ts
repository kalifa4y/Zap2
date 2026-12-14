import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { GeneratedClip } from './ffmpeg.ts';
import { buildClipTitleFromTranscript, formatClipFilename } from './naming.ts';

const FAST_MODEL_NAME = 'ggml-base-q5_1.bin';
const FAST_MODEL_URL =
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin';

export function getWhisperCacheDir(): string {
  return path.join(os.homedir(), '.cache', 'whisper-cpp');
}

/**
 * Escapes a filesystem path for FFmpeg's filtergraph option syntax (model=C\\:/...).
 */
export function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\\\:');
}

async function findFallbackLocalModel(cacheDir: string): Promise<string | null> {
  try {
    const entries = await fs.readdir(cacheDir);
    const preferred = [
      'ggml-base-q5_1.bin',
      'ggml-base.bin',
      'ggml-small-q5_1.bin',
      'ggml-small.bin',
      'ggml-tiny-q5_1.bin',
      'ggml-tiny.bin',
    ];
    for (const name of preferred) {
      if (entries.includes(name)) {
        return path.join(cacheDir, name);
      }
    }
    const anyGgml = entries.find(
      (name) => name.startsWith('ggml-') && name.endsWith('.bin'),
    );
    return anyGgml ? path.join(cacheDir, anyGgml) : null;
  } catch {
    return null;
  }
}

/**
 * Ensures a fast local whisper.cpp GGML model is available, downloading ggml-base-q5_1.bin once (~59 MB)
 * with automatic fallback to any already-cached ggml-*.bin model if offline.
 */
export async function ensureWhisperModel(
  signal?: AbortSignal,
  onStatus?: (msg: string) => void,
): Promise<string> {
  const cacheDir = getWhisperCacheDir();
  await fs.mkdir(cacheDir, { recursive: true });

  const fastPath = path.join(cacheDir, FAST_MODEL_NAME);
  try {
    const stat = await fs.stat(fastPath);
    if (stat.isFile() && stat.size > 1_000_000) {
      return fastPath;
    }
  } catch {
    // not downloaded yet
  }

  onStatus?.('Téléchargement unique du modèle vocal Whisper (59 Mo)…');
  const partPath = `${fastPath}.part`;

  try {
    const response = await fetch(FAST_MODEL_URL, { signal });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }

    await pipeline(
      Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream,
      ),
      fsSync.createWriteStream(partPath),
      { signal },
    );
    await fs.rename(partPath, fastPath);
    return fastPath;
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    if (signal?.aborted) {
      throw new Error('ABORTED');
    }
    const fallback = await findFallbackLocalModel(cacheDir);
    if (fallback) {
      return fallback;
    }
    throw new Error(
      `Modèle Whisper introuvable et téléchargement impossible : ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Transcribes a short snippet of a clip using FFmpeg's built-in whisper.cpp filter.
 */
export function transcribeClipSnippet(
  clipPath: string,
  modelPath: string,
  offsetSeconds: number,
  durationSeconds: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }

    const escapedModel = escapeFfmpegFilterPath(modelPath);
    const queueSec = Math.max(4, Math.min(20, Math.ceil(durationSeconds)));
    const args: string[] = ['-hide_banner', '-nostats'];

    if (offsetSeconds > 0) {
      args.push('-ss', String(offsetSeconds));
    }
    args.push(
      '-t',
      String(durationSeconds),
      '-i',
      clipPath,
      '-vn',
      '-af',
      `whisper=model=${escapedModel}:language=auto:use_gpu=true:queue=${queueSec}:destination=-:format=json`,
      '-f',
      'null',
      '-',
    );

    const child = spawn('ffmpeg', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && child.pid) {
        setTimeout(() => {
          if (child.exitCode === null && child.pid) {
            try {
              spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
              });
            } catch {
              // ignore
            }
          }
        }, 250);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted || signal?.aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `Erreur Whisper FFmpeg : ${stderr.slice(-300) || `code ${code}`}`,
          ),
        );
        return;
      }

      const chunks: string[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as { text?: string };
          if (parsed.text) {
            chunks.push(parsed.text.trim());
          }
        } catch {
          // ignore non-JSON output lines
        }
      }

      resolve(chunks.join(' ').trim());
    });
  });
}

/**
 * Generates a short spoken title from the first 12s (or 15..27s fallback) of a clip.
 */
export async function generateTitleForClip(
  clipPath: string,
  clipDuration: number,
  modelPath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const firstWindow = Math.min(12, Math.max(4, Math.floor(clipDuration)));
  const firstText = await transcribeClipSnippet(
    clipPath,
    modelPath,
    0,
    firstWindow,
    signal,
  );
  const firstTitle = buildClipTitleFromTranscript(firstText);
  if (firstTitle) {
    return firstTitle;
  }

  if (clipDuration > 20) {
    const secondWindow = Math.min(12, Math.floor(clipDuration - 15));
    if (secondWindow >= 4) {
      const secondText = await transcribeClipSnippet(
        clipPath,
        modelPath,
        15,
        secondWindow,
        signal,
      );
      return buildClipTitleFromTranscript(secondText);
    }
  }

  return null;
}

export interface AutoNameOptions {
  clips: GeneratedClip[];
  clipPrefix: string;
  signal?: AbortSignal;
  onStatus?: (msg: string) => void;
  onProgress?: (completed: number, total: number, clipName: string) => void;
}

async function resolveNonCollidingPath(
  dir: string,
  desiredName: string,
  currentPath: string,
): Promise<{ name: string; fullPath: string }> {
  const ext = path.extname(desiredName);
  const base = ext ? desiredName.slice(0, -ext.length) : desiredName;
  let candidateName = desiredName;
  let candidatePath = path.join(dir, candidateName);
  let suffix = 2;

  while (path.resolve(candidatePath) !== path.resolve(currentPath)) {
    try {
      await fs.access(candidatePath);
      candidateName = `${base} (${suffix})${ext}`;
      candidatePath = path.join(dir, candidateName);
      suffix++;
    } catch {
      break;
    }
  }

  return { name: candidateName, fullPath: candidatePath };
}

/**
 * Transcribes and renames all generated clips in parallel (2 workers).
 */
export async function autoNameClipsWithWhisper(
  options: AutoNameOptions,
): Promise<GeneratedClip[]> {
  const { clips, clipPrefix, signal, onStatus, onProgress } = options;
  if (clips.length === 0) {
    return clips;
  }

  const modelPath = await ensureWhisperModel(signal, onStatus);
  const total = clips.length;
  let nextIdx = 0;
  let completed = 0;

  const worker = async () => {
    while (true) {
      if (signal?.aborted) {
        throw new Error('ABORTED');
      }
      const idx = nextIdx++;
      if (idx >= total) return;

      const clip = clips[idx];
      let title: string | null = null;
      try {
        title = await generateTitleForClip(
          clip.path,
          clip.duration,
          modelPath,
          signal,
        );
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
          throw new Error('ABORTED');
        }
        title = null;
      }

      const desiredName = formatClipFilename(
        clip.index,
        total,
        title ?? clipPrefix,
      );
      const dir = path.dirname(clip.path);
      const target = await resolveNonCollidingPath(dir, desiredName, clip.path);

      if (path.resolve(target.fullPath) !== path.resolve(clip.path)) {
        await fs.rename(clip.path, target.fullPath);
        clip.name = target.name;
        clip.path = target.fullPath;
      }

      completed++;
      onProgress?.(completed, total, clip.name);
    }
  };

  const concurrency = Math.min(2, total);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return clips;
}
