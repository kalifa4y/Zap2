import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  FileArchive,
  FileVideo,
  FolderOpen,
  HardDrive,
  Loader2,
  Lock,
  Minus,
  Plus,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  downloadAllClipsAsZip,
  downloadSingleClip,
  probeBrowserVideo,
  revokeClipUrls,
  runBrowserSplit,
  saveClipsToDirectory,
} from './engine/browserEngine.ts';
import type {
  BrowserCutMode,
  CutReason,
  GeneratedClip,
  HealthStatus,
  RuntimeMode,
  SplitJob,
  VideoMetadata,
} from './types.ts';
import { formatBytes, formatDuration, formatMinutesLabel } from './utils/format.ts';

const PRESET_MINUTES = [1, 2, 3, 5, 10] as const;

function cutReasonLabel(reason: CutReason): string {
  switch (reason) {
    case 'silence':
      return 'Coupé au silence';
    case 'relaxed-silence':
      return 'Pause courte';
    case 'fallback-target':
      return 'Marque cible';
    case 'end':
      return 'Fin de vidéo';
  }
}

function encoderLabel(encoder: SplitJob['encoder']): string {
  if (encoder === 'h264_nvenc') return 'NVENC GPU';
  if (encoder === 'libx264') return 'CPU x264';
  if (encoder === 'copy') return 'Copie directe';
  if (encoder === 'wasm-copy') return 'WASM Rapide';
  if (encoder === 'wasm-x264') return 'WASM x264';
  return 'Initialisation';
}

export default function App() {
  const [mode, setMode] = useState<RuntimeMode>('detecting');
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [video, setVideo] = useState<VideoMetadata | null>(null);
  const [browserFile, setBrowserFile] = useState<File | null>(null);
  const [outputDir, setOutputDir] = useState<string>('');
  const [targetMinutes, setTargetMinutes] = useState<number>(2);
  const [clipPrefix, setClipPrefix] = useState<string>('Clip');
  const [autoTitle, setAutoTitle] = useState<boolean>(false);
  const [browserCutMode, setBrowserCutMode] = useState<BrowserCutMode>('fast');
  const [manualPath, setManualPath] = useState<string>('');
  const [isPickingFile, setIsPickingFile] = useState<boolean>(false);
  const [isPickingFolder, setIsPickingFolder] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [isProbing, setIsProbing] = useState<boolean>(false);
  const [isStarting, setIsStarting] = useState<boolean>(false);
  const [isZipping, setIsZipping] = useState<boolean>(false);
  const [savedDirCount, setSavedDirCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<SplitJob | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const clipsForCleanupRef = useRef<GeneratedClip[]>([]);

  const supportsDirectoryPicker =
    typeof window !== 'undefined' && 'showDirectoryPicker' in window;

  function stopJobTracking() {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    browserAbortRef.current?.abort();
    browserAbortRef.current = null;
  }

  useEffect(() => {
    clipsForCleanupRef.current = job?.clips ?? [];
  }, [job?.clips]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1500);

    fetch('/api/health', { signal: controller.signal })
      .then(async (res) => {
        const contentType = res.headers.get('content-type') ?? '';
        if (!res.ok || !contentType.includes('application/json')) {
          throw new Error('Not local API');
        }
        const data = (await res.json()) as HealthStatus;
        if (active && data?.ok === true && data?.ffmpeg === true) {
          setHealth(data);
          setMode('local');
        } else if (active) {
          setMode('browser');
        }
      })
      .catch(() => {
        if (active) {
          setMode('browser');
        }
      })
      .finally(() => {
        window.clearTimeout(timer);
      });

    const preventDrop = (e: globalThis.DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener('dragover', preventDrop);
    window.addEventListener('drop', preventDrop);

    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('dragover', preventDrop);
      window.removeEventListener('drop', preventDrop);
      stopJobTracking();
      revokeClipUrls(clipsForCleanupRef.current);
    };
  }, []);

  const isRunning =
    job !== null &&
    (job.status === 'queued' ||
      job.status === 'analyzing' ||
      job.status === 'splitting' ||
      job.status === 'naming');

  const estimatedClips = useMemo(() => {
    if (!video || !Number.isFinite(targetMinutes) || targetMinutes <= 0) {
      return 0;
    }
    const targetSec = targetMinutes * 60;
    const minTail = Math.min(8, targetSec * 0.15);
    if (video.duration <= targetSec + minTail) return 1;
    return Math.max(1, Math.ceil(video.duration / targetSec));
  }, [video, targetMinutes]);

  const totalClipsDuration = useMemo(() => {
    if (!job || job.clips.length === 0) return 0;
    return job.clips.reduce((acc, clip) => acc + clip.duration, 0);
  }, [job]);

  function applySelectedVideo(nextVideo: VideoMetadata, nextFile: File | null = null) {
    revokeClipUrls(clipsForCleanupRef.current);
    setVideo(nextVideo);
    setBrowserFile(nextFile);
    setOutputDir(nextVideo.defaultOutputDir);
    setClipPrefix(nextVideo.suggestedPrefix || 'Clip');
    setManualPath(nextVideo.filePath);
    setSavedDirCount(null);
    setJob(null);
    setError(null);
  }

  async function handleBrowserFileSelected(file: File) {
    if (isUploading || isRunning) return;
    setError(null);
    setIsUploading(true);
    try {
      const meta = await probeBrowserVideo(file);
      applySelectedVideo(meta, file);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Impossible de lire cette vidéo.',
      );
    } finally {
      setIsUploading(false);
    }
  }

  function handleBrowserInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void handleBrowserFileSelected(file);
    }
  }

  async function handlePickFile() {
    if (isPickingFile || isUploading || isRunning) return;
    if (mode === 'browser') {
      browserFileInputRef.current?.click();
      return;
    }

    setError(null);
    setIsPickingFile(true);
    try {
      const res = await fetch('/api/pick-file', { method: 'POST' });
      const data = (await res.json()) as {
        cancelled?: boolean;
        video?: VideoMetadata;
        error?: string;
      };
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Impossible de charger la vidéo.');
      }
      if (!data.cancelled && data.video) {
        applySelectedVideo(data.video);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur de sélection.');
    } finally {
      setIsPickingFile(false);
    }
  }

  async function handleCancelDialog() {
    try {
      await fetch('/api/cancel-dialog', { method: 'POST' });
    } catch {
      // ignore
    } finally {
      setIsPickingFile(false);
    }
  }

  async function handleDroppedFile(file: File) {
    if (isUploading || isRunning || isPickingFile) return;
    if (mode === 'browser') {
      await handleBrowserFileSelected(file);
      return;
    }

    setError(null);
    setIsUploading(true);
    try {
      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = (await res.json()) as {
        video?: VideoMetadata;
        error?: string;
      };
      if (!res.ok || !data.video) {
        throw new Error(data.error || 'Impossible de charger la vidéo déposée.');
      }
      applySelectedVideo(data.video);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors du dépôt.');
    } finally {
      setIsUploading(false);
    }
  }

  function handleZoneDragOver(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!isRunning && !isUploading) {
      setIsDragging(true);
    }
  }

  function handleZoneDragLeave(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }

  function handleZoneDrop(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isRunning || isUploading) return;
    const dropped = e.dataTransfer?.files?.[0];
    if (dropped) {
      void handleDroppedFile(dropped);
    }
  }

  async function handleProbeManualPath(e: FormEvent) {
    e.preventDefault();
    const trimmed = manualPath.trim().replace(/^"|"$/g, '');
    if (!trimmed || isProbing || isRunning) return;

    setError(null);
    setIsProbing(true);
    try {
      const res = await fetch('/api/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: trimmed }),
      });
      const data = (await res.json()) as {
        video?: VideoMetadata;
        error?: string;
      };
      if (!res.ok || !data.video) {
        throw new Error(data.error || "Impossible d'analyser ce fichier.");
      }
      applySelectedVideo(data.video);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Fichier invalide.');
    } finally {
      setIsProbing(false);
    }
  }

  async function handlePickFolder() {
    if (isPickingFolder || isRunning) return;
    setError(null);
    setIsPickingFolder(true);
    try {
      const res = await fetch('/api/pick-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initialDir: outputDir || video?.dirName }),
      });
      const data = (await res.json()) as {
        cancelled?: boolean;
        folderPath?: string;
        error?: string;
      };
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Impossible de choisir le dossier.');
      }
      if (!data.cancelled && data.folderPath) {
        setOutputDir(data.folderPath);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur de dossier.');
    } finally {
      setIsPickingFolder(false);
    }
  }

  function updateMinutes(next: number) {
    if (!Number.isFinite(next)) return;
    const clamped = Math.min(240, Math.max(0.25, Math.round(next * 100) / 100));
    setTargetMinutes(clamped);
  }

  function applyJobSnapshot(snapshot: SplitJob) {
    setJob(snapshot);
    if (
      snapshot.status === 'done' ||
      snapshot.status === 'cancelled' ||
      snapshot.status === 'error'
    ) {
      stopJobTracking();
      if (snapshot.status === 'error' && snapshot.error) {
        setError(snapshot.error);
      }
    }
  }

  async function pollJobOnce(jobId: string) {
    try {
      const res = await fetch(`/api/jobs/${jobId}`);
      if (!res.ok) return;
      const data = (await res.json()) as { job?: SplitJob };
      if (data.job) {
        applyJobSnapshot(data.job);
      }
    } catch {
      // ignore transient poll errors
    }
  }

  function subscribeToJob(jobId: string) {
    stopJobTracking();
    const es = new EventSource(`/api/jobs/${jobId}/events`);
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      try {
        const snapshot = JSON.parse(event.data) as SplitJob;
        applyJobSnapshot(snapshot);
      } catch {
        // ignore malformed event
      }
    };

    es.onerror = () => {
      es.close();
      if (eventSourceRef.current === es) {
        eventSourceRef.current = null;
      }
      void pollJobOnce(jobId);
    };

    pollTimerRef.current = window.setInterval(() => {
      void pollJobOnce(jobId);
    }, 1000);
  }

  async function handleStartSplit() {
    if (!video || isStarting || isRunning) return;
    setError(null);
    setSavedDirCount(null);

    if (mode === 'browser') {
      if (!browserFile) {
        setError('Veuillez sélectionner une vidéo.');
        return;
      }
      revokeClipUrls(clipsForCleanupRef.current);
      const controller = new AbortController();
      browserAbortRef.current = controller;

      const finalJob = await runBrowserSplit({
        file: browserFile,
        video,
        targetMinutes,
        clipPrefix,
        cutMode: browserCutMode,
        signal: controller.signal,
        onUpdate: (snapshot) => {
          setJob(snapshot);
        },
      });

      if (browserAbortRef.current === controller) {
        browserAbortRef.current = null;
      }
      if (finalJob.status === 'error' && finalJob.error) {
        setError(finalJob.error);
      }
      return;
    }

    setIsStarting(true);
    try {
      const res = await fetch('/api/split', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: video.filePath,
          targetMinutes,
          outputDir,
          clipPrefix,
          autoTitle,
        }),
      });
      const data = (await res.json()) as {
        job?: SplitJob;
        error?: string;
      };
      if (!res.ok || !data.job) {
        throw new Error(data.error || 'Impossible de démarrer le découpage.');
      }
      setJob(data.job);
      subscribeToJob(data.job.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur de lancement.');
    } finally {
      setIsStarting(false);
    }
  }

  async function handleCancel() {
    if (!job || !isRunning) return;
    if (mode === 'browser') {
      browserAbortRef.current?.abort();
      return;
    }
    try {
      await fetch(`/api/jobs/${job.id}/cancel`, { method: 'POST' });
    } catch {
      // ignore
    }
  }

  async function handleOpenFolder(targetPath: string) {
    setError(null);
    try {
      const res = await fetch('/api/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath: targetPath }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok || data.error) {
        throw new Error(data.error || "Impossible d'ouvrir le dossier.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur Explorateur.');
    }
  }

  async function handleDownloadZip() {
    if (!job || job.clips.length === 0 || isZipping) return;
    setError(null);
    setIsZipping(true);
    try {
      await downloadAllClipsAsZip(job.clips, clipPrefix || video?.suggestedPrefix || 'Zap2');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Impossible de créer l’archive ZIP.',
      );
    } finally {
      setIsZipping(false);
    }
  }

  async function handleSaveToDirectory() {
    if (!job || job.clips.length === 0) return;
    setError(null);
    try {
      const count = await saveClipsToDirectory(job.clips);
      setSavedDirCount(count);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : "Impossible d'enregistrer dans ce dossier.",
      );
    }
  }

  function handleResetForNewVideo() {
    stopJobTracking();
    revokeClipUrls(clipsForCleanupRef.current);
    setVideo(null);
    setBrowserFile(null);
    setOutputDir('');
    setClipPrefix('Clip');
    setManualPath('');
    setSavedDirCount(null);
    setJob(null);
    setError(null);
  }

  return (
    <div className="min-h-screen bg-[#000000] text-[#f0fdf4] selection:bg-[#08EB08] selection:text-[#000000]">
      <input
        ref={browserFileInputRef}
        type="file"
        accept="video/*"
        onChange={handleBrowserInputChange}
        className="hidden"
      />

      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6 sm:py-12">
        {/* En-tête compact */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1e2621] pb-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#1e2621] bg-[#0d120f] text-[#08EB08]">
              <Scissors className="h-5 w-5" />
            </div>
            <div>
              <h1 className="font-heading text-2xl font-bold tracking-tight text-[#f0fdf4]">
                Zap2
              </h1>
              <p className="text-sm text-[#8c9e91]">
                Découpe vidéo au silence · Sans perte
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            {mode === 'detecting' ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1e2621] bg-[#0d120f] px-3 py-1 text-[#8c9e91]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Vérification…
              </span>
            ) : mode === 'local' ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1e2621] bg-[#0d120f] px-3 py-1 text-[#f0fdf4]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#08EB08]" />
                  FFmpeg local
                </span>
                {health?.nvenc && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1e2621] bg-[#0d120f] px-3 py-1 text-[#8c9e91]">
                    <Cpu className="h-3.5 w-3.5 text-[#08EB08]" />
                    GPU NVENC
                  </span>
                )}
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1e2621] bg-[#0d120f] px-3 py-1 text-[#f0fdf4]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#08EB08]" />
                  FFmpeg navigateur
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1e2621] bg-[#0d120f] px-3 py-1 text-[#8c9e91]">
                  <Lock className="h-3.5 w-3.5 text-[#08EB08]" />
                  100 % privé
                </span>
              </>
            )}
          </div>
        </header>

        {/* Message d'erreur global */}
        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-xl border border-red-500/40 bg-red-950/30 px-4 py-3 text-sm text-red-200"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Fermer l'alerte"
              className="rounded p-1 text-red-300 transition-colors hover:bg-red-900/40 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Section 1 : Source vidéo */}
        <section
          onDragOver={handleZoneDragOver}
          onDragLeave={handleZoneDragLeave}
          onDrop={handleZoneDrop}
          className={`rounded-xl border bg-[#0d120f] p-5 transition-colors sm:p-6 ${
            isDragging ? 'border-[#08EB08]' : 'border-[#1e2621]'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-heading text-base font-semibold text-[#f0fdf4]">
              1. Vidéo source
            </h2>
            {video && !isRunning && (
              <div className="flex items-center gap-3">
                {mode === 'local' && isPickingFile && (
                  <button
                    type="button"
                    onClick={handleCancelDialog}
                    className="text-xs font-medium text-[#8c9e91] transition-colors hover:text-[#f0fdf4]"
                  >
                    Annuler la sélection
                  </button>
                )}
                <button
                  type="button"
                  onClick={handlePickFile}
                  disabled={isPickingFile || isUploading}
                  className="cursor-pointer text-xs font-medium text-[#08EB08] transition-colors hover:text-[#06c406] disabled:opacity-50"
                >
                  {isPickingFile ? 'Ouverture…' : 'Changer de vidéo'}
                </button>
              </div>
            )}
          </div>

          {!video ? (
            <div className="mt-4 flex flex-col gap-4">
              <button
                type="button"
                onClick={handlePickFile}
                disabled={isPickingFile || isUploading || mode === 'detecting'}
                className={`flex w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#08EB08] disabled:cursor-not-allowed disabled:opacity-50 ${
                  isDragging
                    ? 'border-[#08EB08] bg-[#101712]'
                    : 'border-[#1e2621] bg-[#121a14] hover:border-[#08EB08]/60 hover:bg-[#101712]'
                }`}
              >
                <div className="flex h-12 w-12 items-center justify-center rounded-full border border-[#1e2621] bg-[#0d120f] text-[#08EB08]">
                  {isPickingFile || isUploading ? (
                    <Loader2 className="h-6 w-6 animate-spin" />
                  ) : (
                    <FileVideo className="h-6 w-6" />
                  )}
                </div>
                <div>
                  <span className="font-heading block text-base font-semibold text-[#f0fdf4]">
                    {isUploading
                      ? 'Analyse de la vidéo…'
                      : isPickingFile
                        ? 'Sélection dans Windows…'
                        : 'Choisir une vidéo ou glisser-déposer ici'}
                  </span>
                  <span className="mt-1 block text-xs text-[#8c9e91]">
                    {mode === 'browser'
                      ? 'MP4, MOV, MKV, WEBM · Traitement 100 % sur votre appareil, sans upload'
                      : 'MP4, MKV, MOV, AVI, WEBM · Lecture directe sur disque sans copie'}
                  </span>
                </div>
              </button>

              {mode === 'local' && isPickingFile && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={handleCancelDialog}
                    className="text-xs font-medium text-[#8c9e91] underline-offset-2 transition-colors hover:text-[#f0fdf4] hover:underline"
                  >
                    Annuler la sélection
                  </button>
                </div>
              )}

              {mode === 'local' && (
                <form
                  onSubmit={handleProbeManualPath}
                  className="flex flex-col gap-2 sm:flex-row"
                >
                  <input
                    type="text"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    placeholder="Ou collez le chemin complet (ex. C:\Videos\cours.mp4)"
                    aria-label="Chemin complet de la vidéo"
                    className="flex-1 rounded-lg border border-[#1e2621] bg-[#000000] px-3.5 py-2 text-sm text-[#f0fdf4] placeholder-[#526357] focus:border-[#08EB08] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!manualPath.trim() || isProbing}
                    className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-[#1e2621] bg-[#121a14] px-4 py-2 text-sm font-medium text-[#f0fdf4] transition-colors hover:border-[#08EB08]/50 hover:text-[#08EB08] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isProbing && <Loader2 className="h-4 w-4 animate-spin" />}
                    Charger
                  </button>
                </form>
              )}
            </div>
          ) : (
            <div className="mt-4 flex flex-col gap-3 rounded-lg border border-[#162019] bg-[#121a14] p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-heading text-base font-semibold text-[#f0fdf4]">
                    {video.fileName}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-[#526357]">
                    {mode === 'browser'
                      ? 'Fichier monté localement dans le navigateur (zéro upload)'
                      : video.filePath}
                  </p>
                </div>
                <span className="shrink-0 rounded-md border border-[#1e2621] bg-[#0d120f] px-2.5 py-1 font-heading text-sm font-semibold text-[#08EB08] tabular-nums">
                  {formatDuration(video.duration)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[#1e2621] pt-3 text-xs text-[#8c9e91]">
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <HardDrive className="h-3.5 w-3.5 text-[#526357]" />
                  {formatBytes(video.sizeBytes)}
                </span>
                {video.width > 0 && video.height > 0 && (
                  <span className="tabular-nums">
                    {video.width} × {video.height}
                    {mode === 'local' ? ` (${video.videoCodec})` : ''}
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5">
                  {video.hasAudio ? (
                    <>
                      <Volume2 className="h-3.5 w-3.5 text-[#08EB08]" />
                      {mode === 'local'
                        ? `Audio détecté (${video.audioCodec ?? 'ok'})`
                        : 'Audio détecté'}
                    </>
                  ) : (
                    <>
                      <VolumeX className="h-3.5 w-3.5 text-[#526357]" />
                      Sans piste audio
                    </>
                  )}
                </span>
              </div>
            </div>
          )}
        </section>

        {/* Section 2 : Durée par clip & nommage */}
        <section className="rounded-xl border border-[#1e2621] bg-[#0d120f] p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-heading text-base font-semibold text-[#f0fdf4]">
              2. Durée cible par clip
            </h2>
            {video && (
              <span className="font-heading text-xs font-medium text-[#8c9e91] tabular-nums">
                Estimation : ~{estimatedClips} clip{estimatedClips > 1 ? 's' : ''}
              </span>
            )}
          </div>

          <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updateMinutes(targetMinutes - 0.5)}
                disabled={isRunning || targetMinutes <= 0.25}
                aria-label="Diminuer la durée"
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg border border-[#1e2621] bg-[#121a14] text-[#f0fdf4] transition-colors hover:border-[#08EB08]/60 hover:text-[#08EB08] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Minus className="h-4 w-4" />
              </button>

              <div className="relative flex items-center">
                <input
                  type="number"
                  min={0.25}
                  max={240}
                  step={0.5}
                  value={targetMinutes}
                  disabled={isRunning}
                  onChange={(e) => {
                    const parsed = Number.parseFloat(e.target.value);
                    if (Number.isFinite(parsed)) {
                      setTargetMinutes(parsed);
                    }
                  }}
                  onBlur={() => updateMinutes(targetMinutes)}
                  aria-label="Durée en minutes"
                  className="h-10 w-24 rounded-lg border border-[#1e2621] bg-[#000000] pr-9 pl-3 text-center font-heading text-lg font-bold text-[#f0fdf4] tabular-nums focus:border-[#08EB08] focus:outline-none disabled:opacity-60"
                />
                <span className="pointer-events-none absolute right-3 text-xs font-medium text-[#8c9e91]">
                  min
                </span>
              </div>

              <button
                type="button"
                onClick={() => updateMinutes(targetMinutes + 0.5)}
                disabled={isRunning || targetMinutes >= 240}
                aria-label="Augmenter la durée"
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg border border-[#1e2621] bg-[#121a14] text-[#f0fdf4] transition-colors hover:border-[#08EB08]/60 hover:text-[#08EB08] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              {PRESET_MINUTES.map((preset) => {
                const active = Math.abs(targetMinutes - preset) < 0.01;
                return (
                  <button
                    key={preset}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setTargetMinutes(preset)}
                    className={`cursor-pointer rounded-lg border px-3 py-1.5 font-heading text-xs font-semibold tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      active
                        ? 'border-[#08EB08] bg-[#08EB08]/15 text-[#08EB08]'
                        : 'border-[#1e2621] bg-[#121a14] text-[#8c9e91] hover:border-[#08EB08]/40 hover:text-[#f0fdf4]'
                    }`}
                  >
                    {preset} min
                  </button>
                );
              })}
            </div>
          </div>

          <p className="mt-4 flex items-start gap-2 rounded-lg border border-[#162019] bg-[#101712] px-3.5 py-2.5 text-xs leading-relaxed text-[#8c9e91]">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#08EB08]" />
            <span>
              Aucune parole coupée : si quelqu&apos;un parle à la marque des{' '}
              <strong className="font-semibold text-[#f0fdf4]">
                {formatMinutesLabel(targetMinutes)}
              </strong>
              , le clip continue jusqu&apos;au prochain silence. Rien n&apos;est
              supprimé.
            </span>
          </p>

          <div className="mt-4 flex flex-col gap-3 border-t border-[#1e2621] pt-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-1 items-center gap-3">
                <label
                  htmlFor="clip-prefix-input"
                  className="shrink-0 text-xs font-medium text-[#8c9e91]"
                >
                  Nom des clips
                </label>
                <input
                  id="clip-prefix-input"
                  type="text"
                  value={clipPrefix}
                  disabled={isRunning}
                  onChange={(e) => setClipPrefix(e.target.value)}
                  placeholder="Clip"
                  className="w-full max-w-xs rounded-lg border border-[#1e2621] bg-[#000000] px-3 py-1.5 text-sm text-[#f0fdf4] placeholder-[#526357] focus:border-[#08EB08] focus:outline-none disabled:opacity-50"
                />
              </div>

              {mode === 'local' ? (
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#f0fdf4] select-none">
                  <input
                    type="checkbox"
                    checked={autoTitle}
                    disabled={isRunning || (video !== null && !video.hasAudio)}
                    onChange={(e) => setAutoTitle(e.target.checked)}
                    className="h-4 w-4 cursor-pointer rounded border border-[#1e2621] bg-[#000000] accent-[#08EB08] disabled:cursor-not-allowed disabled:opacity-40"
                  />
                  <span>Titre auto depuis la voix (Whisper local)</span>
                </label>
              ) : (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => setBrowserCutMode('fast')}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                      browserCutMode === 'fast'
                        ? 'border-[#08EB08] bg-[#08EB08]/15 text-[#08EB08]'
                        : 'border-[#1e2621] bg-[#121a14] text-[#8c9e91] hover:text-[#f0fdf4]'
                    }`}
                  >
                    Rapide (sans perte)
                  </button>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => setBrowserCutMode('exact')}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                      browserCutMode === 'exact'
                        ? 'border-[#08EB08] bg-[#08EB08]/15 text-[#08EB08]'
                        : 'border-[#1e2621] bg-[#121a14] text-[#8c9e91] hover:text-[#f0fdf4]'
                    }`}
                  >
                    Précis (frame exacte)
                  </button>
                </div>
              )}
            </div>

            <p className="text-xs text-[#8c9e91]">
              Aperçu :{' '}
              <span className="font-heading font-medium text-[#f0fdf4]">
                {mode === 'local' && autoTitle && (!video || video.hasAudio)
                  ? '01 - Titre parlé du clip.mp4'
                  : `01 - ${clipPrefix.trim() || 'Clip'}.mp4`}
              </span>
            </p>
          </div>

          {mode === 'local' && video && (
            <div className="mt-4 flex flex-col justify-between gap-2 border-t border-[#1e2621] pt-4 sm:flex-row sm:items-center">
              <div className="min-w-0">
                <span className="block text-xs text-[#8c9e91]">
                  Dossier de sortie
                </span>
                <span className="block truncate text-xs font-medium text-[#f0fdf4]">
                  {outputDir}
                </span>
              </div>
              <button
                type="button"
                onClick={handlePickFolder}
                disabled={isPickingFolder || isRunning}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[#1e2621] bg-[#121a14] px-3 py-1.5 text-xs font-medium text-[#f0fdf4] transition-colors hover:border-[#08EB08]/50 hover:text-[#08EB08] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {isPickingFolder ? 'Ouverture…' : 'Modifier'}
              </button>
            </div>
          )}
        </section>

        {/* Bouton principal ou progression */}
        {!isRunning && job?.status !== 'done' && (
          <button
            type="button"
            onClick={handleStartSplit}
            disabled={!video || isStarting || mode === 'detecting'}
            className="flex w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-[#08EB08] px-6 py-4 font-heading text-base font-bold text-[#000000] shadow-[0_0_24px_rgba(8,235,8,0.18)] transition-all duration-150 hover:bg-[#06c406] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#08EB08] focus-visible:ring-offset-2 focus-visible:ring-offset-[#000000] disabled:cursor-not-allowed disabled:bg-[#121a14] disabled:text-[#526357] disabled:shadow-none"
          >
            {isStarting ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <Scissors className="h-5 w-5" />
            )}
            {isStarting ? 'Démarrage…' : 'Découper la vidéo'}
          </button>
        )}

        {/* Progression en direct */}
        {isRunning && job && (
          <section className="rounded-xl border border-[#1e2621] bg-[#0d120f] p-5 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Loader2 className="h-5 w-5 animate-spin text-[#08EB08]" />
                <div>
                  <p className="font-heading text-sm font-semibold text-[#f0fdf4]">
                    {job.message}
                  </p>
                  <p className="text-xs text-[#8c9e91]">
                    Moteur : {encoderLabel(job.encoder)}
                    {job.plannedSegments.length > 0 &&
                      ` · ${job.plannedSegments.length} clips planifiés`}
                  </p>
                </div>
              </div>
              <span className="font-heading text-lg font-bold text-[#08EB08] tabular-nums">
                {job.progress}%
              </span>
            </div>

            <div className="mt-4 h-2.5 w-full overflow-hidden rounded-full bg-[#121a14]">
              <div
                className="h-full rounded-full bg-[#08EB08] transition-all duration-200 ease-out"
                style={{ width: `${Math.max(3, job.progress)}%` }}
              />
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={handleCancel}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#1e2621] bg-[#121a14] px-3.5 py-1.5 text-xs font-medium text-[#8c9e91] transition-colors hover:border-red-500/50 hover:text-red-300"
              >
                <X className="h-3.5 w-3.5" />
                Annuler
              </button>
            </div>
          </section>
        )}

        {/* État annulé */}
        {job?.status === 'cancelled' && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[#1e2621] bg-[#0d120f] px-4 py-3 text-sm text-[#8c9e91]">
            <span>Découpage annulé. Aucun clip incomplet conservé.</span>
            <button
              type="button"
              onClick={() => setJob(null)}
              className="text-xs font-medium text-[#f0fdf4] hover:text-[#08EB08]"
            >
              Fermer
            </button>
          </div>
        )}

        {/* Résultats */}
        {job?.status === 'done' && (
          <section className="rounded-xl border border-[#08EB08]/40 bg-[#0d120f] p-5 sm:p-6">
            <div className="flex flex-col justify-between gap-4 border-b border-[#1e2621] pb-4 sm:flex-row sm:items-center">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-[#08EB08]" />
                <div>
                  <h2 className="font-heading text-lg font-bold text-[#f0fdf4]">
                    {job.clips.length} clip{job.clips.length > 1 ? 's' : ''} créé
                    {job.clips.length > 1 ? 's' : ''} sans perte
                  </h2>
                  <p className="mt-0.5 text-xs text-[#8c9e91] tabular-nums">
                    Source : {formatDuration(job.video.duration)} · Total des clips :{' '}
                    {formatDuration(totalClipsDuration)} · {encoderLabel(job.encoder)}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {mode === 'local' ? (
                  <button
                    type="button"
                    onClick={() => handleOpenFolder(job.outputDir)}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-[#08EB08] px-4 py-2 font-heading text-sm font-bold text-[#000000] transition-colors hover:bg-[#06c406]"
                  >
                    <FolderOpen className="h-4 w-4" />
                    Ouvrir le dossier
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={handleDownloadZip}
                      disabled={isZipping}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-[#08EB08] px-4 py-2 font-heading text-sm font-bold text-[#000000] transition-colors hover:bg-[#06c406] disabled:opacity-60"
                    >
                      {isZipping ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <FileArchive className="h-4 w-4" />
                      )}
                      {isZipping ? 'Préparation…' : 'Tout télécharger (.zip)'}
                    </button>
                    {supportsDirectoryPicker && (
                      <button
                        type="button"
                        onClick={handleSaveToDirectory}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#1e2621] bg-[#121a14] px-3.5 py-2 text-xs font-medium text-[#f0fdf4] transition-colors hover:border-[#08EB08]/50 hover:text-[#08EB08]"
                      >
                        {savedDirCount !== null ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[#08EB08]" />
                            {savedDirCount} enregistrés
                          </>
                        ) : (
                          <>
                            <FolderOpen className="h-3.5 w-3.5" />
                            Enregistrer dans un dossier
                          </>
                        )}
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={handleResetForNewVideo}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#1e2621] bg-[#121a14] px-3.5 py-2 text-xs font-medium text-[#f0fdf4] transition-colors hover:border-[#08EB08]/50 hover:text-[#08EB08]"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Nouvelle vidéo
                </button>
              </div>
            </div>

            <ul className="mt-4 divide-y divide-[#162019]">
              {job.clips.map((clip) => (
                <li
                  key={clip.name}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="font-heading w-8 shrink-0 text-xs font-semibold text-[#08EB08] tabular-nums">
                      #{String(clip.index).padStart(2, '0')}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[#f0fdf4]">
                        {clip.name}
                      </p>
                      <p className="text-xs text-[#8c9e91] tabular-nums">
                        {formatDuration(clip.start)} → {formatDuration(clip.end)} ·{' '}
                        {cutReasonLabel(clip.cutReason)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-4 text-xs text-[#8c9e91] tabular-nums">
                    <span className="font-heading font-semibold text-[#f0fdf4]">
                      {formatDuration(clip.duration)}
                    </span>
                    <span>{formatBytes(clip.sizeBytes)}</span>
                    {mode === 'browser' && clip.downloadUrl && (
                      <button
                        type="button"
                        onClick={() => downloadSingleClip(clip)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[#1e2621] bg-[#121a14] px-2.5 py-1 font-medium text-[#f0fdf4] transition-colors hover:border-[#08EB08]/50 hover:text-[#08EB08]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Télécharger
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
