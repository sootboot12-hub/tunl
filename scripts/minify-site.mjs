// In-place syntax/whitespace minifier for static site assets (preserves ES module imports & ?v= tags)
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild-wasm';

const siteDir = process.argv[2] || '_site';
const targets = [
  'landing.js',
  'landing.css',
  'legal.css',
  'blog/blog.css',
  'home.js',
  'sw.js',
  'live/runtime-config.js',
  'live/ws-mux.js',
  'live/shared.js',
  'live/providers.js',
  'live/coord.js',
  'live/mp-bridge.js',
  'live/plugins.js',
  'live/playable-directory.js',
  'live/world-engine.js',
  'live/world-project.js',
  'live/world-player.js',
  'live/world-terrain.js',
  'live/world-physics.js',
  'live/world-script-vm.js',
  'live/world-moderation.js',
  'live/world-intents.js',
  'live/world-village.js',
  'live/dodo.js',
  'live/sculta-worker.js',
  'play/play.js',
  'play/play.css',
  'play/instant-player.js',
  'play/player.js',
  'play/game-frame.mjs',
  'play/game-activity.mjs',
  'play/game-badges.js',
  'play/game-badges.css',
  'play/playgama.mjs',
  'play/instant-player.css',
  'agenton/agenton.js',
  'agenton/agenton.css',
  'widget/widget.js',
  'widget/widget.css',
  'widget/embed.js',
];

let totalBefore = 0;
let totalAfter = 0;

for (const rel of targets) {
  const full = path.join(siteDir, rel);
  if (!fs.existsSync(full)) continue;
  const src = fs.readFileSync(full, 'utf8');
  const loader = rel.endsWith('.css') ? 'css' : 'js';
  const result = await esbuild.transform(src, {
    loader,
    minify: true,
    target: 'es2020',
  });
  fs.writeFileSync(full, result.code, 'utf8');
  totalBefore += src.length;
  totalAfter += result.code.length;
}

const savedPct = totalBefore > 0 ? (((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1) : '0.0';
console.log(
  `Minified ${targets.length} assets: ${(totalBefore / 1024).toFixed(1)} KB -> ${(totalAfter / 1024).toFixed(1)} KB (-${savedPct}%)`,
);
process.exit(0);
