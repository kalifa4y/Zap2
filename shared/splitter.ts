export interface SilenceInterval {
  start: number;
  end: number;
  duration: number;
  midpoint: number;
}

export type CutReason = 'silence' | 'relaxed-silence' | 'fallback-target' | 'end';

export interface CutSegment {
  index: number;
  start: number;
  end: number;
  duration: number;
  cutReason: CutReason;
}

export interface VolumeDetectStats {
  meanVolume: number;
  maxVolume: number;
}

export interface CutPlanResult {
  segments: CutSegment[];
  needsRelaxedPass: boolean;
}

/**
 * Extracts mean_volume and max_volume (in dB) from FFmpeg volumedetect stderr output.
 */
export function parseVolumeDetectOutput(stderr: string): VolumeDetectStats | null {
  const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const maxMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!meanMatch || !maxMatch) {
    return null;
  }

  const meanVolume = Number.parseFloat(meanMatch[1]);
  const maxVolume = Number.parseFloat(maxMatch[1]);
  if (!Number.isFinite(meanVolume) || !Number.isFinite(maxVolume)) {
    return null;
  }

  return { meanVolume, maxVolume };
}

/**
 * Computes an adaptive silence threshold in dB clamped to [-48, -20].
 */
export function computeAdaptiveThresholdDb(vol: VolumeDetectStats | null): number {
  if (!vol) {
    return -32;
  }

  const raw = Math.max(vol.meanVolume - 10, vol.maxVolume - 28);
  const clamped = Math.min(-20, Math.max(-48, raw));
  return Math.round(clamped * 10) / 10;
}

/**
 * Parses FFmpeg silencedetect stderr lines into sorted, valid SilenceInterval entries.
 */
export function parseSilenceDetectOutput(
  stderr: string,
  totalDuration: number,
): SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  const lines = stderr.split(/\r?\n/);

  let pendingStart: number | null = null;

  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (startMatch) {
      const parsedStart = Number.parseFloat(startMatch[1]);
      if (Number.isFinite(parsedStart)) {
        pendingStart = Math.max(0, parsedStart);
      }
      continue;
    }

    const endMatch = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/);
    if (endMatch && pendingStart !== null) {
      const parsedEnd = Number.parseFloat(endMatch[1]);
      const clampedEnd = Math.min(totalDuration, parsedEnd);
      if (Number.isFinite(clampedEnd) && clampedEnd > pendingStart) {
        const duration = clampedEnd - pendingStart;
        intervals.push({
          start: pendingStart,
          end: clampedEnd,
          duration,
          midpoint: (pendingStart + clampedEnd) / 2,
        });
      }
      pendingStart = null;
    }
  }

  if (pendingStart !== null && totalDuration > pendingStart) {
    const duration = totalDuration - pendingStart;
    intervals.push({
      start: pendingStart,
      end: totalDuration,
      duration,
      midpoint: (pendingStart + totalDuration) / 2,
    });
  }

  return intervals.sort((a, b) => a.start - b.start);
}

function findCutInSilences(
  silences: SilenceInterval[],
  ideal: number,
  maxCutLimit: number,
): number | null {
  // 1. If the target mark already lands inside a silence interval, cut inside it.
  for (const s of silences) {
    if (s.start <= ideal && s.end > ideal) {
      const safeMargin = Math.min(0.05, s.duration * 0.25);
      const candidate = Math.min(Math.max(ideal, s.midpoint), s.end - safeMargin);
      if (candidate < maxCutLimit) {
        return candidate;
      }
    }
  }

  // 2. Otherwise extend forward until the very next silence midpoint so speech is never cut mid-phrase.
  for (const s of silences) {
    if (s.start >= ideal && s.midpoint < maxCutLimit) {
      return s.midpoint;
    }
  }

  return null;
}

/**
 * Computes contiguous, non-overlapping segments covering [0, totalDuration] with zero lost content.
 */
export function computeCutPlan(
  totalDuration: number,
  targetSeconds: number,
  primarySilences: SilenceInterval[],
  relaxedSilences?: SilenceInterval[],
): CutPlanResult {
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
    throw new Error('La durée totale de la vidéo doit être positive.');
  }
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) {
    throw new Error('La durée cible par clip doit être positive.');
  }

  const minTail = Math.min(8, targetSeconds * 0.15);
  const maxCutLimit = totalDuration - minTail;

  if (totalDuration <= targetSeconds + minTail) {
    return {
      segments: [
        {
          index: 1,
          start: 0,
          end: totalDuration,
          duration: totalDuration,
          cutReason: 'end',
        },
      ],
      needsRelaxedPass: false,
    };
  }

  const segments: CutSegment[] = [];
  let cursor = 0;
  let needsRelaxedPass = false;

  while (totalDuration - cursor > targetSeconds + minTail) {
    const ideal = cursor + targetSeconds;
    let cutTime = findCutInSilences(primarySilences, ideal, maxCutLimit);
    let cutReason: CutReason = 'silence';

    if (cutTime === null) {
      if (relaxedSilences === undefined) {
        needsRelaxedPass = true;
        cutTime = ideal < maxCutLimit ? ideal : null;
        cutReason = 'fallback-target';
      } else {
        const relaxedCut = findCutInSilences(relaxedSilences, ideal, maxCutLimit);
        if (relaxedCut !== null) {
          cutTime = relaxedCut;
          cutReason = 'relaxed-silence';
        } else {
          cutTime = ideal < maxCutLimit ? ideal : null;
          cutReason = 'fallback-target';
        }
      }
    }

    if (cutTime === null || cutTime <= cursor + 1 || cutTime >= maxCutLimit) {
      break;
    }

    segments.push({
      index: segments.length + 1,
      start: cursor,
      end: cutTime,
      duration: cutTime - cursor,
      cutReason,
    });

    cursor = cutTime;
  }

  segments.push({
    index: segments.length + 1,
    start: cursor,
    end: totalDuration,
    duration: totalDuration - cursor,
    cutReason: 'end',
  });

  return { segments, needsRelaxedPass };
}
