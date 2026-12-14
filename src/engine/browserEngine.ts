import { FFmpeg, FFFSType } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { zipSync } from 'fflate';
import { formatClipFilename, sanitizeFilenameSegment, suggestClipPrefix } from '../../shared/naming.ts';
import {
  computeAdaptiveThresholdDb,
  computeCutPlan,
  parseSilenceDetectOutput,
  parseVolumeDetectOutput,
} from '../../shared/splitter.ts';
import type {
  BrowserCutMode,
  EncoderKind,
  GeneratedClip,
  SplitJob,
  VideoMetadata,
} from '../types.ts';

const CORE_CDNS = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
] as const;

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

function resetFfmpegSingleton(): void {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
  }
  ffmpegInstance = null;
  loadPromise = null;
}

export async function loadBrowserFfmpeg(
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
): Promise<FFmpeg> {
  if (signal?.aborted) {
    throw new Error('ABORTED');
  }
  if (ffmpegInstance?.loaded) {
    return ffmpegInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    let lastError: unknown = null;
    for (const baseURL of CORE_CDNS) {
      if (signal?.aborted) {
        throw new Error('ABORTED');
      }
      const instance = new FFmpeg();
      try {
        onStatus?.('Chargement du moteur FFmpeg WebAssembly…');
        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
          toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
        ]);
        await instance.load({ coreURL, wasmURL }, { signal });
        ffmpegInstance = instance;
        return instance;
      } catch (err) {
        lastError = err;
        try {
          instance.terminate();
        } catch {
          // ignore
        }
        if (signal?.aborted) {
          throw new Error('ABORTED');
        }
      }
    }

    loadPromise = null;
    throw new Error(
      `Impossible de charger FFmpeg dans le navigateur : ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  })();

  return loadPromise;
}

async function mountInputFile(
  ff: FFmpeg,
  file: File,
): Promise<{ inputPath: string; cleanup: () => Promise<void> }> {
  const mountDir = '/input';
  try {
    await ff.createDir(mountDir);
  } catch {
    // directory may already exist
  }

  try {
    await ff.mount(FFFSType.WORKERFS, { files: [file] }, mountDir);
    return {
      inputPath: `${mountDir}/${file.name}`,
      cleanup: async () => {
        try {
          await ff.unmount(mountDir);
        } catch {
          // ignore
        }
        try {
          await ff.deleteDir(mountDir);
        } catch {
          // ignore
        }
      },
    };
  } catch {
    if (file.size > 350 * 1024 * 1024) {
      throw new Error(
        'Votre navigateur ne supporte pas WORKERFS pour un fichier supérieur à 350 Mo.',
      );
    }
    const safeFile = `/input_fallback_${Date.now()}.bin`;
    const buf = new Uint8Array(await file.arrayBuffer());
    await ff.writeFile(safeFile, buf);
    return {
      inputPath: safeFile,
      cleanup: async () => {
        try {
          await ff.deleteFile(safeFile);
        } catch {
          // ignore
        }
      },
    };
  }
}

function probeViaHtmlVideo(file: File): Promise<{
  duration: number;
  width: number;
  height: number;
} | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const videoEl = document.createElement('video');
    videoEl.preload = 'metadata';
    videoEl.muted = true;

    let finished = false;
    const finish = (
      result: { duration: number; width: number; height: number } | null,
    ) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      videoEl.removeAttribute('src');
      videoEl.load();
      URL.revokeObjectURL(url);
      resolve(result);
    };

    const timer = window.setTimeout(() => finish(null), 6000);

    videoEl.onloadedmetadata = () => {
      const dur = videoEl.duration;
      if (Number.isFinite(dur) && dur > 0) {
        finish({
          duration: dur,
          width: videoEl.videoWidth || 0,
          height: videoEl.videoHeight || 0,
        });
      } else {
        finish(null);
      }
    };

    videoEl.onerror = () => finish(null);
    videoEl.src = url;
  });
}

function parseDurationFromLogs(logs: string): number | null {
  const match = logs.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const sec =
    Number.parseInt(match[1], 10) * 3600 +
    Number.parseInt(match[2], 10) * 60 +
    Number.parseFloat(match[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

function parseDimensionsFromLogs(logs: string): { width: number; height: number } {
  const match = logs.match(/Stream #0:\d+.*Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  if (!match) return { width: 0, height: 0 };
  return {
    width: Number.parseInt(match[1], 10),
    height: Number.parseInt(match[2], 10),
  };
}

export async function probeBrowserVideo(file: File): Promise<VideoMetadata> {
  const htmlProbe = await probeViaHtmlVideo(file);
  if (htmlProbe) {
    return {
      filePath: file.name,
      fileName: file.name,
      dirName: 'Navigateur',
      defaultOutputDir: 'Téléchargements navigateur',
      suggestedPrefix: suggestClipPrefix(file.name),
      duration: htmlProbe.duration,
      sizeBytes: file.size,
      width: htmlProbe.width,
      height: htmlProbe.height,
      videoCodec: 'vidéo navigateur',
      audioCodec: 'auto',
      hasVideo: true,
      hasAudio: true,
    };
  }

  // Fallback for containers the browser <video> tag cannot decode natively (e.g., MKV/AVI).
  const ff = await loadBrowserFfmpeg();
  const mounted = await mountInputFile(ff, file);
  let logs = '';
  const onLog = ({ message }: { message: string }) => {
    logs += `${message}\n`;
  };
  ff.on('log', onLog);

  try {
    await ff.exec(['-i', mounted.inputPath]);
  } catch {
    // expected non-zero exit when no output is specified
  } finally {
    ff.off('log', onLog);
    await mounted.cleanup();
  }

  const duration = parseDurationFromLogs(logs);
  if (!duration) {
    throw new Error(
      'Impossible de lire la durée de cette vidéo dans le navigateur.',
    );
  }
  const dims = parseDimensionsFromLogs(logs);
  const hasAudio = /Stream #0:\d+.*Audio:/i.test(logs);

  return {
    filePath: file.name,
    fileName: file.name,
    dirName: 'Navigateur',
    defaultOutputDir: 'Téléchargements navigateur',
    suggestedPrefix: suggestClipPrefix(file.name),
    duration,
    sizeBytes: file.size,
    width: dims.width,
    height: dims.height,
    videoCodec: 'wasm',
    audioCodec: hasAudio ? 'auto' : null,
    hasVideo: true,
    hasAudio,
  };
}

export interface BrowserSplitOptions {
  file: File;
  video: VideoMetadata;
  targetMinutes: number;
  clipPrefix: string;
  cutMode: BrowserCutMode;
  signal: AbortSignal;
  onUpdate: (job: SplitJob) => void;
}

export async function runBrowserSplit(
  options: BrowserSplitOptions,
): Promise<SplitJob> {
  const { file, video, targetMinutes, clipPrefix, cutMode, signal, onUpdate } =
    options;

  const job: SplitJob = {
    id: crypto.randomUUID(),
    status: 'analyzing',
    progress: 2,
    message: 'Préparation de FFmpeg dans le navigateur…',
    encoder: cutMode === 'fast' ? 'wasm-copy' : 'wasm-x264',
    outputDir: 'Téléchargements navigateur',
    video,
    plannedSegments: [],
    clips: [],
    error: null,
    createdAt: Date.now(),
    finishedAt: null,
  };

  const emit = () => onUpdate({ ...job, clips: [...job.clips] });
  emit();

  const onAbort = () => {
    resetFfmpegSingleton();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  let cleanupMount: (() => Promise<void>) | null = null;
  const createdClips: GeneratedClip[] = [];

  try {
    const ff = await loadBrowserFfmpeg((statusMsg) => {
      job.message = statusMsg;
      emit();
    }, signal);

    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    const mounted = await mountInputFile(ff, file);
    cleanupMount = mounted.cleanup;

    const targetSeconds = targetMinutes * 60;
    const resolvedPrefix =
      sanitizeFilenameSegment(clipPrefix) || video.suggestedPrefix || 'Clip';

    // Pass 1: fast volume calibration on up to 3 minutes
    job.progress = 5;
    job.message = 'Analyse du volume vocal…';
    emit();

    let volLogs = '';
    const onVolLog = ({ message }: { message: string }) => {
      volLogs += `${message}\n`;
    };
    ff.on('log', onVolLog);
    let volCode = 1;
    try {
      volCode = await ff.exec(
        [
          '-i',
          mounted.inputPath,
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
        undefined,
        { signal },
      );
    } finally {
      ff.off('log', onVolLog);
    }

    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    const noAudioDetected =
      volCode !== 0 &&
      /does not contain any stream|matches no streams/i.test(volLogs);

    let primarySilences = [] as ReturnType<typeof parseSilenceDetectOutput>;
    let thresholdDb: number | null = null;

    if (!noAudioDetected && video.hasAudio) {
      const volStats = parseVolumeDetectOutput(volLogs);
      thresholdDb = computeAdaptiveThresholdDb(volStats);

      job.progress = 9;
      job.message = 'Détection des silences dans la parole…';
      emit();

      let silenceLogs = '';
      const onSilLog = ({ message }: { message: string }) => {
        silenceLogs += `${message}\n`;
      };
      const onSilProgress = ({ progress }: { progress: number }) => {
        if (!Number.isFinite(progress)) return;
        const pct = Math.min(24, 9 + Math.round(Math.max(0, Math.min(1, progress)) * 15));
        if (pct > job.progress) {
          job.progress = pct;
          emit();
        }
      };

      ff.on('log', onSilLog);
      ff.on('progress', onSilProgress);
      try {
        const silCode = await ff.exec(
          [
            '-i',
            mounted.inputPath,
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
          undefined,
          { signal },
        );
        if (silCode === 0) {
          primarySilences = parseSilenceDetectOutput(silenceLogs, video.duration);
        }
      } finally {
        ff.off('log', onSilLog);
        ff.off('progress', onSilProgress);
      }
    }

    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    job.progress = 25;
    job.message = 'Calcul des points de coupe sans couper la parole…';
    emit();

    let plan = computeCutPlan(video.duration, targetSeconds, primarySilences);

    if (plan.needsRelaxedPass && thresholdDb !== null) {
      const relaxedNoise = Math.min(-14, Math.round((thresholdDb + 6) * 10) / 10);
      let relaxedLogs = '';
      const onRelLog = ({ message }: { message: string }) => {
        relaxedLogs += `${message}\n`;
      };
      ff.on('log', onRelLog);
      try {
        const relCode = await ff.exec(
          [
            '-i',
            mounted.inputPath,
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
          undefined,
          { signal },
        );
        if (relCode === 0) {
          const relaxedSilences = parseSilenceDetectOutput(
            relaxedLogs,
            video.duration,
          );
          plan = computeCutPlan(
            video.duration,
            targetSeconds,
            primarySilences,
            relaxedSilences,
          );
        }
      } finally {
        ff.off('log', onRelLog);
      }
    }

    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    job.plannedSegments = plan.segments;
    job.status = 'splitting';
    job.progress = 28;
    emit();

    const total = plan.segments.length;
    const tmpOut = '/tmp_clip.mp4';
    let usedEncoder: EncoderKind =
      cutMode === 'fast' ? 'wasm-copy' : 'wasm-x264';

    for (let i = 0; i < total; i++) {
      if (signal.aborted) {
        throw new Error('ABORTED');
      }

      const seg = plan.segments[i];
      job.message = `Découpage aux silences · clip ${seg.index} / ${total}…`;
      job.progress = Math.min(98, 28 + Math.round((i / total) * 70));
      emit();

      const buildCopyArgs = () => [
        '-ss',
        seg.start.toFixed(3),
        '-i',
        mounted.inputPath,
        '-t',
        seg.duration.toFixed(3),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        '+faststart',
        tmpOut,
      ];

      const buildX264Args = () => [
        '-ss',
        seg.start.toFixed(3),
        '-i',
        mounted.inputPath,
        '-t',
        seg.duration.toFixed(3),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        tmpOut,
      ];

      let code = 1;
      if (cutMode === 'fast') {
        code = await ff.exec(buildCopyArgs(), undefined, { signal });
        if (code !== 0 && !signal.aborted) {
          usedEncoder = 'wasm-x264';
          job.encoder = usedEncoder;
          code = await ff.exec(buildX264Args(), undefined, { signal });
        }
      } else {
        usedEncoder = 'wasm-x264';
        code = await ff.exec(buildX264Args(), undefined, { signal });
      }

      if (signal.aborted) {
        throw new Error('ABORTED');
      }

      if (code !== 0) {
        throw new Error(`FFmpeg navigateur a échoué sur le clip ${seg.index}.`);
      }

      const fileData = await ff.readFile(tmpOut);
      await ff.deleteFile(tmpOut).catch(() => {});

      const bytes =
        fileData instanceof Uint8Array
          ? new Uint8Array(fileData)
          : new TextEncoder().encode(fileData);
      const blob = new Blob([bytes.buffer], { type: 'video/mp4' });
      const downloadUrl = URL.createObjectURL(blob);
      const clipName = formatClipFilename(seg.index, total, resolvedPrefix);

      createdClips.push({
        index: seg.index,
        name: clipName,
        path: clipName,
        sizeBytes: blob.size,
        start: seg.start,
        end: seg.end,
        duration: seg.duration,
        plannedDuration: seg.duration,
        cutReason: seg.cutReason,
        blob,
        downloadUrl,
      });

      job.clips = [...createdClips];
      job.encoder = usedEncoder;
      job.progress = Math.min(99, 28 + Math.round(((i + 1) / total) * 70));
      emit();
    }

    job.status = 'done';
    job.progress = 100;
    job.message = `${createdClips.length} clip${createdClips.length > 1 ? 's' : ''} prêt${createdClips.length > 1 ? 's' : ''} sans perte.`;
    job.finishedAt = Date.now();
    emit();
    return job;
  } catch (err) {
    const isAborted =
      signal.aborted || (err instanceof Error && err.message === 'ABORTED');

    if (isAborted) {
      revokeClipUrls(createdClips);
      job.status = 'cancelled';
      job.clips = [];
      job.message = 'Découpage annulé.';
      job.finishedAt = Date.now();
      emit();
      return job;
    }

    revokeClipUrls(createdClips);
    job.status = 'error';
    job.clips = [];
    job.error = err instanceof Error ? err.message : String(err);
    job.message = 'Erreur pendant le découpage.';
    job.finishedAt = Date.now();
    emit();
    return job;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (cleanupMount) {
      await cleanupMount().catch(() => {});
    }
  }
}

export function revokeClipUrls(clips: GeneratedClip[]): void {
  for (const clip of clips) {
    if (clip.downloadUrl) {
      URL.revokeObjectURL(clip.downloadUrl);
    }
  }
}

function triggerAnchorDownload(url: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export function downloadSingleClip(clip: GeneratedClip): void {
  if (!clip.downloadUrl) return;
  triggerAnchorDownload(clip.downloadUrl, clip.name);
}

export async function downloadAllClipsAsZip(
  clips: GeneratedClip[],
  zipBaseName: string,
): Promise<void> {
  const files: Record<string, Uint8Array> = {};
  for (const clip of clips) {
    if (!clip.blob) continue;
    files[clip.name] = new Uint8Array(await clip.blob.arrayBuffer());
  }
  const zipped = zipSync(files, { level: 0 });
  const zipBytes = new Uint8Array(zipped);
  const zipBlob = new Blob([zipBytes.buffer], { type: 'application/zip' });
  const url = URL.createObjectURL(zipBlob);
  const safeName = sanitizeFilenameSegment(zipBaseName) || 'Zap2_clips';
  triggerAnchorDownload(url, `${safeName}_clips.zip`);
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function saveClipsToDirectory(
  clips: GeneratedClip[],
): Promise<number> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: {
        mode?: 'read' | 'readwrite';
      }) => Promise<FileSystemDirectoryHandle>;
    }
  ).showDirectoryPicker;

  if (!picker) {
    throw new Error(
      "L'enregistrement direct dans un dossier n'est pas supporté par ce navigateur.",
    );
  }

  const dirHandle = await picker({ mode: 'readwrite' });
  let saved = 0;

  for (const clip of clips) {
    if (!clip.blob) continue;
    const fileHandle = await dirHandle.getFileHandle(clip.name, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    await writable.write(clip.blob);
    await writable.close();
    saved++;
  }

  return saved;
}
