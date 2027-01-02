#!/usr/bin/env node
/**
 * Continuous YouTube -> FFmpeg -> GitHub video sync script for tunl.ac
 *
 * Downloads fresh Creative Commons (or user-provided) YouTube videos via yt-dlp,
 * trims & transcodes a lightweight 16:9 looping MP4 + poster + meta.json, and
 * commits & pushes only the corner video assets to GitHub.
 *
 * Examples:
 *   # One-shot: download a fresh Creative Commons video & push to GitHub
 *   node scripts/sync-corner-video.mjs
 *
 *   # Keep running continuously every 30 minutes:
 *   node scripts/sync-corner-video.mjs --interval 30
 *
 *   # Sync continuously from your own YouTube channel or playlist:
 *   node scripts/sync-corner-video.mjs --url "https://www.youtube.com/@YourChannel/videos" --interval 60
 *
 *   # Dry run (download & transcode locally, no git commit/push):
 *   node scripts/sync-corner-video.mjs --dry-run --query "aerial nature 4k"
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const VIDEO_DIR = path.join(REPO_ROOT, 'public', 'assets', 'video');
const OUT_MP4 = path.join(VIDEO_DIR, 'tunl-corner-loop.mp4');
const OUT_POSTER = path.join(VIDEO_DIR, 'tunl-corner-poster.jpg');
const OUT_META = path.join(VIDEO_DIR, 'meta.json');
const STATE_FILE = path.join(__dirname, '.video-sync-state.json');

const DEFAULT_CC_QUERIES = [
  'cinematic nature aerial 4k',
  '3d motion graphics loop',
  'neon cyberpunk city night walk',
  'scenic mountain drone flight',
  'abstract glowing particles animation',
];

function parseArgs(argv) {
  const opts = {
    url: '',
    query: '',
    duration: 15,
    start: null,
    interval: 0,
    remote: 'origin',
    branch: 'main',
    maxMb: 4.5,
    noPush: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--url' || a === '-u') opts.url = String(next() || '').trim();
    else if (a === '--query' || a === '-q') opts.query = String(next() || '').trim();
    else if (a === '--duration' || a === '-d') opts.duration = Math.max(6, Math.min(30, Number(next()) || 15));
    else if (a === '--start' || a === '-s') opts.start = Math.max(0, Number(next()) || 0);
    else if (a === '--interval' || a === '-i') opts.interval = Math.max(0, Number(next()) || 0);
    else if (a === '--remote') opts.remote = String(next() || 'origin').trim();
    else if (a === '--branch') opts.branch = String(next() || 'main').trim();
    else if (a === '--max-mb') opts.maxMb = Math.max(1, Math.min(20, Number(next()) || 4.5));
    else if (a === '--no-push') opts.noPush = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

function log(msg) {
  console.log(`[video-sync ${new Date().toISOString()}] ${msg}`);
}

function resolveYtDlp() {
  const direct = spawnSync('yt-dlp', ['--version'], { encoding: 'utf8' });
  if (direct.status === 0) return { bin: 'yt-dlp', prefix: [] };
  const py = spawnSync('python3', ['-m', 'yt_dlp', '--version'], { encoding: 'utf8' });
  if (py.status === 0) return { bin: 'python3', prefix: ['-m', 'yt_dlp'] };
  throw new Error('yt-dlp not found. Install it with: pip install -U yt-dlp');
}

function runCmd(bin, args, { cwd = REPO_ROOT, maxBuffer = 32 * 1024 * 1024, timeout = 180000 } = {}) {
  return execFileSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer,
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && Array.isArray(raw.seenIds)) {
      return {
        seenIds: raw.seenIds.slice(-500),
        queryCursor: Number(raw.queryCursor || 0),
        totalSynced: Number(raw.totalSynced || 0),
      };
    }
  } catch {}
  return { seenIds: [], queryCursor: 0, totalSynced: 0 };
}

function saveState(st) {
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify(
      {
        seenIds: (st.seenIds || []).slice(-500),
        queryCursor: st.queryCursor || 0,
        totalSynced: st.totalSynced || 0,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

function isDirectVideoUrl(u) {
  return /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)/i.test(u);
}

function pickCandidate(yt, opts, state) {
  const seen = new Set(state.seenIds);

  // Case 1: Explicit single video URL
  if (opts.url && isDirectVideoUrl(opts.url)) {
    const out = runCmd(yt.bin, [...yt.prefix, '--no-warnings', '--no-playlist', '--dump-single-json', opts.url]);
    const info = JSON.parse(out);
    return {
      id: String(info.id || ''),
      url: info.webpage_url || opts.url,
      title: String(info.title || 'YouTube Video').trim(),
      uploader: String(info.uploader || info.channel || 'YouTube').trim(),
      license: String(info.license || 'User-provided URL').trim(),
      duration: Number(info.duration || 0),
    };
  }

  // Case 2: Explicit playlist/channel URL or YouTube Creative Commons search (sp=EgIwAQ%253D%253D)
  let sourceUrl = opts.url;
  let usedQuery = '';
  if (!sourceUrl) {
    const queries = opts.query
      ? opts.query.split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_CC_QUERIES;
    usedQuery = queries[state.queryCursor % queries.length];
    state.queryCursor = (state.queryCursor + 1) % queries.length;
    // sp=EgIwAQ%253D%253D is YouTube's official Creative Commons license filter
    sourceUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(usedQuery)}&sp=EgIwAQ%253D%253D`;
    log(`Searching YouTube Creative Commons for: "${usedQuery}"`);
  } else {
    log(`Listing videos from: ${sourceUrl}`);
  }

  const out = runCmd(yt.bin, [
    ...yt.prefix,
    '--no-warnings',
    '--flat-playlist',
    '--playlist-end',
    '25',
    '--dump-single-json',
    sourceUrl,
  ]);
  const listing = JSON.parse(out);
  const entries = Array.isArray(listing?.entries) ? listing.entries : [];

  const valid = entries.filter((e) => {
    if (!e || !e.id) return false;
    const dur = Number(e.duration || 0);
    if (dur > 0 && (dur < 8 || dur > 1800)) return false;
    if (e.live_status === 'is_live' || e.live_status === 'is_upcoming') return false;
    return true;
  });

  const unseen = valid.filter((e) => !seen.has(String(e.id)));
  const pick = unseen[0] || valid[0];
  if (!pick) {
    throw new Error(`No suitable videos found from ${usedQuery ? `CC search "${usedQuery}"` : sourceUrl}`);
  }

  const watchUrl = `https://www.youtube.com/watch?v=${pick.id}`;
  // Fetch full metadata for exact license, duration, and uploader attribution
  const metaOut = runCmd(yt.bin, [...yt.prefix, '--no-warnings', '--no-playlist', '--dump-single-json', watchUrl]);
  const info = JSON.parse(metaOut);
  return {
    id: String(info.id || pick.id),
    url: info.webpage_url || watchUrl,
    title: String(info.title || pick.title || 'YouTube Video').trim(),
    uploader: String(info.uploader || info.channel || pick.uploader || 'YouTube').trim(),
    license: String(info.license || (opts.url ? 'User-provided source' : 'Creative Commons Attribution')).trim(),
    duration: Number(info.duration || pick.duration || 0),
  };
}

function downloadAndTranscode(yt, candidate, opts) {
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunl-vid-'));
  try {
    const startSec = opts.start !== null
      ? opts.start
      : (candidate.duration >= opts.duration + 10 ? 5 : 0);
    const clipSec = candidate.duration > 0
      ? Math.min(opts.duration, Math.max(6, candidate.duration - startSec))
      : opts.duration;
    const endSec = startSec + clipSec + 2; // small padding for clean exact ffmpeg trim

    const rawTemplate = path.join(tmpDir, 'source.%(ext)s');
    const formatSel = 'bestvideo[height<=720][vcodec^=avc1]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best';

    log(`Downloading "${candidate.title}" (${candidate.id}) [${startSec}s..${Math.round(endSec)}s]...`);
    let downloaded = false;
    try {
      runCmd(yt.bin, [
        ...yt.prefix,
        '--no-warnings',
        '--no-playlist',
        '-f', formatSel,
        '--download-sections', `*${startSec}-${endSec}`,
        '--force-keyframes-at-cuts',
        '--merge-output-format', 'mp4',
        '-o', rawTemplate,
        candidate.url,
      ], { timeout: 240000 });
      downloaded = true;
    } catch {
      log('Section download unavailable for this stream; falling back to standard download + local trim...');
    }

    if (!downloaded) {
      runCmd(yt.bin, [
        ...yt.prefix,
        '--no-warnings',
        '--no-playlist',
        '-f', formatSel,
        '--max-filesize', '60M',
        '--merge-output-format', 'mp4',
        '-o', rawTemplate,
        candidate.url,
      ], { timeout: 240000 });
    }

    const srcFile = fs.readdirSync(tmpDir)
      .map((f) => path.join(tmpDir, f))
      .find((p) => /\.(?:mp4|webm|mkv|mov)$/i.test(p) && fs.statSync(p).size > 10000);
    if (!srcFile) throw new Error('Downloaded video file missing or empty');

    const tmpMp4 = path.join(tmpDir, 'out.mp4');
    const tmpPoster = path.join(tmpDir, 'poster.jpg');
    const trimArgs = downloaded ? ['-t', String(clipSec)] : ['-ss', String(startSec), '-t', String(clipSec)];

    const encode = (w, h, crf) => {
      runCmd('ffmpeg', [
        '-y',
        '-v', 'error',
        '-i', srcFile,
        ...trimArgs,
        '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=30,format=yuv420p`,
        '-c:v', 'libx264',
        '-profile:v', 'main',
        '-preset', 'fast',
        '-crf', String(crf),
        '-colorspace', 'bt709',
        '-color_primaries', 'bt709',
        '-color_trc', 'bt709',
        '-c:a', 'aac',
        '-b:a', '96k',
        '-ac', '2',
        '-movflags', '+faststart',
        '-shortest',
        tmpMp4,
      ], { timeout: 180000 });
    };

    log(`Transcoding ${clipSec}s corner loop (640x360 H.264 faststart)...`);
    encode(640, 360, 24);

    const maxBytes = opts.maxMb * 1024 * 1024;
    if (fs.statSync(tmpMp4).size > maxBytes) {
      log(`Clip exceeded ${opts.maxMb} MB; re-encoding compactly (480x270 CRF 28)...`);
      encode(480, 270, 28);
    }

    const finalBytes = fs.statSync(tmpMp4).size;
    if (finalBytes < 10000) throw new Error('Transcoded MP4 is unexpectedly small');

    // Extract clean poster image at 1.5s
    runCmd('ffmpeg', [
      '-y',
      '-v', 'error',
      '-ss', String(Math.min(1.5, Math.max(0.2, clipSec * 0.25))),
      '-i', tmpMp4,
      '-frames:v', '1',
      '-q:v', '4',
      tmpPoster,
    ]);

    fs.copyFileSync(tmpMp4, OUT_MP4);
    fs.copyFileSync(tmpPoster, OUT_POSTER);

    const version = `${candidate.id}-${Date.now()}`;
    const meta = {
      version,
      id: candidate.id,
      title: candidate.title,
      uploader: candidate.uploader,
      license: candidate.license,
      sourceUrl: candidate.url,
      duration: Number(clipSec.toFixed(1)),
      sizeBytes: finalBytes,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(OUT_META, JSON.stringify(meta, null, 2) + '\n');
    log(`Saved tunl-corner-loop.mp4 (${(finalBytes / 1024).toFixed(1)} KB) + poster + meta.json`);
    return meta;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pushToGitHub(meta, opts) {
  const relFiles = [
    'public/assets/video/tunl-corner-loop.mp4',
    'public/assets/video/tunl-corner-poster.jpg',
    'public/assets/video/meta.json',
  ];
  runCmd('git', ['add', ...relFiles]);
  const staged = runCmd('git', ['diff', '--cached', '--name-only']).trim();
  if (!staged) {
    log('No changes to commit.');
    return false;
  }
  const cleanTitle = meta.title.replace(/[\r\n"']+/g, ' ').trim().slice(0, 60);
  const msg = `Update corner video: ${cleanTitle} (${meta.id})`;
  runCmd('git', ['commit', '-m', msg]);
  log(`Committed: ${msg}`);

  if (opts.noPush) {
    log('--no-push set; skipping git push.');
    return true;
  }
  try {
    runCmd('git', ['push', opts.remote, opts.branch], { timeout: 120000 });
  } catch {
    log(`Push rejected; rebasing onto ${opts.remote}/${opts.branch} and retrying...`);
    runCmd('git', ['pull', '--rebase', '--autostash', opts.remote, opts.branch], { timeout: 120000 });
    runCmd('git', ['push', opts.remote, opts.branch], { timeout: 120000 });
  }
  log(`Pushed to ${opts.remote}/${opts.branch}! GitHub Pages will deploy shortly.`);
  return true;
}

async function runOnce(yt, opts) {
  const state = loadState();
  const candidate = pickCandidate(yt, opts, state);
  const meta = downloadAndTranscode(yt, candidate, opts);
  if (!state.seenIds.includes(candidate.id)) {
    state.seenIds.push(candidate.id);
  }
  state.totalSynced += 1;
  saveState(state);

  if (opts.dryRun) {
    log('--dry-run enabled; skipped git commit & push.');
  } else {
    pushToGitHub(meta, opts);
  }
  return meta;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node scripts/sync-corner-video.mjs [options]
  --url, -u <url>         Specific YouTube video, playlist, or channel URL
  --query, -q <terms>     YouTube Creative Commons search query (comma-separated list supported)
  --duration, -d <sec>    Loop clip duration in seconds (default: 15, max: 30)
  --start, -s <sec>       Clip start offset in seconds (default: auto)
  --interval, -i <min>    Keep looping every N minutes (default: 0 = run once)
  --max-mb <mb>           Max MP4 size in MB (default: 4.5)
  --remote <name>         Git remote (default: origin)
  --branch <name>         Git branch (default: main)
  --no-push               Commit locally without pushing
  --dry-run               Download & transcode only (no git commit/push)
`);
    return;
  }

  const yt = resolveYtDlp();
  log(`Ready (yt-dlp via ${yt.bin}${yt.prefix.length ? ' ' + yt.prefix.join(' ') : ''})`);

  const runLoop = async () => {
    while (true) {
      try {
        const meta = await runOnce(yt, opts);
        log(`Cycle complete -> "${meta.title}" (${(meta.sizeBytes / 1024).toFixed(1)} KB)`);
      } catch (err) {
        console.error(`[video-sync ERROR] ${err?.stderr || err?.message || err}`);
        if (opts.interval <= 0) process.exit(1);
      }
      if (opts.interval <= 0) break;
      const waitMs = Math.round(opts.interval * 60 * 1000);
      log(`Sleeping ${opts.interval} minute(s) until next video sync...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  };

  await runLoop();
}

main();
