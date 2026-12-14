import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import {
  cancelActiveDialog,
  openFolderInExplorer,
  pickOutputFolder,
  pickVideoFile,
} from './dialogs.ts';
import {
  checkFfmpegAvailable,
  detectNvencAvailable,
  detectRelaxedSilences,
  detectSilences,
  probeVideo,
  sanitizeBaseName,
  splitVideoAtSegments,
  type GeneratedClip,
  type VideoMetadata,
} from './ffmpeg.ts';
import { computeCutPlan, type CutSegment } from './splitter.ts';
import { sanitizeFilenameSegment, suggestClipPrefix } from './naming.ts';
import { autoNameClipsWithWhisper } from './whisper.ts';

export type JobStatus =
  | 'queued'
  | 'analyzing'
  | 'splitting'
  | 'naming'
  | 'done'
  | 'cancelled'
  | 'error';

export interface SplitJobPublic {
  id: string;
  status: JobStatus;
  progress: number;
  message: string;
  encoder: 'h264_nvenc' | 'libx264' | 'copy' | null;
  outputDir: string;
  video: VideoMetadata;
  plannedSegments: CutSegment[];
  clips: GeneratedClip[];
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

interface InternalJob extends SplitJobPublic {
  abortController: AbortController;
  listeners: Set<(snapshot: SplitJobPublic) => void>;
}

const jobs = new Map<string, InternalJob>();

function toPublicSnapshot(job: InternalJob): SplitJobPublic {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    encoder: job.encoder,
    outputDir: job.outputDir,
    video: job.video,
    plannedSegments: job.plannedSegments,
    clips: job.clips,
    error: job.error,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}

function notifyJob(job: InternalJob): void {
  const snapshot = toPublicSnapshot(job);
  for (const listener of job.listeners) {
    listener(snapshot);
  }
}

function hasActiveJob(): boolean {
  for (const job of jobs.values()) {
    if (
      job.status === 'queued' ||
      job.status === 'analyzing' ||
      job.status === 'splitting' ||
      job.status === 'naming'
    ) {
      return true;
    }
  }
  return false;
}

async function runSplitPipeline(
  job: InternalJob,
  targetMinutes: number,
  useNvenc: boolean,
  clipPrefix: string,
  autoTitle: boolean,
): Promise<void> {
  const { signal } = job.abortController;
  const targetSeconds = targetMinutes * 60;
  const shouldWhisperName = autoTitle && job.video.hasAudio;

  const mapAnalyzePct = (pct: number) =>
    shouldWhisperName
      ? Math.min(15, 5 + Math.round(pct * 0.1))
      : Math.min(18, 5 + Math.round(pct * 0.13));

  const mapSplitPct = (pct: number) =>
    shouldWhisperName
      ? Math.min(75, 16 + Math.round(pct * 0.59))
      : Math.min(99, 20 + Math.round(pct * 0.79));

  try {
    job.status = 'analyzing';
    job.progress = 5;
    job.message = job.video.hasAudio
      ? 'Analyse audio et détection des silences…'
      : 'Préparation de la découpe (vidéo sans piste audio)…';
    notifyJob(job);

    const silenceResult = await detectSilences(
      job.video.filePath,
      job.video.duration,
      job.video.hasAudio,
      signal,
      (pct) => {
        const nextPct = mapAnalyzePct(pct);
        if (nextPct > job.progress) {
          job.progress = nextPct;
          notifyJob(job);
        }
      },
    );

    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    job.progress = shouldWhisperName ? 15 : 18;
    job.message = 'Calcul des points de coupe sans interrompre la parole…';
    notifyJob(job);

    let plan = computeCutPlan(
      job.video.duration,
      targetSeconds,
      silenceResult.primary,
    );

    if (plan.needsRelaxedPass && silenceResult.thresholdDb !== null) {
      job.message = 'Affinage des pauses courtes…';
      notifyJob(job);
      const relaxed = await detectRelaxedSilences(
        job.video.filePath,
        job.video.duration,
        silenceResult.thresholdDb,
        signal,
      );
      plan = computeCutPlan(
        job.video.duration,
        targetSeconds,
        silenceResult.primary,
        relaxed,
      );
    }

    job.plannedSegments = plan.segments;
    job.status = 'splitting';
    job.progress = shouldWhisperName ? 16 : 20;
    job.message =
      plan.segments.length === 1
        ? 'Durée inférieure à la cible : export sans perte…'
        : `Découpage aux silences · clip 1 / ${plan.segments.length}…`;
    notifyJob(job);

    let lastClipIndex = 1;
    const result = await splitVideoAtSegments({
      video: job.video,
      segments: plan.segments,
      outputDir: job.outputDir,
      clipPrefix,
      useNvenc,
      signal,
      onProgress: (ffmpegPct, encoder, currentSeconds) => {
        const prevEncoder = job.encoder;
        const prevProgress = job.progress;
        const nextPct = mapSplitPct(ffmpegPct);

        let clipIndex = lastClipIndex;
        if (plan.segments.length > 1 && currentSeconds !== undefined) {
          const found = plan.segments.findIndex(
            (seg) => currentSeconds < seg.end,
          );
          clipIndex = found >= 0 ? found + 1 : plan.segments.length;
        }

        if (
          nextPct !== prevProgress ||
          clipIndex !== lastClipIndex ||
          encoder !== prevEncoder
        ) {
          lastClipIndex = clipIndex;
          job.encoder = encoder;
          job.progress = nextPct;
          if (plan.segments.length > 1) {
            job.message = `Découpage aux silences · clip ${clipIndex} / ${plan.segments.length}…`;
          }
          notifyJob(job);
        }
      },
    });

    job.clips = result.clips;
    job.encoder = result.encoder;

    if (shouldWhisperName) {
      job.status = 'naming';
      job.progress = 76;
      job.message = `Nommage auto via Whisper · 0 / ${result.clips.length}…`;
      notifyJob(job);

      try {
        job.clips = await autoNameClipsWithWhisper({
          clips: result.clips,
          clipPrefix,
          signal,
          onStatus: (msg) => {
            job.message = msg;
            notifyJob(job);
          },
          onProgress: (completed, total) => {
            job.progress = Math.min(99, 76 + Math.round((completed / total) * 23));
            job.message = `Nommage auto via Whisper · clip ${completed} / ${total}…`;
            notifyJob(job);
          },
        });
      } catch (namingErr) {
        if (
          signal.aborted ||
          (namingErr instanceof Error && namingErr.message === 'ABORTED')
        ) {
          throw new Error('ABORTED');
        }
        // Keep cleanly numbered clips even if Whisper naming hits a non-abort error.
      }
    }

    job.status = 'done';
    job.progress = 100;
    job.message = `${job.clips.length} clip${job.clips.length > 1 ? 's' : ''} prêt${job.clips.length > 1 ? 's' : ''} sans perte.`;
    job.finishedAt = Date.now();
    notifyJob(job);
  } catch (err) {
    const isAborted =
      signal.aborted ||
      (err instanceof Error && err.message === 'ABORTED');

    if (isAborted) {
      job.status = 'cancelled';
      job.message = 'Découpage annulé.';
      job.finishedAt = Date.now();
      notifyJob(job);
      return;
    }

    job.status = 'error';
    job.error = err instanceof Error ? err.message : String(err);
    job.message = 'Erreur pendant le découpage.';
    job.finishedAt = Date.now();
    notifyJob(job);
  }
}

async function startServer(): Promise<void> {
  const port = Number(process.env.PORT) || 4242;
  const host = '127.0.0.1';

  const [ffmpegReady, nvencReady] = await Promise.all([
    checkFfmpegAvailable(),
    detectNvencAvailable(),
  ]);

  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 * 1024 * 20 });

  app.addContentTypeParser(
    'application/octet-stream',
    (_req, payload, done) => {
      done(null, payload);
    },
  );

  app.get('/api/health', async () => {
    return {
      ok: true,
      ffmpeg: ffmpegReady,
      nvenc: nvencReady,
    };
  });

  app.post('/api/pick-file', async (_req, reply) => {
    try {
      const filePath = await pickVideoFile();
      if (!filePath) {
        return { cancelled: true };
      }
      const video = await probeVideo(filePath);
      return { cancelled: false, video };
    } catch (err) {
      reply.code(400);
      return {
        error: err instanceof Error ? err.message : 'Erreur lors de la sélection',
      };
    }
  });

  app.post<{ Body: { initialDir?: string } }>(
    '/api/pick-folder',
    async (req, reply) => {
      try {
        const folderPath = await pickOutputFolder(req.body?.initialDir);
        if (!folderPath) {
          return { cancelled: true };
        }
        return { cancelled: false, folderPath };
      } catch (err) {
        reply.code(400);
        return {
          error:
            err instanceof Error
              ? err.message
              : 'Impossible de sélectionner le dossier',
        };
      }
    },
  );

  app.post('/api/cancel-dialog', async () => {
    const cancelled = cancelActiveDialog();
    return { ok: true, cancelled };
  });

  app.post('/api/upload', async (req, reply) => {
    const rawHeader = req.headers['x-file-name'];
    const encodedName = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    let originalName = 'video.mp4';
    if (encodedName) {
      try {
        originalName = path.basename(decodeURIComponent(encodedName));
      } catch {
        originalName = path.basename(encodedName);
      }
    }

    const ext = path.extname(originalName) || '.mp4';
    const rawBase = path.extname(originalName)
      ? originalName.slice(0, -ext.length)
      : originalName;
    const safeBase = sanitizeBaseName(rawBase);

    const uploadDir = path.join(os.tmpdir(), 'zap2-uploads');
    await fs.promises.mkdir(uploadDir, { recursive: true });
    const tempPath = path.join(uploadDir, `${Date.now()}_${safeBase}${ext}`);

    try {
      await pipeline(
        req.body as NodeJS.ReadableStream,
        fs.createWriteStream(tempPath),
      );
      const probed = await probeVideo(tempPath);
      const video: VideoMetadata = {
        ...probed,
        fileName: originalName,
        suggestedPrefix: suggestClipPrefix(originalName),
        defaultOutputDir: path.join(
          os.homedir(),
          'Videos',
          'Zap2',
          `${safeBase}_clips`,
        ),
      };
      return { video };
    } catch (err) {
      await fs.promises.unlink(tempPath).catch(() => {});
      reply.code(400);
      return {
        error:
          err instanceof Error
            ? err.message
            : 'Impossible de traiter le fichier déposé.',
      };
    }
  });

  app.post<{ Body: { filePath?: string } }>(
    '/api/probe',
    async (req, reply) => {
      const filePath = req.body?.filePath?.trim();
      if (!filePath) {
        reply.code(400);
        return { error: 'Chemin de fichier manquant.' };
      }
      try {
        const video = await probeVideo(filePath);
        return { video };
      } catch (err) {
        reply.code(400);
        return {
          error:
            err instanceof Error ? err.message : 'Impossible d’analyser la vidéo',
        };
      }
    },
  );

  app.post<{
    Body: {
      filePath?: string;
      targetMinutes?: number;
      outputDir?: string;
      clipPrefix?: string;
      autoTitle?: boolean;
    };
  }>('/api/split', async (req, reply) => {
    if (!ffmpegReady) {
      reply.code(503);
      return { error: 'FFmpeg est introuvable sur cette machine.' };
    }

    if (hasActiveJob()) {
      reply.code(409);
      return { error: 'Un découpage est déjà en cours.' };
    }

    const filePath = req.body?.filePath?.trim();
    if (!filePath) {
      reply.code(400);
      return { error: 'Veuillez sélectionner une vidéo.' };
    }

    const rawMinutes = req.body?.targetMinutes ?? 2;
    const targetMinutes = Number(rawMinutes);
    if (
      !Number.isFinite(targetMinutes) ||
      targetMinutes < 0.25 ||
      targetMinutes > 240
    ) {
      reply.code(400);
      return {
        error: 'La durée cible doit être comprise entre 0.25 et 240 minutes.',
      };
    }

    let video: VideoMetadata;
    try {
      video = await probeVideo(filePath);
    } catch (err) {
      reply.code(400);
      return {
        error: err instanceof Error ? err.message : 'Vidéo invalide.',
      };
    }

    const requestedOut = req.body?.outputDir?.trim();
    const outputDir = requestedOut
      ? path.resolve(requestedOut)
      : video.defaultOutputDir;

    const clipPrefix =
      sanitizeFilenameSegment(req.body?.clipPrefix ?? '') ||
      video.suggestedPrefix ||
      'Clip';
    const autoTitle = Boolean(req.body?.autoTitle);

    const job: InternalJob = {
      id: crypto.randomUUID(),
      status: 'queued',
      progress: 0,
      message: 'Initialisation…',
      encoder: null,
      outputDir,
      video,
      plannedSegments: [],
      clips: [],
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
      abortController: new AbortController(),
      listeners: new Set(),
    };

    jobs.set(job.id, job);
    void runSplitPipeline(job, targetMinutes, nvencReady, clipPrefix, autoTitle);

    return { job: toPublicSnapshot(job) };
  });

  app.get<{ Params: { jobId: string } }>(
    '/api/jobs/:jobId',
    async (req, reply) => {
      const job = jobs.get(req.params.jobId);
      if (!job) {
        reply.code(404);
        return { error: 'Tâche introuvable.' };
      }
      return { job: toPublicSnapshot(job) };
    },
  );

  app.get<{ Params: { jobId: string } }>(
    '/api/jobs/:jobId/events',
    async (req, reply) => {
      const job = jobs.get(req.params.jobId);
      if (!job) {
        reply.code(404);
        return { error: 'Tâche introuvable.' };
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const sendSnapshot = (snapshot: SplitJobPublic) => {
        if (!reply.raw.writableEnded) {
          reply.raw.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        }
      };

      const isTerminal = (status: JobStatus) =>
        status === 'done' || status === 'cancelled' || status === 'error';

      sendSnapshot(toPublicSnapshot(job));

      if (isTerminal(job.status)) {
        reply.raw.end();
        return reply;
      }

      let closed = false;
      const heartbeat = setInterval(() => {
        if (!closed && !reply.raw.writableEnded) {
          reply.raw.write(': ping\n\n');
        }
      }, 15_000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        job.listeners.delete(listener);
      };

      const listener = (snapshot: SplitJobPublic) => {
        sendSnapshot(snapshot);
        if (isTerminal(snapshot.status)) {
          cleanup();
          reply.raw.end();
        }
      };

      job.listeners.add(listener);

      req.raw.on('close', cleanup);

      return reply;
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/jobs/:jobId/cancel',
    async (req, reply) => {
      const job = jobs.get(req.params.jobId);
      if (!job) {
        reply.code(404);
        return { error: 'Tâche introuvable.' };
      }
      job.abortController.abort();
      return { ok: true };
    },
  );

  app.post<{ Body: { folderPath?: string } }>(
    '/api/open-folder',
    async (req, reply) => {
      const folderPath = req.body?.folderPath?.trim();
      if (!folderPath) {
        reply.code(400);
        return { error: 'Dossier manquant.' };
      }
      try {
        await openFolderInExplorer(folderPath);
        return { ok: true };
      } catch (err) {
        reply.code(400);
        return {
          error:
            err instanceof Error
              ? err.message
              : "Impossible d'ouvrir le dossier.",
        };
      }
    },
  );

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(__dirname, '..', 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
    });

    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        reply.code(404);
        return { error: 'Route API introuvable.' };
      }
      return reply.sendFile('index.html');
    });
  }

  try {
    await app.listen({ port, host });
    console.log(
      `Zap2 prêt sur http://${host}:${port} (FFmpeg: ${ffmpegReady ? 'OK' : 'ABSENT'}, NVENC: ${nvencReady ? 'OK' : 'CPU'})`,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EADDRINUSE') {
      console.error(
        `Le port ${port} est déjà utilisé. Zap2 est probablement déjà lancé sur http://${host}:${port}.`,
      );
      process.exit(1);
    }
    throw err;
  }
}

startServer().catch((err) => {
  console.error('Erreur critique au démarrage de Zap2 :', err);
  process.exit(1);
});
