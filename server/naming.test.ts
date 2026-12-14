import { describe, expect, it } from 'vitest';
import {
  buildClipTitleFromTranscript,
  formatClipFilename,
  isOpaqueFilename,
  sanitizeFilenameSegment,
  suggestClipPrefix,
} from './naming.ts';
import { escapeFfmpegFilterPath } from './whisper.ts';

describe('isOpaqueFilename', () => {
  it('détecte les hash hexadécimaux, UUIDs et suites de chiffres', () => {
    expect(isOpaqueFilename('d854494e9b26eed7ba4f36361399dc76')).toBe(true);
    expect(isOpaqueFilename('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isOpaqueFilename('20261207231540')).toBe(true);
    expect(isOpaqueFilename('')).toBe(true);
  });

  it('reconnaît les noms lisibles normaux', () => {
    expect(isOpaqueFilename('Podcast Entrepreneuriat')).toBe(false);
    expect(isOpaqueFilename('Live TikTok 12 mars')).toBe(false);
    expect(isOpaqueFilename('Cours_01')).toBe(false);
  });
});

describe('sanitizeFilenameSegment', () => {
  it('supprime les caractères interdits Windows, %, guillemets et espaces multiples', () => {
    expect(sanitizeFilenameSegment('  Cours 100%: "Intro"?  ')).toBe(
      'Cours 100 Intro',
    );
    expect(sanitizeFilenameSegment('A/B\\C<D>E|F*G...')).toBe('A B C D E F G');
  });
});

describe('suggestClipPrefix', () => {
  it('retourne Clip pour un nom hash opaque', () => {
    expect(
      suggestClipPrefix('d854494e9b26eed7ba4f36361399dc76.mp4'),
    ).toBe('Clip');
  });

  it('nettoie et tronque à 36 caractères un nom normal', () => {
    expect(suggestClipPrefix('Mon Live Du Soir.mp4')).toBe('Mon Live Du Soir');
    const long = suggestClipPrefix(
      'Une très longue conférence sur la création de produits numériques modernes.mp4',
    );
    expect(long.length).toBeLessThanOrEqual(36);
  });
});

describe('buildClipTitleFromTranscript', () => {
  it('supprime les balises Whisper, hésitations en tête et troncature proprement', () => {
    expect(
      buildClipTitleFromTranscript('[BLANK_AUDIO] Euh, comment créer une communauté ?'),
    ).toBe('Comment créer une communauté');

    expect(
      buildClipTitleFromTranscript(
        'Fans club, fan club, can help create a community to represent the community.',
      ),
    ).toBe('Fans club, fan club, can help create a');
  });

  it('retourne null si le texte ne contient que du bruit ou est trop court', () => {
    expect(buildClipTitleFromTranscript('[BLANK_AUDIO] [Music] ♪ ♪')).toBeNull();
    expect(buildClipTitleFromTranscript('ok')).toBeNull();
  });
});

describe('formatClipFilename', () => {
  it('place le numéro en premier avec padding 2 ou 3 chiffres', () => {
    expect(formatClipFilename(1, 45, 'Clip')).toBe('01 - Clip.mp4');
    expect(formatClipFilename(12, 45, 'Fans club')).toBe('12 - Fans club.mp4');
    expect(formatClipFilename(7, 120, 'Chapitre')).toBe('007 - Chapitre.mp4');
  });
});

describe('escapeFfmpegFilterPath', () => {
  it('échappe correctement le lecteur Windows pour le filtergraph FFmpeg', () => {
    expect(
      escapeFfmpegFilterPath(
        'C:\\Users\\legion\\.cache\\whisper-cpp\\ggml-base-q5_1.bin',
      ),
    ).toBe('C\\\\:/Users/legion/.cache/whisper-cpp/ggml-base-q5_1.bin');
  });
});
