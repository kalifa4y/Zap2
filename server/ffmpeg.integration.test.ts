import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  detectNvencAvailable,
  detectSilences,
  probeVideo,
  splitVideoAtSegments,
} from './ffmpeg.ts';
import { computeCutPlan } from './splitter.ts';

function spawnWait(bin: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: 'pipe' });
    let stderr = '';
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${bin} exited with ${code}: ${stderr.slice(-400)}`));
        return;
      }
      resolve(code);
    });
  });
}

describe('FFmpeg real silence-aware split integration', () => {
  let tempDir = '';
  let sampleVideoPath = '';
  let outputDir = '';

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zap2-test-'));
    sampleVideoPath = path.join(tempDir, 'speech_sample.mp4');
    outputDir = path.join(tempDir, 'clips');

    // Generate a 20s MP4 with 440Hz "speech" and 1s silences at 3-4, 7-8, 11-12, 15-16, 19-20.
    await spawnWait('ffmpeg', [
      '-y',
      '-hide_banner',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=20',
      '-f',
      'lavfi',
      '-i',
      "sine=frequency=440:sample_rate=44100:duration=20,volume='if(between(t,3,4)+between(t,7,8)+between(t,11,12)+between(t,15,16)+between(t,19,20),0,0.4)':eval=frame",
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      sampleVideoPath,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('découpe aux fenêtres de silence (7-8s et 15-16s) sans perte de contenu', async () => {
    const meta = await probeVideo(sampleVideoPath);
    expect(meta.hasVideo).toBe(true);
    expect(meta.hasAudio).toBe(true);
    expect(meta.duration).toBeGreaterThan(19.5);
    expect(meta.duration).toBeLessThan(20.5);

    const silenceRes = await detectSilences(
      meta.filePath,
      meta.duration,
      meta.hasAudio,
    );
    expect(silenceRes.primary.length).toBeGreaterThanOrEqual(4);

    // Target 6s: at 6s audio is active -> extends to silence 7..8s (~7.5s).
    // Next target 7.5 + 6 = 13.5s -> audio is active -> extends to silence 15..16s (~15.5s).
    const plan = computeCutPlan(meta.duration, 6, silenceRes.primary);
    expect(plan.segments).toHaveLength(3);
    expect(plan.segments[0].end).toBeGreaterThanOrEqual(7);
    expect(plan.segments[0].end).toBeLessThanOrEqual(8);
    expect(plan.segments[1].end).toBeGreaterThanOrEqual(15);
    expect(plan.segments[1].end).toBeLessThanOrEqual(16);

    const useNvenc = await detectNvencAvailable();
    const splitRes = await splitVideoAtSegments({
      video: meta,
      segments: plan.segments,
      outputDir,
      useNvenc,
    });

    expect(splitRes.clips).toHaveLength(3);
    expect(splitRes.clips[0].name).toBe('01 - speech_sample.mp4');
    expect(splitRes.clips[1].name).toBe('02 - speech_sample.mp4');
    expect(splitRes.clips[2].name).toBe('03 - speech_sample.mp4');

    // Verify each generated clip is a valid MP4 with both video & audio and exact boundaries.
    let totalClipsDuration = 0;
    for (const clip of splitRes.clips) {
      const clipMeta = await probeVideo(clip.path);
      expect(clipMeta.hasVideo).toBe(true);
      expect(clipMeta.hasAudio).toBe(true);
      totalClipsDuration += clipMeta.duration;
    }

    // Cut 1 must land inside silence 7..8s (within <= 0.35s tolerance)
    expect(splitRes.clips[0].duration).toBeGreaterThanOrEqual(6.8);
    expect(splitRes.clips[0].duration).toBeLessThanOrEqual(8.2);

    // Cut 2 ends inside silence 15..16s => clip 2 duration around ~8s
    const cumAfterClip2 =
      splitRes.clips[0].duration + splitRes.clips[1].duration;
    expect(cumAfterClip2).toBeGreaterThanOrEqual(14.8);
    expect(cumAfterClip2).toBeLessThanOrEqual(16.2);

    // Zero lost content: sum of clip durations == source duration (±0.25s)
    expect(Math.abs(totalClipsDuration - meta.duration)).toBeLessThanOrEqual(
      0.25,
    );
  }, 60_000);
});
