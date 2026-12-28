import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild-wasm';

const arg = process.argv[2] || 'public/vendor';
const isJsFile = arg.endsWith('.js');
const vendorDir = isJsFile ? path.dirname(arg) : arg;
const outFile = isJsFile ? arg : path.join(vendorDir, 'three.min.js');

fs.mkdirSync(vendorDir, { recursive: true });

await esbuild.build({
  entryPoints: ['scripts/three-vendor-entry.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  outfile: outFile,
});

const rapierOut = path.join(vendorDir, 'rapier3d.min.js');
await esbuild.build({
  entryPoints: ['scripts/rapier-vendor-entry.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  outfile: rapierOut,
});

const scultaEdgeSrc = 'node_modules/sculta-3d/lib/edge.mjs';
const scultaWasmSrc = 'node_modules/sculta-3d/wasm/sculta.wasm';
const scultaEdgeOut = path.join(vendorDir, 'sculta-edge.mjs');
const scultaWasmOut = path.join(vendorDir, 'sculta.wasm');

fs.copyFileSync(scultaEdgeSrc, scultaEdgeOut);
fs.copyFileSync(scultaWasmSrc, scultaWasmOut);

const kb = (p) => `${(fs.statSync(p).size / 1024).toFixed(1)} KB`;
console.log(`Built ${outFile} (${kb(outFile)})`);
console.log(`Built ${rapierOut} (${kb(rapierOut)})`);
console.log(`Copied ${scultaEdgeOut} (${kb(scultaEdgeOut)})`);
console.log(`Copied ${scultaWasmOut} (${kb(scultaWasmOut)})`);
process.exit(0);
