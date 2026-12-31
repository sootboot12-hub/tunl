#!/usr/bin/env node
// Zero-dependency AI-agent CLI to publish an HTML5/WebGL game to GitHub Pages
// and automatically open a Pull Request adding it to https://github.com/sootboot12-hub/tunl
//
// Usage:
//   node publish-game.mjs all --dir ./my-game --repo neon-drift --title "Neon Drift" --category "Racing & Drift"
//   node publish-game.mjs deploy --dir ./my-game --repo neon-drift
//   node publish-game.mjs pr --url https://<user>.github.io/neon-drift/ --title "Neon Drift" --category "Racing & Drift"
//   node publish-game.mjs check --url https://<user>.github.io/neon-drift/

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UPSTREAM_REPO = 'sootboot12-hub/tunl';
const UPSTREAM_GIT = `https://github.com/${UPSTREAM_REPO}.git`;
const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const VALID_CATEGORIES = [
  'Arena & PvP',
  'Parkour & Rage',
  'Racing & Drift',
  'Sandbox & World',
  'Shooter',
  'Puzzle',
  'Co-op & Party',
  'Showcase & 3D',
];

function die(msg, code = 1) {
  console.error(`Error: ${msg}`);
  process.exit(code);
}

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      cwd: opts.cwd,
      env: opts.env || process.env,
    })?.trim() ?? '';
  } catch (err) {
    if (opts.allowFail) return null;
    const stderr = (err.stderr || err.message || '').toString().trim();
    die(`Command failed: ${cmd} ${args.join(' ')}\n${stderr}`);
  }
}

function parseArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'all';
  const start = argv[0] && !argv[0].startsWith('-') ? 1 : 0;
  const flags = {};
  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[a.slice(2)] = argv[++i];
    } else {
      flags[a.slice(2)] = true;
    }
  }
  return { cmd, flags };
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function normalizeCategory(raw) {
  if (!raw) return 'Showcase & 3D';
  const hit = VALID_CATEGORIES.find((c) => c.toLowerCase() === String(raw).trim().toLowerCase());
  return hit || 'Showcase & 3D';
}

function normalizeGitHubPagesUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) return null;
  let u;
  try { u = new URL(input.startsWith('http') ? input : `https://${input}`); } catch { return null; }
  if (u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!GH_HOST_RE.test(u.hostname)) return null;
  return u.href;
}

function requireTools() {
  if (run('git', ['--version'], { allowFail: true }) === null) {
    die('git is required. Install git and try again.');
  }
  if (run('gh', ['--version'], { allowFail: true }) === null) {
    die('GitHub CLI (gh) is required. Install https://cli.github.com/ and run `gh auth login`.');
  }
  if (run('gh', ['auth', 'status'], { allowFail: true }) === null) {
    die('GitHub CLI is not authenticated. Run `gh auth login` first.');
  }
}

function getGhUser() {
  const user = run('gh', ['api', 'user', '--jq', '.login']);
  if (!user) die('Could not detect authenticated GitHub username via `gh api user`.');
  return user;
}

function checkLocalDir(dir) {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    die(`Game directory not found: ${abs}`);
  }
  const indexPath = path.join(abs, 'index.html');
  if (!fs.existsSync(indexPath)) {
    die(`Missing index.html in ${abs}. GitHub Pages requires index.html at the site root.`);
  }
  const html = fs.readFileSync(indexPath, 'utf8');
  const warnings = [];
  if (/(?:src|href)=["']\/(?!\/)/i.test(html)) {
    warnings.push('Found root-relative "/..." asset paths in index.html; prefer "./..." so project pages (https://<user>.github.io/<repo>/) load assets cleanly.');
  }
  if (/\b(?:top|parent)\.location\b/.test(html)) {
    warnings.push('Detected top.location/parent.location reference; embedded games on tunl run sandboxed without top-level navigation.');
  }
  return { abs, warnings };
}

function detectLocalImages(absDir, baseUrl) {
  const pick = (names) => {
    for (const name of names) {
      if (fs.existsSync(path.join(absDir, name))) {
        return new URL(name, baseUrl).href;
      }
    }
    return '';
  };
  return {
    icon: pick(['icon.webp', 'icon.png', 'icon.jpg', 'favicon.png']),
    screen: pick(['screen.webp', 'screen.png', 'screenshot.webp', 'screenshot.png', 'cover.webp', 'cover.png', 'preview.webp', 'preview.png']),
    cover: pick(['cover.webp', 'cover.png', 'screen.webp', 'screen.png', 'preview.webp', 'preview.png']),
  };
}

async function checkLiveUrl(url, { waitSeconds = 0 } = {}) {
  const deadline = Date.now() + waitSeconds * 1000;
  let lastStatus = 0;
  let lastErr = '';
  while (true) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      lastStatus = res.status;
      if (res.ok) {
        const xfo = (res.headers.get('x-frame-options') || '').toLowerCase();
        const csp = (res.headers.get('content-security-policy') || '').toLowerCase();
        const blockedByXfo = xfo.includes('deny') || xfo.includes('sameorigin');
        const blockedByCsp = /frame-ancestors\s+(?:'none'|'self')/.test(csp);
        return {
          ok: true,
          status: res.status,
          finalUrl: res.url,
          embeddable: !blockedByXfo && !blockedByCsp,
          xfo,
          csp,
        };
      }
    } catch (err) {
      lastErr = err.message || String(err);
    }
    if (Date.now() >= deadline) {
      return { ok: false, status: lastStatus, error: lastErr || `HTTP ${lastStatus}` };
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
}

async function deployToGitHubPages(flags) {
  const dir = flags.dir || '.';
  const { abs, warnings } = checkLocalDir(dir);
  for (const w of warnings) console.warn(`Warning: ${w}`);

  const owner = flags.owner || getGhUser();
  const repo = slugify(flags.repo || path.basename(abs));
  if (!repo) die('Could not infer valid repository name; pass --repo <name>.');
  const branch = flags.branch || 'main';
  const isRootPages = repo.toLowerCase() === `${owner.toLowerCase()}.github.io`;
  const pagesUrl = isRootPages
    ? `https://${owner.toLowerCase()}.github.io/`
    : `https://${owner.toLowerCase()}.github.io/${repo}/`;
  const sourceUrl = `https://github.com/${owner}/${repo}`;

  if (flags['dry-run']) {
    console.log('[dry-run] Would deploy:', { dir: abs, owner, repo, branch, pagesUrl, sourceUrl });
    return { owner, repo, pagesUrl, sourceUrl, abs };
  }

  // Ensure .nojekyll exists so static files/folders starting with _ aren't skipped by Jekyll.
  const nojekyll = path.join(abs, '.nojekyll');
  if (!fs.existsSync(nojekyll)) fs.writeFileSync(nojekyll, '');

  // Initialize git repo if needed.
  if (!fs.existsSync(path.join(abs, '.git'))) {
    run('git', ['init', '-b', branch], { cwd: abs });
  }
  run('git', ['add', '-A'], { cwd: abs });
  const staged = run('git', ['status', '--porcelain'], { cwd: abs });
  if (staged) {
    run('git', ['commit', '-m', flags.message || `Publish ${flags.title || repo} for tunl.ac`], { cwd: abs });
  }

  // Ensure GitHub repo exists & push.
  const repoExists = run('gh', ['repo', 'view', `${owner}/${repo}`, '--json', 'name'], { allowFail: true }) !== null;
  const hasOrigin = run('git', ['remote', 'get-url', 'origin'], { cwd: abs, allowFail: true }) !== null;
  if (!repoExists) {
    console.log(`Creating public GitHub repository ${owner}/${repo}...`);
    run('gh', [
      'repo', 'create', `${owner}/${repo}`,
      '--public',
      '--description', flags.description || `${flags.title || repo} — playable on tunl.ac`,
      '--source', abs,
      '--remote', 'origin',
      '--push',
    ], { cwd: abs, inherit: true });
  } else {
    if (!hasOrigin) {
      run('git', ['remote', 'add', 'origin', `${sourceUrl}.git`], { cwd: abs });
    }
    const curBranch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: abs });
    console.log(`Pushing ${curBranch} to ${owner}/${repo}...`);
    run('git', ['push', '-u', 'origin', `${curBranch}:${branch}`], { cwd: abs, inherit: true });
  }

  // Enable GitHub Pages (idempotent — ignores 409 if already enabled).
  console.log(`Enabling GitHub Pages on ${owner}/${repo} (branch: ${branch})...`);
  const pagesRes = run('gh', [
    'api', '-X', 'POST', `repos/${owner}/${repo}/pages`,
    '-f', `source[branch]=${branch}`,
    '-f', 'source[path]=/',
  ], { allowFail: true });
  if (pagesRes === null) {
    // Check if Pages is already enabled.
    const existing = run('gh', ['api', `repos/${owner}/${repo}/pages`, '--jq', '.html_url'], { allowFail: true });
    if (!existing) {
      console.warn('Warning: Could not verify GitHub Pages via API; continuing to poll URL...');
    }
  }

  const waitSec = Number(flags['wait-seconds'] ?? 120);
  console.log(`Waiting for ${pagesUrl} to go live (up to ${waitSec}s)...`);
  const check = await checkLiveUrl(pagesUrl, { waitSeconds: waitSec });
  if (!check.ok) {
    die(`GitHub Pages site did not return HTTP 200 within ${waitSec}s (${check.error}). Retry \`publish-game.mjs pr --url ${pagesUrl} ...\` once live.`);
  }
  if (!check.embeddable) {
    die(`Site is live at ${pagesUrl} but headers block iframe embedding (X-Frame-Options/CSP).`);
  }

  console.log(`Live on GitHub Pages: ${pagesUrl}`);
  console.log(`Instant tunl.ac link: https://tunl.ac/play/gh/?url=${encodeURIComponent(pagesUrl)}`);
  return { owner, repo, pagesUrl, sourceUrl, abs };
}

async function openTunlPr(flags, deployInfo = {}) {
  const ghUrl = normalizeGitHubPagesUrl(flags.url || deployInfo.pagesUrl);
  if (!ghUrl) die('Valid GitHub Pages URL (--url https://<user>.github.io/<repo>/) is required.');

  const u = new URL(ghUrl);
  const ghOwner = u.hostname.replace(/\.github\.io$/i, '');
  const seg = u.pathname.split('/').filter(Boolean)[0] || ghOwner;
  const slug = slugify(flags.slug || deployInfo.repo || seg);
  if (!slug || slug === 'gh') die(`Invalid slug "${slug}"; pass --slug <url-safe-slug>.`);

  const title = (flags.title || seg.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())).trim();
  const creator = (flags.creator || deployInfo.owner || ghOwner).trim();
  const category = normalizeCategory(flags.category);
  const description = (flags.description || `${title} — playable browser game hosted on GitHub Pages.`).trim();
  const tags = String(flags.tags || 'github-pages,web')
    .split(',')
    .map((t) => slugify(t))
    .filter(Boolean);
  const multiplayer = Boolean(flags.multiplayer && flags.multiplayer !== 'false');
  const sourceUrl = flags['source-url'] || deployInfo.sourceUrl || ghUrl;

  const detected = deployInfo.abs ? detectLocalImages(deployInfo.abs, ghUrl) : {};
  const resolveAsset = (val, fallback) => {
    const raw = val || fallback || '';
    if (!raw) return '';
    return raw.startsWith('http') ? raw : new URL(raw, ghUrl).href;
  };
  const icon = resolveAsset(flags.icon, detected.icon);
  const screen = resolveAsset(flags.screen, detected.screen);
  const cover = resolveAsset(flags.cover, detected.cover || screen);

  const entry = {
    slug,
    title,
    creator,
    provider: 'GitHub Pages',
    url: ghUrl,
    sourceUrl,
    category,
    description,
    tags,
    multiplayer,
    added: new Date().toISOString().slice(0, 10),
    ...(cover ? { cover } : {}),
    ...(icon ? { icon } : {}),
    ...(screen ? { screen } : {}),
  };

  if (flags['dry-run']) {
    console.log('[dry-run] Would open PR on', UPSTREAM_REPO, 'with catalog entry:\n', JSON.stringify(entry, null, 2));
    return { entry, prUrl: '(dry-run)' };
  }

  // Verify live URL before opening PR (unless already verified during deploy).
  if (!deployInfo.pagesUrl) {
    console.log(`Checking ${ghUrl}...`);
    const check = await checkLiveUrl(ghUrl, { waitSeconds: 10 });
    if (!check.ok) die(`URL did not return HTTP 200: ${ghUrl} (${check.error})`);
    if (!check.embeddable) die(`URL headers block iframe embedding: ${ghUrl}`);
  }

  const me = getGhUser();
  const isUpstreamOwner = me.toLowerCase() === UPSTREAM_REPO.split('/')[0].toLowerCase();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunl-game-pr-'));
  const branchName = `game/${slug}`;

  try {
    let headRef;
    let pushRemote;

    if (isUpstreamOwner) {
      console.log(`Cloning ${UPSTREAM_REPO}...`);
      run('gh', ['repo', 'clone', UPSTREAM_REPO, tmpDir, '--', '--depth=1']);
      pushRemote = 'origin';
      headRef = branchName;
    } else {
      console.log(`Ensuring fork of ${UPSTREAM_REPO} for ${me}...`);
      run('gh', ['repo', 'fork', UPSTREAM_REPO, '--clone=false'], { allowFail: true });
      const forkRepo = `${me}/tunl`;
      run('gh', ['repo', 'clone', forkRepo, tmpDir, '--', '--depth=1']);
      run('git', ['remote', 'add', 'upstream', UPSTREAM_GIT], { cwd: tmpDir, allowFail: true });
      run('git', ['fetch', 'upstream', 'main', '--depth=1'], { cwd: tmpDir });
      run('git', ['checkout', '-B', branchName, 'upstream/main'], { cwd: tmpDir });
      pushRemote = 'origin';
      headRef = `${me}:${branchName}`;
    }

    if (isUpstreamOwner) {
      run('git', ['checkout', '-B', branchName], { cwd: tmpDir });
    }

    const catalogPath = path.join(tmpDir, 'public/play/catalog.json');
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    if (!Array.isArray(catalog.hostedGames)) catalog.hostedGames = [];

    const existingIdx = catalog.hostedGames.findIndex((g) => g.slug === slug);
    if (existingIdx >= 0) {
      const prev = catalog.hostedGames[existingIdx];
      if (prev.provider !== 'GitHub Pages' || new URL(prev.url || 'https://invalid.local').origin !== u.origin) {
        die(`Slug "${slug}" already exists in ${UPSTREAM_REPO} for a different game. Pass a unique --slug.`);
      }
      catalog.hostedGames[existingIdx] = entry;
    } else {
      catalog.hostedGames.push(entry);
    }
    catalog.updated_at = entry.added;
    fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + '\n');

    console.log('Running npm run build:play...');
    run('npm', ['run', 'build:play'], { cwd: tmpDir, inherit: true });

    const filesToAdd = [
      'public/play/catalog.json',
      `public/play/${slug}/index.html`,
      'public/index.html',
      'public/sitemap.xml',
    ];
    run('git', ['add', ...filesToAdd], { cwd: tmpDir });
    const diff = run('git', ['status', '--porcelain'], { cwd: tmpDir });
    if (!diff) {
      console.log('Catalog already up to date — no PR changes needed.');
      return { entry, prUrl: null };
    }

    run('git', ['commit', '-m', `Add ${title} (GitHub Pages) to tunl Play`], { cwd: tmpDir });
    console.log(`Pushing branch ${branchName}...`);
    run('git', ['push', '-f', pushRemote, `HEAD:${branchName}`], { cwd: tmpDir, inherit: true });

    const instantLink = `https://tunl.ac/play/gh/?url=${encodeURIComponent(ghUrl)}`;
    const prBody = [
      `## New GitHub Pages Game: ${title}`,
      '',
      `- **Slug:** \`${slug}\``,
      `- **Creator:** ${creator}`,
      `- **Category:** ${category}`,
      `- **GitHub Pages URL:** ${ghUrl}`,
      `- **Instant tunl.ac Preview:** ${instantLink}`,
      `- **Source:** ${sourceUrl}`,
      '',
      `${description}`,
      '',
      '### Checklist',
      '- [x] Hosted on HTTPS `*.github.io` and returns HTTP 200',
      '- [x] Added to `public/play/catalog.json`',
      '- [x] Regenerated static play page, homepage dock, and sitemap via `npm run build:play`',
    ].join('\n');

    console.log(`Opening Pull Request on ${UPSTREAM_REPO}...`);
    const prUrl = run('gh', [
      'pr', 'create',
      '--repo', UPSTREAM_REPO,
      '--base', 'main',
      '--head', headRef,
      '--title', `Add game: ${title} (GitHub Pages)`,
      '--body', prBody,
    ], { cwd: tmpDir });

    console.log(`PR opened: ${prUrl}`);
    return { entry, prUrl };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function printHelp() {
  console.log(`tunl-publish-game — Publish a GitHub Pages game & open a PR on ${UPSTREAM_REPO}

Commands:
  all     Deploy local game dir to GitHub Pages AND open a PR on ${UPSTREAM_REPO} (default)
  deploy  Create/push GitHub repo and enable GitHub Pages only
  pr      Open a PR on ${UPSTREAM_REPO} for an already-live https://<user>.github.io/... URL
  check   Validate a local game dir (--dir) and/or live URL (--url)

Key Flags:
  --dir <path>          Local folder containing index.html (default: .)
  --repo <name>         GitHub repository name (default: folder name)
  --url <https://...>   Live GitHub Pages URL (for 'pr' or 'check')
  --slug <slug>         URL slug on tunl.ac/play/<slug>/ (default: repo name)
  --title "<Title>"     Game title
  --creator "<Name>"    Creator name (default: GitHub username)
  --category "<Cat>"    One of: ${VALID_CATEGORIES.join(', ')}
  --description "<Txt>" Short 1-2 sentence description
  --tags "a,b,c"        Comma-separated tags
  --multiplayer         Mark game as multiplayer
  --icon / --screen     Optional relative path or HTTPS URL for icon/screenshot
  --skip-pr             For 'all': skip opening the PR on ${UPSTREAM_REPO}
  --dry-run             Print planned actions without pushing or opening a PR
`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || cmd === 'help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'check') {
    if (flags.dir) {
      const { abs, warnings } = checkLocalDir(flags.dir);
      console.log(`Local directory OK: ${abs}`);
      for (const w of warnings) console.warn(`Warning: ${w}`);
    }
    if (flags.url) {
      const url = normalizeGitHubPagesUrl(flags.url);
      if (!url) die(`Invalid GitHub Pages URL: ${flags.url}`);
      const res = await checkLiveUrl(url, { waitSeconds: Number(flags['wait-seconds'] ?? 0) });
      console.log(JSON.stringify({ url, instantTunlUrl: `https://tunl.ac/play/gh/?url=${encodeURIComponent(url)}`, ...res }, null, 2));
      if (!res.ok || !res.embeddable) process.exit(1);
    }
    if (!flags.dir && !flags.url) printHelp();
    return;
  }

  if (!flags['dry-run']) requireTools();

  if (cmd === 'deploy') {
    await deployToGitHubPages(flags);
  } else if (cmd === 'pr') {
    await openTunlPr(flags);
  } else if (cmd === 'all') {
    const info = await deployToGitHubPages(flags);
    if (!flags['skip-pr']) {
      await openTunlPr(flags, info);
    }
  } else {
    die(`Unknown command: ${cmd}. Run with --help for usage.`);
  }
}

main().catch((err) => die(err.message || String(err)));
