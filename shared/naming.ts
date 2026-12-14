function stripExtension(fileName: string): string {
  const baseName = fileName.split(/[/\\]/).pop() ?? fileName;
  const dotIdx = baseName.lastIndexOf('.');
  return dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
}

/**
 * Detects opaque machine-generated filenames (hex hashes, UUIDs, long numeric IDs).
 */
export function isOpaqueFilename(baseName: string): boolean {
  const trimmed = baseName.trim();
  if (trimmed.length === 0) return true;
  if (/^[0-9a-f]{16,}$/i.test(trimmed)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return true;
  }
  if (/^\d{10,}$/.test(trimmed)) return true;
  return false;
}

/**
 * Removes Windows-forbidden filename characters, quotes, %, trailing dots/spaces, and collapses whitespace.
 */
export function sanitizeFilenameSegment(text: string): string {
  const cleaned = text
    .replace(/[<>:"/\\|?*%\x00-\x1f]/g, ' ')
    .replace(/[«»“”‘’'"`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned;
}

/**
 * Suggests a readable default clip prefix from the source filename.
 */
export function suggestClipPrefix(fileName: string): string {
  const rawBase = stripExtension(fileName);
  if (isOpaqueFilename(rawBase)) {
    return 'Clip';
  }
  const cleaned = sanitizeFilenameSegment(rawBase);
  if (cleaned.length < 2) {
    return 'Clip';
  }
  if (cleaned.length <= 36) {
    return cleaned;
  }
  const cut = cleaned.slice(0, 36);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= 12 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Converts a Whisper snippet transcript into a short, clean Windows-safe title.
 */
export function buildClipTitleFromTranscript(
  transcript: string,
  maxLength = 48,
): string | null {
  let text = transcript
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/♪[^♪]*♪/g, ' ')
    .replace(/♪/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading punctuation and common filler hesitations when followed by more words.
  text = text.replace(/^[,.;:!?…\-\s]+/, '');
  text = text.replace(
    /^(?:euh+|ben|bah|hum+|uh+|um+|ah+|eh+)(?:[,.;:!?…\-\s]+)+(?=\S)/i,
    '',
  );

  // Strip trailing punctuation and sanitize Windows forbidden characters.
  text = text.replace(/[,.;:!?…\-\s]+$/, '');
  text = sanitizeFilenameSegment(text);
  text = text.replace(/[,.;:!?…\-\s]+$/, '').trim();

  const alnumCount = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alnumCount < 3) {
    return null;
  }

  if (text.length > maxLength) {
    const slice = text.slice(0, maxLength);
    const lastSpace = slice.lastIndexOf(' ');
    text = (lastSpace >= Math.floor(maxLength * 0.45) ? slice.slice(0, lastSpace) : slice)
      .replace(/[,.;:!?…\-\s]+$/, '')
      .trim();
  }

  if ((text.match(/[\p{L}\p{N}]/gu) ?? []).length < 3) {
    return null;
  }

  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Formats a clip filename with leading zero-padded index: "01 - Label.mp4".
 */
export function formatClipFilename(
  index: number,
  totalCount: number,
  label: string,
  ext = '.mp4',
): string {
  const digits = totalCount >= 100 ? 3 : 2;
  const num = String(index).padStart(digits, '0');
  const safeLabel = sanitizeFilenameSegment(label) || 'Clip';
  return `${num} - ${safeLabel}${ext}`;
}
