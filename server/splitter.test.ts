import { describe, expect, it } from 'vitest';
import { sanitizeBaseName } from './ffmpeg.ts';
import {
  computeAdaptiveThresholdDb,
  computeCutPlan,
  parseSilenceDetectOutput,
  parseVolumeDetectOutput,
  type SilenceInterval,
} from './splitter.ts';

function makeSilence(start: number, end: number): SilenceInterval {
  return {
    start,
    end,
    duration: end - start,
    midpoint: (start + end) / 2,
  };
}

describe('parseVolumeDetectOutput', () => {
  it('extrait mean_volume et max_volume depuis la sortie FFmpeg', () => {
    const stderr = `
[Parsed_volumedetect_2 @ 000001] n_samples: 320000
[Parsed_volumedetect_2 @ 000001] mean_volume: -24.3 dB
[Parsed_volumedetect_2 @ 000001] max_volume: -3.5 dB
[Parsed_volumedetect_2 @ 000001] histogram_3db: 12
`;
    expect(parseVolumeDetectOutput(stderr)).toEqual({
      meanVolume: -24.3,
      maxVolume: -3.5,
    });
  });

  it('retourne null si les informations de volume sont absentes', () => {
    expect(parseVolumeDetectOutput('aucune donnée audio')).toBeNull();
  });
});

describe('computeAdaptiveThresholdDb', () => {
  it('retourne -32 dB par défaut quand le volume est null', () => {
    expect(computeAdaptiveThresholdDb(null)).toBe(-32);
  });

  it('calcule un seuil adapté pour une voix normale', () => {
    // mean - 10 = -32, max - 28 = -31 => max = -31
    expect(computeAdaptiveThresholdDb({ meanVolume: -22, maxVolume: -3 })).toBe(-31);
  });

  it('borne le seuil à -48 dB pour un micro très faible', () => {
    expect(computeAdaptiveThresholdDb({ meanVolume: -45, maxVolume: -26 })).toBe(-48);
  });

  it('borne le seuil à -20 dB pour un podcast très fort', () => {
    expect(computeAdaptiveThresholdDb({ meanVolume: -8, maxVolume: -0.5 })).toBe(-20);
  });
});

describe('parseSilenceDetectOutput', () => {
  it('parse plusieurs intervalles de silence et clôt un silence ouvert en fin de fichier', () => {
    const stderr = `
[silencedetect @ 000001] silence_start: 3.120
[silencedetect @ 000001] silence_end: 4.080 | silence_duration: 0.960
[silencedetect @ 000001] silence_start: 127.0
[silencedetect @ 000001] silence_end: 128.0 | silence_duration: 1.0
[silencedetect @ 000001] silence_start: 198.5
`;
    const intervals = parseSilenceDetectOutput(stderr, 200);
    expect(intervals).toHaveLength(3);
    expect(intervals[0]).toEqual({
      start: 3.12,
      end: 4.08,
      duration: 0.96,
      midpoint: 3.6,
    });
    expect(intervals[1]).toEqual({
      start: 127,
      end: 128,
      duration: 1,
      midpoint: 127.5,
    });
    expect(intervals[2]).toEqual({
      start: 198.5,
      end: 200,
      duration: 1.5,
      midpoint: 199.25,
    });
  });

  it('ignore les intervalles invalides ou de durée nulle', () => {
    const stderr = `
[silencedetect @ 000001] silence_start: 10
[silencedetect @ 000001] silence_end: 10 | silence_duration: 0
[silencedetect @ 000001] silence_start: 20
[silencedetect @ 000001] silence_end: 19 | silence_duration: -1
`;
    expect(parseSilenceDetectOutput(stderr, 50)).toEqual([]);
  });
});

describe('computeCutPlan', () => {
  it('retourne un seul segment si la vidéo est plus courte que cible + MIN_TAIL', () => {
    const plan = computeCutPlan(125, 120, [makeSilence(60, 61)]);
    expect(plan.needsRelaxedPass).toBe(false);
    expect(plan.segments).toEqual([
      {
        index: 1,
        start: 0,
        end: 125,
        duration: 125,
        cutReason: 'end',
      },
    ]);
  });

  it('prolonge le clip jusqu au prochain silence si quelqu un parle à 120s', () => {
    const silences = [makeSilence(115, 116), makeSilence(127, 128), makeSilence(250, 252)];
    const plan = computeCutPlan(300, 120, silences);

    expect(plan.needsRelaxedPass).toBe(false);
    expect(plan.segments).toHaveLength(3);
    // Clip 1: prolongé à 127.5s (milieu du silence 127..128)
    expect(plan.segments[0]).toEqual({
      index: 1,
      start: 0,
      end: 127.5,
      duration: 127.5,
      cutReason: 'silence',
    });
    // Clip 2: cible 127.5 + 120 = 247.5 => prolongé au silence 250..252 => 251
    expect(plan.segments[1]).toEqual({
      index: 2,
      start: 127.5,
      end: 251,
      duration: 123.5,
      cutReason: 'silence',
    });
    expect(plan.segments[2]).toEqual({
      index: 3,
      start: 251,
      end: 300,
      duration: 49,
      cutReason: 'end',
    });

    const totalSum = plan.segments.reduce((acc, seg) => acc + seg.duration, 0);
    expect(totalSum).toBeCloseTo(300, 6);
  });

  it('coupe proprement dans le silence si 120s tombe déjà pendant un silence', () => {
    const silences = [makeSilence(119.5, 121.5)];
    const plan = computeCutPlan(245, 120, silences);

    expect(plan.needsRelaxedPass).toBe(false);
    expect(plan.segments).toHaveLength(2);
    expect(plan.segments[0].end).toBeGreaterThanOrEqual(120);
    expect(plan.segments[0].end).toBeLessThan(121.5);
    expect(plan.segments[0].cutReason).toBe('silence');
    expect(plan.segments[1].start).toBe(plan.segments[0].end);
    expect(plan.segments[1].end).toBe(245);
  });

  it('demande une passe relaxée si aucun silence primaire n est disponible après ideal', () => {
    const primary: SilenceInterval[] = [makeSilence(40, 41)];
    const firstPass = computeCutPlan(300, 120, primary);
    expect(firstPass.needsRelaxedPass).toBe(true);

    const relaxed: SilenceInterval[] = [makeSilence(134, 134.5)];
    const secondPass = computeCutPlan(300, 120, primary, relaxed);
    expect(secondPass.needsRelaxedPass).toBe(false);
    expect(secondPass.segments[0].end).toBe(134.25);
    expect(secondPass.segments[0].cutReason).toBe('relaxed-silence');
  });

  it('utilise fallback-target quand ni primaire ni relaxé n ont de silence', () => {
    const plan = computeCutPlan(300, 120, [], []);
    expect(plan.needsRelaxedPass).toBe(false);
    expect(plan.segments[0]).toEqual({
      index: 1,
      start: 0,
      end: 120,
      duration: 120,
      cutReason: 'fallback-target',
    });
    expect(plan.segments[1].cutReason).toBe('fallback-target');
    expect(plan.segments[2].cutReason).toBe('end');
  });

  it('fusionne une queue finale inférieure à MIN_TAIL dans le dernier clip', () => {
    // 255s avec cible 120s (MIN_TAIL = 8s).
    // Silence à 249..250 -> midpoint = 249.5, ce qui laisserait 5.5s (< 8s) donc ignoré.
    // Silence à 122..123 -> coupe à 122.5. Reste 132.5s > 128s -> ideal = 242.5.
    // Pas de silence valide avant 255 - 8 = 247s -> fallback à 242.5s ou silence à 244..245.
    const silences = [makeSilence(122, 123), makeSilence(249, 250)];
    const plan = computeCutPlan(255, 120, silences, []);
    const lastSegment = plan.segments[plan.segments.length - 1];
    expect(lastSegment.duration).toBeGreaterThanOrEqual(8);
    expect(lastSegment.end).toBe(255);
  });
});

describe('sanitizeBaseName', () => {
  it('supprime le caractère % et les caractères interdits Windows', () => {
    expect(sanitizeBaseName('Cours 100% gratuit: part 1?')).toBe(
      'Cours 100_ gratuit_ part 1_',
    );
  });
});
