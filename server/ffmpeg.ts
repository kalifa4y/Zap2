import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  formatClipFilename,
  sanitizeFilenameSegment,
  suggestClipPrefix,
} from './naming.ts';
import {
  computeAdaptiveThresholdDb,
  parseSilenceDetectOutput,
  parseVolumeDetectOutput,
  type CutSegment,
  type SilenceInterval,
} from './splitter.ts';

export interface VideoMetadata {
  filePath: string;
  fileName: string;
  dirName: string;
  defaultOutputDir: string;
  suggestedPrefix: string;
  duration: number;
  sizeBytes: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
  videoStreamIndex?: number;
}

export interface SilenceAnalysisResult {
  primary: SilenceInterval[];
  thresholdDb: number | null;
}

export interface GeneratedClip {
  index: number;
  name: string;
  path: string;
  sizeBytes: number;
  start: number;
  end: number;
  duration: number;
  plannedDuration: number;
  cutReason: CutSegment['cutReason'];
}

export interface SplitOptions {
  video: VideoMetadata;
  segments: CutSegment[];
  outputDir: string;
  clipPrefix?: string;
  useNvenc: boolean;
  onProgress?: (
    percent: number,
    encoder: 'h264_nvenc' | 'libx264' | 'copy',
    currentSeconds?: number,
  ) => void;
  signal?: AbortSignal;
}

export interface SplitResult {
  clips: GeneratedClip[];
  encoder: 'h264_nvenc' | 'libx264' | 'copy';
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

let cachedNvencAvailability: boolean | null = null;

function killChildProcess(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (process.platform === 'win32') {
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
    }, 350);
  }
}

function runCommand(
  binary: 'ffmpeg' | 'ffprobe',
  args: string[],
  options: {
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
  } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', aborted: true });
      return;
    }

    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      killChildProcess(child);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (options.onStdoutLine) {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          options.onStdoutLine(line);
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      if (options.onStdoutLine && lineBuffer.length > 0) {
        options.onStdoutLine(lineBuffer);
      }
      resolve({ code, stdout, stderr, aborted });
    });
  });
}

export async function checkFfmpegAvailable(): Promise<boolean> {
  try {
    const res = await runCommand('ffmpeg', ['-version']);
    return res.code === 0;
  } catch {
    return false;
  }
}

export async function detectNvencAvailable(): Promise<boolean> {
  if (cachedNvencAvailability !== null) {
    return cachedNvencAvailability;
  }

  try {
    const res = await runCommand('ffmpeg', [
      '-hide_banner',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=256x256:d=0.1',
      '-c:v',
      'h264_nvenc',
      '-f',
      'null',
      '-',
    ]);
    cachedNvencAvailability = res.code === 0;
  } catch {
    cachedNvencAvailability = false;
  }

  return cachedNvencAvailability;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  disposition?: {
    attached_pic?: number;
  };
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    size?: string;
  };
}

export function sanitizeBaseName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*%\x00-\x1f]/g, '_').trim();
  return cleaned.length > 0 ? cleaned : 'video';
}

export async function probeVideo(filePath: string): Promise<VideoMetadata> {
  const resolved = path.resolve(filePath);
  let stats;
  try {
    stats = await fs.stat(resolved);
  } catch {
    throw new Error(`Fichier introuvable : ${resolved}`);
  }

  if (!stats.isFile()) {
    throw new Error(`Le chemin sélectionné n'est pas un fichier : ${resolved}`);
  }

  const res = await runCommand('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    resolved,
  ]);

  if (res.code !== 0) {
    throw new Error(
      `Impossible d'analyser la vidéo avec ffprobe : ${res.stderr.trim() || 'format non pris en charge'}`,
    );
  }

  const parsed = JSON.parse(res.stdout) as FfprobeOutput;
  const streams = parsed.streams ?? [];
  const videoStream =
    streams.find(
      (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
    ) ?? streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error('Aucune piste vidéo détectée dans ce fichier.');
  }

  const duration = Number.parseFloat(
    parsed.format?.duration ?? videoStream.duration ?? '0',
  );
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Durée de la vidéo invalide ou indétectable.');
  }

  const dirName = path.dirname(resolved);
  const fileName = path.basename(resolved);
  const ext = path.extname(fileName);
  const rawBaseName = ext ? fileName.slice(0, -ext.length) : fileName;
  const safeBaseName = sanitizeBaseName(rawBaseName);

  return {
    filePath: resolved,
    fileName,
    dirName,
    defaultOutputDir: path.join(dirName, `${safeBaseName}_clips`),
    suggestedPrefix: suggestClipPrefix(fileName),
    duration,
    sizeBytes: stats.size,
    width: videoStream.width ?? 0,
    height: videoStream.height ?? 0,
    videoCodec: videoStream.codec_name ?? 'unknown',
    audioCodec: audioStream?.codec_name ?? null,
    hasVideo: true,
    hasAudio: Boolean(audioStream),
    videoStreamIndex: videoStream.index,
  };
}

async function probeClipDuration(clipPath: string): Promise<number | null> {
  const res = await runCommand('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    clipPath,
  ]);
  if (res.code !== 0) return null;
  const val = Number.parseFloat(res.stdout.trim());
  return Number.isFinite(val) && val > 0 ? val : null;
}

export async function detectSilences(
  filePath: string,
  totalDuration: number,
  hasAudio: boolean,
  signal?: AbortSignal,
  onProgress?: (percent: number) => void,
): Promise<SilenceAnalysisResult> {
  if (!hasAudio) {
    return { primary: [], thresholdDb: null };
  }

  // Sample up to 3 minutes for volume calibration to avoid decoding long videos twice.
  const volRes = await runCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      filePath,
      '-t',
      '180',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-af',
      'highpass=f=200,lowpass=f=3500,volumedetect',
      '-f',
      'null',
      '-',
    ],
    { signal },
  );

  if (volRes.aborted) {
    throw new Error('ABORTED');
  }

  const volStats = parseVolumeDetectOutput(volRes.stderr);
  const thresholdDb = computeAdaptiveThresholdDb(volStats);

  const silenceRes = await runCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-progress',
      'pipe:1',
      '-i',
      filePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-af',
      `highpass=f=200,lowpass=f=3500,silencedetect=noise=${thresholdDb}dB:d=0.35`,
      '-f',
      'null',
      '-',
    ],
    {
      signal,
      onStdoutLine: (line) => {
        if (!onProgress || totalDuration <= 0) return;
        const sec = parseOutTimeSeconds(line);
        if (sec !== null) {
          onProgress(Math.min(100, Math.round((sec / totalDuration) * 100)));
        }
      },
    },
  );

  if (silenceRes.aborted) {
    throw new Error('ABORTED');
  }

  if (silenceRes.code !== 0) {
    throw new Error(
      `Échec de l'analyse des silences : ${silenceRes.stderr.trim() || 'erreur FFmpeg'}`,
    );
  }

  return {
    primary: parseSilenceDetectOutput(silenceRes.stderr, totalDuration),
    thresholdDb,
  };
}

export async function detectRelaxedSilences(
  filePath: string,
  totalDuration: number,
  thresholdDb: number,
  signal?: AbortSignal,
  onProgress?: (percent: number) => void,
): Promise<SilenceInterval[]> {
  const relaxedNoise = Math.min(-14, Math.round((thresholdDb + 6) * 10) / 10);
  const res = await runCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-progress',
      'pipe:1',
      '-i',
      filePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-af',
      `highpass=f=200,lowpass=f=3500,silencedetect=noise=${relaxedNoise}dB:d=0.20`,
      '-f',
      'null',
      '-',
    ],
    {
      signal,
      onStdoutLine: (line) => {
        if (!onProgress || totalDuration <= 0) return;
        const sec = parseOutTimeSeconds(line);
        if (sec !== null) {
          onProgress(Math.min(100, Math.round((sec / totalDuration) * 100)));
        }
      },
    },
  );

  if (res.aborted) {
    throw new Error('ABORTED');
  }

  if (res.code !== 0) {
    return [];
  }

  return parseSilenceDetectOutput(res.stderr, totalDuration);
}

function parseOutTimeSeconds(line: string): number | null {
  if (line.startsWith('out_time_us=')) {
    const us = Number.parseInt(line.slice('out_time_us='.length), 10);
    return Number.isFinite(us) && us >= 0 ? us / 1_000_000 : null;
  }
  if (line.startsWith('out_time_ms=')) {
    // FFmpeg reports out_time_ms in microseconds despite its name.
    const us = Number.parseInt(line.slice('out_time_ms='.length), 10);
    return Number.isFinite(us) && us >= 0 ? us / 1_000_000 : null;
  }
  if (line.startsWith('out_time=')) {
    const match = line
      .slice('out_time='.length)
      .match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    if (match) {
      return (
        Number.parseInt(match[1], 10) * 3600 +
        Number.parseInt(match[2], 10) * 60 +
        Number.parseFloat(match[3])
      );
    }
  }
  return null;
}

function buildEncodeArgs(
  video: VideoMetadata,
  cutTimes: string[],
  outputPattern: string,
  encoder: 'h264_nvenc' | 'libx264',
): string[] {
  const videoMap =
    video.videoStreamIndex !== undefined
      ? `0:${video.videoStreamIndex}`
      : '0:v:0';
  const args: string[] = [
    '-y',
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:1',
    '-i',
    video.filePath,
    '-map',
    videoMap,
  ];

  if (video.hasAudio) {
    args.push('-map', '0:a:0');
  }

  const hasOddDimensions =
    video.width > 0 &&
    video.height > 0 &&
    (video.width % 2 !== 0 || video.height % 2 !== 0);

  if (hasOddDimensions) {
    args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }

  if (encoder === 'h264_nvenc') {
    args.push(
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p4',
      '-cq',
      '19',
      '-pix_fmt',
      'yuv420p',
      '-forced-idr',
      '1',
    );
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
    );
  }

  if (video.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k');
  }

  args.push(
    '-force_key_frames',
    cutTimes.join(','),
    '-f',
    'segment',
    '-segment_times',
    cutTimes.join(','),
    '-segment_start_number',
    '1',
    '-reset_timestamps',
    '1',
    '-segment_format_options',
    'movflags=+faststart',
    outputPattern,
  );

  return args;
}

const TEMP_CLIP_PREFIX = '__zap2_tmp_';

async function cleanupTempClips(outputDir: string): Promise<void> {
  try {
    const entries = await fs.readdir(outputDir);
    await Promise.all(
      entries
        .filter((name) => name.startsWith(TEMP_CLIP_PREFIX) && name.endsWith('.mp4'))
        .map((name) => fs.unlink(path.join(outputDir, name)).catch(() => {})),
    );
  } catch {
    // ignore
  }
}

export async function splitVideoAtSegments(
  options: SplitOptions,
): Promise<SplitResult> {
  const { video, segments, outputDir, clipPrefix, useNvenc, onProgress, signal } =
    options;
  await fs.mkdir(outputDir, { recursive: true });

  const resolvedPrefix =
    sanitizeFilenameSegment(clipPrefix ?? '') || video.suggestedPrefix || 'Clip';

  await cleanupTempClips(outputDir);

  let usedEncoder: 'h264_nvenc' | 'libx264' | 'copy' = 'copy';

  if (segments.length === 1) {
    const singlePath = path.join(outputDir, `${TEMP_CLIP_PREFIX}001.mp4`);
    const videoMap =
      video.videoStreamIndex !== undefined
        ? `0:${video.videoStreamIndex}`
        : '0:v:0';
    onProgress?.(10, 'copy');

    const copyArgs = [
      '-y',
      '-hide_banner',
      '-nostats',
      '-progress',
      'pipe:1',
      '-i',
      video.filePath,
      '-map',
      videoMap,
      ...(video.hasAudio ? ['-map', '0:a:0'] : []),
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      singlePath,
    ];

    const copyRes = await runCommand('ffmpeg', copyArgs, {
      signal,
      onStdoutLine: (line) => {
        const sec = parseOutTimeSeconds(line);
        if (sec !== null) {
          const pct = Math.min(99, Math.round((sec / video.duration) * 100));
          onProgress?.(pct, 'copy', sec);
        }
      },
    });

    if (copyRes.aborted) {
      await cleanupTempClips(outputDir);
      throw new Error('ABORTED');
    }

    if (copyRes.code !== 0) {
      const runSingleReencode = async (
        encoder: 'h264_nvenc' | 'libx264',
      ): Promise<CommandResult> => {
        usedEncoder = encoder;
        onProgress?.(10, encoder);
        const hasOddDimensions =
          video.width > 0 &&
          video.height > 0 &&
          (video.width % 2 !== 0 || video.height % 2 !== 0);
        const reencodeArgs = [
          '-y',
          '-hide_banner',
          '-nostats',
          '-progress',
          'pipe:1',
          '-i',
          video.filePath,
          '-map',
          videoMap,
          ...(video.hasAudio ? ['-map', '0:a:0'] : []),
          ...(hasOddDimensions
            ? ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2']
            : []),
          ...(encoder === 'h264_nvenc'
            ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '19', '-pix_fmt', 'yuv420p']
            : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p']),
          ...(video.hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : []),
          '-movflags',
          '+faststart',
          singlePath,
        ];
        return runCommand('ffmpeg', reencodeArgs, {
          signal,
          onStdoutLine: (line) => {
            const sec = parseOutTimeSeconds(line);
            if (sec !== null) {
              const pct = Math.min(99, Math.round((sec / video.duration) * 100));
              onProgress?.(pct, encoder, sec);
            }
          },
        });
      };

      let fallbackRes = await runSingleReencode(useNvenc ? 'h264_nvenc' : 'libx264');
      if (fallbackRes.aborted) {
        await cleanupTempClips(outputDir);
        throw new Error('ABORTED');
      }
      if (fallbackRes.code !== 0 && useNvenc) {
        fallbackRes = await runSingleReencode('libx264');
        if (fallbackRes.aborted) {
          await cleanupTempClips(outputDir);
          throw new Error('ABORTED');
        }
      }
      if (fallbackRes.code !== 0) {
        await cleanupTempClips(outputDir);
        throw new Error(
          `Échec du découpage FFmpeg : ${fallbackRes.stderr.slice(-400)}`,
        );
      }
    }
  } else {
    const cutTimes = segments.slice(0, -1).map((s) => s.end.toFixed(3));
    const outputPattern = path.join(outputDir, `${TEMP_CLIP_PREFIX}%03d.mp4`);

    const runSegmentedEncode = async (
      encoder: 'h264_nvenc' | 'libx264',
    ): Promise<CommandResult> => {
      usedEncoder = encoder;
      onProgress?.(0, encoder);
      const args = buildEncodeArgs(video, cutTimes, outputPattern, encoder);
      return runCommand('ffmpeg', args, {
        signal,
        onStdoutLine: (line) => {
          const sec = parseOutTimeSeconds(line);
          if (sec !== null) {
            const pct = Math.min(99, Math.round((sec / video.duration) * 100));
            onProgress?.(pct, encoder, sec);
          }
        },
      });
    };

    let res = await runSegmentedEncode(useNvenc ? 'h264_nvenc' : 'libx264');

    if (res.aborted) {
      await cleanupTempClips(outputDir);
      throw new Error('ABORTED');
    }

    // Automatic fallback from NVENC to libx264 if NVENC fails on this input.
    if (res.code !== 0 && useNvenc) {
      await cleanupTempClips(outputDir);
      res = await runSegmentedEncode('libx264');
      if (res.aborted) {
        await cleanupTempClips(outputDir);
        throw new Error('ABORTED');
      }
    }

    if (res.code !== 0) {
      await cleanupTempClips(outputDir);
      throw new Error(
        `Échec du découpage FFmpeg : ${res.stderr.slice(-500) || 'code de sortie ' + res.code}`,
      );
    }
  }

  // Verify generated temp clip files and rename them cleanly as "01 - Prefix.mp4", etc.
  const entries = await fs.readdir(outputDir);
  const tempClipNames = entries
    .filter((name) => name.startsWith(TEMP_CLIP_PREFIX) && name.endsWith('.mp4'))
    .sort((a, b) => a.localeCompare(b, 'en'));

  if (tempClipNames.length === 0) {
    throw new Error('Aucun clip généré par FFmpeg.');
  }

  const clips: GeneratedClip[] = [];
  let runningStart = 0;

  for (let i = 0; i < tempClipNames.length; i++) {
    const tmpName = tempClipNames[i];
    const tmpPath = path.join(outputDir, tmpName);
    const clipName = formatClipFilename(
      i + 1,
      tempClipNames.length,
      resolvedPrefix,
    );
    const clipPath = path.join(outputDir, clipName);
    await fs.rename(tmpPath, clipPath);

    const stat = await fs.stat(clipPath);
    const planned = segments[i] ?? segments[segments.length - 1];
    const realDuration = (await probeClipDuration(clipPath)) ?? planned.duration;
    const clipStart = runningStart;
    const clipEnd = clipStart + realDuration;
    runningStart = clipEnd;

    clips.push({
      index: i + 1,
      name: clipName,
      path: clipPath,
      sizeBytes: stat.size,
      start: clipStart,
      end: clipEnd,
      duration: realDuration,
      plannedDuration: planned.duration,
      cutReason: planned.cutReason,
    });
  }

  onProgress?.(100, usedEncoder);

  return {
    clips,
    encoder: usedEncoder,
  };
}
