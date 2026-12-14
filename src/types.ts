export type CutReason = 'silence' | 'relaxed-silence' | 'fallback-target' | 'end';

export type RuntimeMode = 'detecting' | 'local' | 'browser';

export type BrowserCutMode = 'fast' | 'exact';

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
}

export interface CutSegment {
  index: number;
  start: number;
  end: number;
  duration: number;
  cutReason: CutReason;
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
  cutReason: CutReason;
  blob?: Blob;
  downloadUrl?: string;
}

export type JobStatus =
  | 'queued'
  | 'analyzing'
  | 'splitting'
  | 'naming'
  | 'done'
  | 'cancelled'
  | 'error';

export type EncoderKind =
  | 'h264_nvenc'
  | 'libx264'
  | 'copy'
  | 'wasm-copy'
  | 'wasm-x264';

export interface SplitJob {
  id: string;
  status: JobStatus;
  progress: number;
  message: string;
  encoder: EncoderKind | null;
  outputDir: string;
  video: VideoMetadata;
  plannedSegments: CutSegment[];
  clips: GeneratedClip[];
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface HealthStatus {
  ok: boolean;
  ffmpeg: boolean;
  nvenc: boolean;
}
