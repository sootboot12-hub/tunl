import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild-wasm';

const outFile = process.argv[2] || 'public/vendor/three.min.js';
fs.mkdirSync(path.dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: ['scripts/three-vendor-entry.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  outfile: outFile,
});

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`Built ${outFile} (${sizeKb} KB)`);
process.exit(0);
