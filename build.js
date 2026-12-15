#!/usr/bin/env node
/**
 * AM Player - Production Asset Distribution Builder
 * Generates the clean /dist directory for Tauri Desktop, Electron, and Web deployments.
 */

const fs = require('fs');
const path = require('path');

const rootDir = __dirname;
const distDir = path.join(rootDir, 'dist');

console.log('[AM Player Build] Starting production asset compilation...');

// Ensure clean dist directory
if (fs.existsSync(distDir)) {
  try {
    fs.rmSync(distDir, { recursive: true, force: true });
  } catch (e) {
    console.warn('[AM Player Build] Notice cleaning dist dir:', e.message);
  }
}
fs.mkdirSync(distDir, { recursive: true });

// Core files that must be bundled in dist
const filesToCopy = [
  'index.html',
  'vlc-engine.js',
  'idb-storage.js',
  'pdf-lib.min.js',
  'sw.js',
  'manifest.json',
  'material-symbols-rounded.woff2',
  'am-loading-video.webm',
  'am-icon.png',
  'am-icon-180.png',
  'am-icon-192.png',
  'am-icon-512.png',
  'am-icon.ico',
  'favicon.ico'
];

let copiedCount = 0;
for (const file of filesToCopy) {
  const src = path.join(rootDir, file);
  const dest = path.join(distDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
    copiedCount++;
  } else {
    console.warn(`[AM Player Build] Warning: asset ${file} not found.`);
  }
}

// Ensure dist/icons directory also exists for relative icon references
const srcIconsDir = path.join(rootDir, 'src-tauri', 'icons');
const distIconsDir = path.join(distDir, 'icons');
if (fs.existsSync(srcIconsDir)) {
  fs.mkdirSync(distIconsDir, { recursive: true });
  const iconFiles = fs.readdirSync(srcIconsDir);
  for (const ic of iconFiles) {
    fs.copyFileSync(path.join(srcIconsDir, ic), path.join(distIconsDir, ic));
  }
}

// Verify index.html exists and is not empty
const indexDest = path.join(distDir, 'index.html');
if (!fs.existsSync(indexDest) || fs.statSync(indexDest).size === 0) {
  console.error('[AM Player Build] ERROR: dist/index.html is missing or empty!');
  process.exit(1);
}

const distSizeMb = (fs.statSync(indexDest).size / 1024 / 1024).toFixed(2);
console.log(`[AM Player Build] Successfully bundled ${copiedCount} assets into ./dist (index.html: ${distSizeMb} MB).`);
console.log('[AM Player Build] frontendDist: "../dist" is ready for Tauri and Desktop compilation.');
