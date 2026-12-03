import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MP4_HLS_ROOT = path.join(os.tmpdir(), 'streamlens-mp4-hls');
const MAX_CACHE_DIRS = 24;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_MP4_BYTES = 500 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 90_000;

const JOB_KEY_RE = /^[a-f0-9]{24}$/;
const SEG_FILE_RE = /^seg_\d{3,6}\.ts$/;

const inflightConversions = new Map<string, Promise<string>>();
let ffmpegAvailablePromise: Promise<boolean> | null = null;

export function isFfmpegAvailable(): Promise<boolean> {
  if (ffmpegAvailablePromise) return ffmpegAvailablePromise;
  ffmpegAvailablePromise = new Promise<boolean>((resolve) => {
    try {
      const child = spawn('ffmpeg', ['-version'], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
  return ffmpegAvailablePromise;
}

export function buildMp4HlsJobKey(url: string, referer?: string): string {
  return crypto
    .createHash('sha256')
    .update(`${url}|${referer ?? ''}`)
    .digest('hex')
    .slice(0, 24);
}

export function resolveMp4HlsSegmentPath(jobKey: string, segFile: string): string | null {
  if (!JOB_KEY_RE.test(jobKey) || !SEG_FILE_RE.test(segFile)) {
    return null;
  }
  const dir = path.join(MP4_HLS_ROOT, jobKey);
  const full = path.join(dir, segFile);
  if (!full.startsWith(dir + path.sep)) {
    return null;
  }
  return full;
}

async function pruneOldCacheDirs(): Promise<void> {
  try {
    await fsp.mkdir(MP4_HLS_ROOT, { recursive: true });
    const entries = await fsp.readdir(MP4_HLS_ROOT, { withFileTypes: true });
    const stats: Array<{ dir: string; mtimeMs: number }> = [];
    const now = Date.now();

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(MP4_HLS_ROOT, ent.name);
      try {
        const st = await fsp.stat(full);
        if (now - st.mtimeMs > CACHE_TTL_MS && !inflightConversions.has(ent.name)) {
          await fsp.rm(full, { recursive: true, force: true });
        } else {
          stats.push({ dir: full, mtimeMs: st.mtimeMs });
        }
      } catch {
        // ignore stat errors
      }
    }

    if (stats.length > MAX_CACHE_DIRS) {
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = stats.slice(0, stats.length - MAX_CACHE_DIRS);
      for (const item of excess) {
        const key = path.basename(item.dir);
        if (!inflightConversions.has(key)) {
          await fsp.rm(item.dir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

function runFfmpegArgs(args: string[], cwd: string): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn('ffmpeg', args, {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', (err) => resolve({ ok: false, stderr: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, stderr: stderr.trim() }));
  });
}

function rewriteLocalPlaylist(rawM3u8: string, jobKey: string): string {
  return rawM3u8
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      if (SEG_FILE_RE.test(trimmed)) {
        return `/api/mp4-hls/seg/${jobKey}/${trimmed}`;
      }
      return line;
    })
    .join('\n');
}

export async function ensureMp4HlsPlaylist(opts: {
  url: string;
  referer?: string;
  headers: Record<string, string>;
}): Promise<{ jobKey: string; playlistText: string }> {
  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('サーバーで ffmpeg が利用できないため HLS 変換を利用できません');
  }

  const jobKey = buildMp4HlsJobKey(opts.url, opts.referer);
  const jobDir = path.join(MP4_HLS_ROOT, jobKey);
  const playlistPath = path.join(jobDir, 'playlist.m3u8');

  // Return cached rewritten playlist if already completed
  try {
    const existing = await fsp.readFile(playlistPath, 'utf8');
    if (existing.includes('#EXTM3U') && existing.includes('#EXT-X-ENDLIST')) {
      const now = new Date();
      void fsp.utimes(jobDir, now, now).catch(() => {});
      return { jobKey, playlistText: existing };
    }
  } catch {
    // not cached yet
  }

  let pending = inflightConversions.get(jobKey);
  if (!pending) {
    pending = (async () => {
      await pruneOldCacheDirs();
      await fsp.mkdir(jobDir, { recursive: true });
      const inputPath = path.join(jobDir, 'input.mp4');

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          const upstreamRes = await fetch(opts.url, {
            method: 'GET',
            headers: opts.headers,
            redirect: 'follow',
            signal: controller.signal,
          });
          if (!upstreamRes.ok || !upstreamRes.body) {
            throw new Error(`動画の取得に失敗しました (HTTP ${upstreamRes.status})`);
          }
          const ct = (upstreamRes.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) {
            throw new Error('動画ではなく HTML ページが返されました');
          }
          const contentLen = Number.parseInt(upstreamRes.headers.get('content-length') || '0', 10);
          if (Number.isFinite(contentLen) && contentLen > MAX_MP4_BYTES) {
            throw new Error('動画サイズが HLS オンデマンド変換の上限 (500MB) を超えています');
          }

          let downloaded = 0;
          const nodeStream = Readable.fromWeb(
            upstreamRes.body as Parameters<typeof Readable.fromWeb>[0],
          );
          nodeStream.on('data', (chunk: Buffer) => {
            downloaded += chunk.length;
            if (downloaded > MAX_MP4_BYTES) {
              nodeStream.destroy(new Error('動画サイズが上限を超えました'));
            }
          });
          await pipeline(nodeStream, fs.createWriteStream(inputPath));
        } finally {
          clearTimeout(timer);
        }

        // Convert MP4 -> MPEG-TS HLS segments (stream copy first, audio AAC fallback if needed)
        const copyRes = await runFfmpegArgs(
          [
            '-y',
            '-loglevel',
            'error',
            '-i',
            inputPath,
            '-c',
            'copy',
            '-hls_time',
            '4',
            '-hls_list_size',
            '0',
            '-hls_segment_filename',
            'seg_%03d.ts',
            'playlist.m3u8',
          ],
          jobDir,
        );

        if (!copyRes.ok) {
          const aacRes = await runFfmpegArgs(
            [
              '-y',
              '-loglevel',
              'error',
              '-i',
              inputPath,
              '-c:v',
              'copy',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-hls_time',
              '4',
              '-hls_list_size',
              '0',
              '-hls_segment_filename',
              'seg_%03d.ts',
              'playlist.m3u8',
            ],
            jobDir,
          );
          if (!aacRes.ok) {
            throw new Error(`HLS 変換に失敗しました: ${aacRes.stderr || copyRes.stderr || 'ffmpeg error'}`);
          }
        }

        const rawPlaylist = await fsp.readFile(playlistPath, 'utf8');
        if (!rawPlaylist.includes('#EXTM3U')) {
          throw new Error('有効な HLS プレイリストが生成されませんでした');
        }
        const rewritten = rewriteLocalPlaylist(rawPlaylist, jobKey);
        await fsp.writeFile(playlistPath, rewritten, 'utf8');
        return rewritten;
      } catch (err) {
        await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      } finally {
        await fsp.rm(inputPath, { force: true }).catch(() => {});
      }
    })();

    inflightConversions.set(jobKey, pending);
    void pending.finally(() => {
      if (inflightConversions.get(jobKey) === pending) {
        inflightConversions.delete(jobKey);
      }
    });
  }

  const playlistText = await pending;
  return { jobKey, playlistText };
}
