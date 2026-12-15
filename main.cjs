/**
 * Adarsh's Media Player (AM Player) - Electron Main Process
 * Native LibVLC Decoding Pipeline, Direct3D/DXVA2 Hardware Acceleration & Multi-Audio Router
 */

'use strict';

// Global crash-safe error handlers to prevent silent process termination
process.on('uncaughtException', (err) => {
  console.error('[AM Player] Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[AM Player] Unhandled Rejection:', reason);
});

const { app, BrowserWindow, ipcMain, dialog, Menu, Tray, nativeImage, protocol, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

// ============================================================================
// 1. CONFIGURATION & CUSTOM STORAGE DIRECTORY MANAGEMENT
// ============================================================================
function getAppConfigPath() {
  return path.join(app.getPath('userData'), 'app-config.json');
}

function getDefaultCacheDir() {
  return path.join(app.getPath('userData'), 'AMPlayer_Cache');
}

function loadAppConfig() {
  const defaultDir = getDefaultCacheDir();
  if (!fs.existsSync(defaultDir)) {
    try { fs.mkdirSync(defaultDir, { recursive: true }); } catch (e) {}
  }
  try {
    const p = getAppConfigPath();
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const cacheDir = (typeof parsed.cacheDir === 'string' && parsed.cacheDir) ? parsed.cacheDir : defaultDir;
        if (!fs.existsSync(cacheDir)) {
          try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (e) {}
        }
        return {
          ...parsed,
          cacheDir,
          autoStart: parsed.autoStart !== false,
          closeToTray: parsed.closeToTray !== false
        };
      }
    }
  } catch (e) {
    console.warn('[Config] Notice reading app-config.json:', e);
  }
  return {
    cacheDir: defaultDir,
    autoStart: true,
    closeToTray: true
  };
}

function applyAutoStartSetting(enable) {
  try {
    if (app && typeof app.setLoginItemSettings === 'function') {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enable),
        openAsHidden: false,
        path: process.execPath,
        args: ['--autostart']
      });
    }
    return true;
  } catch (e) {
    console.warn('[AutoStart] Could not set login item settings:', e);
    return false;
  }
}

function saveAppConfig(cfg) {
  try {
    const p = getAppConfigPath();
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('[Config] Error writing app-config.json:', e);
    return false;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k))));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function writeFileAtomically(targetPath, buffer) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.am_tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupErr) {}
    fs.writeFileSync(targetPath, buffer);
  }
}

function getDirectoryMetrics(dirPath) {
  let totalSizeBytes = 0;
  let fileCount = 0;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { totalSizeBytes: 0, formattedSize: '0 B', fileCount: 0 };
  }
  function walk(dir) {
    try {
      const items = fs.readdirSync(dir);
      for (const item of items) {
        const full = path.join(dir, item);
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            walk(full);
          } else if (st.isFile()) {
            totalSizeBytes += st.size;
            fileCount++;
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  walk(dirPath);

  return {
    totalSizeBytes,
    formattedSize: formatBytes(totalSizeBytes),
    fileCount
  };
}

function purgeDirectoryContents(dirPath) {
  let freedBytes = 0;
  let deletedCount = 0;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { freedBytes: 0, formattedFreed: '0 B', deletedCount: 0 };
  }
  function removeItems(dir) {
    try {
      const items = fs.readdirSync(dir);
      for (const item of items) {
        const full = path.join(dir, item);
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            removeItems(full);
            try { fs.rmdirSync(full); } catch (e) {}
          } else if (st.isFile()) {
            freedBytes += st.size;
            deletedCount++;
            try { fs.unlinkSync(full); } catch (e) {}
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  removeItems(dirPath);

  return {
    freedBytes,
    formattedFreed: formatBytes(freedBytes),
    deletedCount
  };
}

function purgeCacheOlderThan(dirPath, maxAgeMs = 6 * 60 * 60 * 1000) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const threshold = Date.now() - maxAgeMs;
  let deletedCount = 0;
  function scanAndPurge(dir) {
    try {
      const items = fs.readdirSync(dir);
      for (const item of items) {
        const full = path.join(dir, item);
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            scanAndPurge(full);
            try {
              if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
            } catch (e) {}
          } else if (st.isFile()) {
            if (st.mtimeMs < threshold) {
              fs.unlinkSync(full);
              deletedCount++;
            }
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  scanAndPurge(dirPath);
  if (deletedCount > 0) {
    console.log(`[AutoPurge] 🧹 Purged ${deletedCount} cache files older than 6 hours from ${dirPath}`);
  }
}

// ============================================================================
// 2. COMMAND-LINE & DIRECT LAUNCH ARGUMENT PARSER
// ============================================================================
function parseMediaArg(argv) {
  if (!Array.isArray(argv)) return null;
  const mediaExtensions = new Set([
    '.mp4', '.mkv', '.webm', '.avi', '.flv', '.mov', '.ts', '.m2ts', '.wmv', '.m4v', '.3gp', '.vob', '.ogv',
    '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma',
    '.pdf', '.srt', '.vtt', '.ass', '.ssa', '.lrc', '.sub', '.sbv', '.smi', '.sami', '.ttml', '.dfxp', '.xml', '.txt'
  ]);

  for (const arg of argv) {
    if (!arg || typeof arg !== 'string') continue;
    if (arg.startsWith('--') || arg.startsWith('-')) continue;
    const lower = arg.toLowerCase();
    if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('electron') || lower.endsWith('electron.exe')) continue;

    try {
      const resolved = path.resolve(arg);
      if (fs.existsSync(resolved)) {
        const st = fs.statSync(resolved);
        if (st.isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          if (mediaExtensions.has(ext)) {
            const isAudio = ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'].includes(ext);
            const isPdf = ext === '.pdf';
            const isSub = ['.srt', '.vtt', '.ass', '.ssa', '.lrc', '.sub', '.sbv', '.smi', '.sami', '.ttml', '.dfxp', '.xml', '.txt'].includes(ext);
            return {
              path: resolved,
              name: path.basename(resolved),
              size: st.size,
              lastModified: st.mtimeMs,
              streamUrl: `http://127.0.0.1:${streamServerPort}/?file=${encodeURIComponent(resolved)}`,
              isAudio,
              isPdf,
              isSub
            };
          }
        }
      }
    } catch (e) {}
  }
  return null;
}

// ============================================================================
// 3. HARDWARE ACCELERATION & ZERO-COPY CHROMIUM SWITCHES
// ============================================================================
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-native-gpu-memory-buffers');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('enable-accelerated-mjpeg-decode');
app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
app.commandLine.appendSwitch('force-high-performance-gpu');
app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization,PlatformHEVCDecoderSupport,DirectCompositionVideoOverlays,D3D11VideoDecoder,MediaFoundationD3D11VideoCapture,VaapiVideoDecoder,VaapiVideoDecodeLinuxGL');
app.commandLine.appendSwitch('disable-features', 'UseChromeOSDirectVideoDecoder,MediaFoundationAsyncH264Encoding');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Register privileged custom streaming schemes before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'am-media',
    privileges: {
      standard: true,
      secure: true,
      bypassCSP: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

let mainWindow = null;
let pipWindow = null;
let pipAspectRatio = 16 / 9;
let isProgrammaticPipResize = false;
let pipResizeVerifyTimer = null;
let tray = null;
let isQuitting = false;
let musicBackgroundMode = false;
let internalStreamServer = null;
let streamServerPort = 0;
let pendingLaunchFile = null;
let launchFileDispatched = false;
let autoPurgeInterval = null;

function clampPipAspectRatio(ratio) {
  const r = Number(ratio);
  if (!Number.isFinite(r) || r <= 0) return 16 / 9;
  return Math.max(0.35, Math.min(3.5, r));
}

function getPipSizeLimits(ratio, workArea) {
  const r = clampPipAspectRatio(ratio);
  const wa = workArea || { x: 0, y: 0, width: 1280, height: 720 };
  let minW, minH;
  if (r >= 1) {
    minW = 280;
    minH = Math.max(120, Math.round(minW / r));
    minW = Math.round(minH * r);
  } else {
    minW = 190;
    minH = Math.round(minW / r);
  }
  const maxWByWidth = Math.floor(wa.width * 0.86);
  const maxWByHeight = Math.floor(wa.height * 0.86 * r);
  const maxW = Math.max(minW, Math.min(maxWByWidth, maxWByHeight));
  const maxH = Math.max(minH, Math.round(maxW / r));
  return { minW, minH, maxW, maxH, ratio: r };
}

function computeProportionalPipBounds(newBounds, oldBounds, edge, ratio, workArea) {
  const wa = workArea || { x: 0, y: 0, width: 1280, height: 720 };
  const { minW, minH, maxW, maxH, ratio: r } = getPipSizeLimits(ratio, wa);
  const oldB = oldBounds || newBounds;

  let targetW = Math.round(newBounds.width);
  let targetH = Math.round(newBounds.height);

  if (edge === 'top' || edge === 'bottom') {
    targetH = Math.max(minH, Math.min(maxH, targetH));
    targetW = Math.round(targetH * r);
    if (targetW < minW || targetW > maxW) {
      targetW = Math.max(minW, Math.min(maxW, targetW));
      targetH = Math.round(targetW / r);
    }
  } else if (edge === 'left' || edge === 'right') {
    targetW = Math.max(minW, Math.min(maxW, targetW));
    targetH = Math.round(targetW / r);
    if (targetH < minH || targetH > maxH) {
      targetH = Math.max(minH, Math.min(maxH, targetH));
      targetW = Math.round(targetH * r);
    }
  } else {
    const dwRel = Math.abs(targetW - oldB.width) / Math.max(1, oldB.width);
    const dhRel = Math.abs(targetH - oldB.height) / Math.max(1, oldB.height);
    if (dhRel > dwRel) {
      targetH = Math.max(minH, Math.min(maxH, targetH));
      targetW = Math.round(targetH * r);
      if (targetW < minW || targetW > maxW) {
        targetW = Math.max(minW, Math.min(maxW, targetW));
        targetH = Math.round(targetW / r);
      }
    } else {
      targetW = Math.max(minW, Math.min(maxW, targetW));
      targetH = Math.round(targetW / r);
      if (targetH < minH || targetH > maxH) {
        targetH = Math.max(minH, Math.min(maxH, targetH));
        targetW = Math.round(targetH * r);
      }
    }
  }

  let x = oldB.x;
  let y = oldB.y;

  if (edge === 'top' || edge === 'bottom') {
    x = Math.round(oldB.x + (oldB.width - targetW) / 2);
    y = edge === 'top' ? (oldB.y + oldB.height - targetH) : oldB.y;
  } else if (edge === 'left' || edge === 'right') {
    x = edge === 'left' ? (oldB.x + oldB.width - targetW) : oldB.x;
    y = Math.round(oldB.y + (oldB.height - targetH) / 2);
  } else {
    const anchorRight = edge === 'top-left' || edge === 'bottom-left' || (!edge && newBounds.x !== oldB.x);
    const anchorBottom = edge === 'top-left' || edge === 'top-right' || (!edge && newBounds.y !== oldB.y);
    x = anchorRight ? (oldB.x + oldB.width - targetW) : oldB.x;
    y = anchorBottom ? (oldB.y + oldB.height - targetH) : oldB.y;
  }

  // Keep inside display work area
  x = Math.max(wa.x, Math.min(wa.x + wa.width - targetW, x));
  y = Math.max(wa.y, Math.min(wa.y + wa.height - targetH, y));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(targetW),
    height: Math.round(targetH)
  };
}

// ============================================================================
// SINGLE INSTANCE LOCK & SECOND INSTANCE MEDIA LAUNCH HANDLING
// ============================================================================
const gotTheSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotTheSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (event, argv, workingDirectory) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();

      const filePayload = parseMediaArg(argv);
      if (filePayload) {
        mainWindow.webContents.send('app:open-file', filePayload);
      }
    }
  });
}

// ============================================================================
// 2. NATIVE ZERO-COPY HIGH-PERFORMANCE LOCAL STREAM SERVER
// ============================================================================
// Provides instantaneous Range-Request HTTP streaming for 50GB+ 4K HDR/HEVC/MKV files
// preventing Chromium memory ballooning and buffer stalls.
// Speculative range chunk buffer cache (LRU / fast in-memory map for adjacent read-ahead)
const speculativeBufferCache = new Map();
const inFlightPrefetches = new Set();
const activeMediaStreams = new Map(); // normPath -> Set<{ stream, res }>
const pendingDeletePaths = new Set(); // normPath entries currently being deleted
let lastStreamedFilePath = '';
const MAX_SPECULATIVE_CACHE_ENTRIES = 8; // Optimal memory footprint (< 32MB)

function normalizeNativePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  let out = filePath.trim();
  if (/^file:\/\//i.test(out)) {
    try {
      out = decodeURIComponent(out.replace(/^file:\/\//i, ''));
      if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(out)) {
        out = out.slice(1);
      }
    } catch (e) {}
  }
  try {
    return path.resolve(out);
  } catch (e) {
    return out;
  }
}

function getStreamLockKey(filePath) {
  const resolved = normalizeNativePath(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function registerActiveMediaStream(filePath, stream, res) {
  const key = getStreamLockKey(filePath);
  if (!key || !stream) return;
  let set = activeMediaStreams.get(key);
  if (!set) {
    set = new Set();
    activeMediaStreams.set(key, set);
  }
  const entry = { stream, res };
  set.add(entry);
  const cleanup = () => {
    const cur = activeMediaStreams.get(key);
    if (cur) {
      cur.delete(entry);
      if (cur.size === 0) activeMediaStreams.delete(key);
    }
  };
  stream.once('close', cleanup);
  stream.once('end', cleanup);
  stream.once('error', cleanup);
}

async function releaseActiveStreamsForFile(filePath) {
  const key = getStreamLockKey(filePath);
  if (!key) return;

  let hadActiveHandles = false;

  // 1. Evict any speculative read-ahead cache entries for this file
  if (lastStreamedFilePath && getStreamLockKey(lastStreamedFilePath) === key) {
    lastStreamedFilePath = '';
  }
  for (const cacheKey of Array.from(speculativeBufferCache.keys())) {
    const lastColon = cacheKey.lastIndexOf(':');
    const prevColon = lastColon > 0 ? cacheKey.lastIndexOf(':', lastColon - 1) : -1;
    const cachedPath = prevColon > 0 ? cacheKey.slice(0, prevColon) : '';
    if (cachedPath && getStreamLockKey(cachedPath) === key) {
      speculativeBufferCache.delete(cacheKey);
    }
  }

  // 2. Destroy all active HTTP ReadStreams & close sockets holding OS file locks
  const activeSet = activeMediaStreams.get(key);
  if (activeSet && activeSet.size > 0) {
    hadActiveHandles = true;
    for (const entry of Array.from(activeSet)) {
      try {
        if (entry.stream && !entry.stream.destroyed) {
          entry.stream.destroy();
        }
      } catch (e) {}
      try {
        if (entry.res && !entry.res.writableEnded) {
          entry.res.end();
        }
        if (entry.res && entry.res.socket && !entry.res.socket.destroyed) {
          entry.res.socket.destroy();
        }
      } catch (e) {}
    }
    activeMediaStreams.delete(key);
  }

  // 3. Check if any speculative fs.open prefetch is currently in flight for this file
  for (const pfKey of Array.from(inFlightPrefetches)) {
    const lastColon = pfKey.lastIndexOf(':');
    const prevColon = lastColon > 0 ? pfKey.lastIndexOf(':', lastColon - 1) : -1;
    const pfPath = prevColon > 0 ? pfKey.slice(0, prevColon) : '';
    if (pfPath && getStreamLockKey(pfPath) === key) {
      hadActiveHandles = true;
      break;
    }
  }

  // Brief settle delay so Windows kernel releases closed file descriptors before unlink
  if (hadActiveHandles) {
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
}

function getSpeculativeCacheKey(filePath, start, end) {
  return `${filePath}:${start}:${end}`;
}

function prefetchSpeculativeChunk(filePath, start, chunkSize, fileSize) {
  if (pendingDeletePaths.has(getStreamLockKey(filePath))) return;
  if (lastStreamedFilePath && lastStreamedFilePath !== filePath) {
    // Evict stale 4MB chunks belonging to previously played media files immediately
    speculativeBufferCache.clear();
  }
  lastStreamedFilePath = filePath;

  const nextStart = start + chunkSize;
  if (nextStart >= fileSize) return;
  const nextEnd = Math.min(fileSize - 1, nextStart + (4 * 1024 * 1024) - 1);
  const cacheKey = getSpeculativeCacheKey(filePath, nextStart, nextEnd);

  if (speculativeBufferCache.has(cacheKey) || inFlightPrefetches.has(cacheKey)) return;
  inFlightPrefetches.add(cacheKey);

  fs.open(filePath, 'r', (err, fd) => {
    if (err || typeof fd !== 'number') {
      inFlightPrefetches.delete(cacheKey);
      return;
    }
    if (pendingDeletePaths.has(getStreamLockKey(filePath))) {
      fs.close(fd, () => {});
      inFlightPrefetches.delete(cacheKey);
      return;
    }
    const toRead = (nextEnd - nextStart) + 1;
    const buf = Buffer.allocUnsafe(toRead);
    fs.read(fd, buf, 0, toRead, nextStart, (readErr, bytesRead) => {
      fs.close(fd, () => {});
      inFlightPrefetches.delete(cacheKey);
      if (!readErr && bytesRead > 0 && lastStreamedFilePath === filePath && !pendingDeletePaths.has(getStreamLockKey(filePath))) {
        if (speculativeBufferCache.size >= MAX_SPECULATIVE_CACHE_ENTRIES) {
          const oldestKey = speculativeBufferCache.keys().next().value;
          speculativeBufferCache.delete(oldestKey);
        }
        speculativeBufferCache.set(cacheKey, buf.subarray(0, bytesRead));
      }
    });
  });
}

function startZeroCopyStreamServer() {
  return new Promise((resolve) => {
    try {
      internalStreamServer = http.createServer((req, res) => {
        try {
          // CORS preflight handling for Range requests
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': 'Range',
              'Access-Control-Max-Age': '86400'
            });
            res.end();
            return;
          }

          const urlObj = new URL(req.url, `http://127.0.0.1:${streamServerPort}`);
          // searchParams.get() already percent-decodes once; calling decodeURIComponent again breaks filenames with '%'
          const filePath = urlObj.searchParams.get('file') || '';

          if (!filePath || filePath.includes('\0') || pendingDeletePaths.has(getStreamLockKey(filePath)) || !fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('File Not Found');
            return;
          }

          const stat = fs.statSync(filePath);
          if (!stat.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Not a File');
            return;
          }
          const fileSize = stat.size;
          const range = req.headers.range;

          // Content-Type mapping for heavy video & audio formats
          const ext = path.extname(filePath).toLowerCase();
          const mimeMap = {
            '.mp4': 'video/mp4',
            '.mkv': 'video/x-matroska',
            '.webm': 'video/webm',
            '.avi': 'video/x-msvideo',
            '.flv': 'video/x-flv',
            '.mov': 'video/quicktime',
            '.ts': 'video/mp2t',
            '.m4v': 'video/mp4',
            '.wmv': 'video/x-ms-wmv',
            '.mp3': 'audio/mpeg',
            '.wav': 'audio/wav',
            '.flac': 'audio/flac',
            '.m4a': 'audio/mp4',
            '.aac': 'audio/aac',
            '.ogg': 'audio/ogg',
            '.opus': 'audio/opus'
          };
          const contentType = mimeMap[ext] || 'application/octet-stream';

          if (range) {
            const parts = range.replace(/bytes=/, '').split('-');
            let start = parseInt(parts[0], 10);
            let end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

            // RFC 7233: Handle suffix byte-range (e.g. "bytes=-500" for final 500 bytes)
            if (isNaN(start)) {
              start = Math.max(0, fileSize - (parseInt(parts[1], 10) || 0));
              end = fileSize - 1;
            }
            if (isNaN(end) || end >= fileSize) end = fileSize - 1;

            // Invalid range → 416 Range Not Satisfiable
            if (start < 0 || start > end || start >= fileSize) {
              res.writeHead(416, {
                'Content-Range': `bytes */${fileSize}`,
                'Accept-Ranges': 'bytes',
                'Access-Control-Allow-Origin': '*'
              });
              res.end();
              return;
            }

            const chunkSize = (end - start) + 1;

            // Trigger speculative range pre-cache for subsequent chunks
            prefetchSpeculativeChunk(filePath, start, chunkSize, fileSize);

            const cacheKey = getSpeculativeCacheKey(filePath, start, end);
            if (speculativeBufferCache.has(cacheKey)) {
              const cachedBuf = speculativeBufferCache.get(cacheKey);
              speculativeBufferCache.delete(cacheKey);
              res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': cachedBuf.length,
                'Content-Type': contentType,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0'
              });
              res.end(cachedBuf);
              return;
            }

            // High-throughput 4MB read stream chunks for instant buffer saturation and zero-lag scrubbing
            const fileStream = fs.createReadStream(filePath, { start, end, highWaterMark: 4 * 1024 * 1024 });
            registerActiveMediaStream(filePath, fileStream, res);
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunkSize,
              'Content-Type': contentType,
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
              'Pragma': 'no-cache',
              'Expires': '0'
            });
            // Clean up file descriptor on client abort during fast scrubbing
            req.on('close', () => { if (!fileStream.destroyed) fileStream.destroy(); });
            fileStream.on('error', () => {
              if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
              if (!res.writableEnded) res.end();
            });
            fileStream.pipe(res);
          } else {
            res.writeHead(200, {
              'Content-Length': fileSize,
              'Content-Type': contentType,
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
              'Pragma': 'no-cache',
              'Expires': '0'
            });
            const fullStream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
            registerActiveMediaStream(filePath, fullStream, res);
            req.on('close', () => { if (!fullStream.destroyed) fullStream.destroy(); });
            fullStream.on('error', () => {
              if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
              if (!res.writableEnded) res.end();
            });
            fullStream.pipe(res);
          }
        } catch (err) {
          console.error('[StreamServer] Error serving file:', err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          }
          if (!res.writableEnded) {
            res.end('Internal Server Error');
          }
        }
      });

      internalStreamServer.on('error', (err) => {
        console.warn('[StreamServer] Notice on local stream server:', err.message);
        resolve(0);
      });

      internalStreamServer.listen(0, '127.0.0.1', () => {
        streamServerPort = internalStreamServer.address().port;
        console.log(`[StreamServer] Zero-Copy Media Streamer listening on port ${streamServerPort}`);
        resolve(streamServerPort);
      });
    } catch (e) {
      console.warn('[StreamServer] Fallback initiation:', e.message);
      resolve(0);
    }
  });
}

// ============================================================================
// 3. ELECTRON BROWSER WINDOW INITIALIZATION
// ============================================================================
async function createMainWindow() {
  await startZeroCopyStreamServer();

  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  const winWidth = Math.min(1440, Math.floor(screenWidth * 0.92));
  const winHeight = Math.min(920, Math.floor(screenHeight * 0.90));

  let appIconPath = path.join(__dirname, process.platform === 'win32' ? 'am-icon.ico' : 'am-icon.png');
  if (!fs.existsSync(appIconPath)) {
    appIconPath = path.join(__dirname, 'am-icon.png');
  }
  if (!fs.existsSync(appIconPath)) {
    appIconPath = path.join(__dirname, 'am-icon.ico');
  }

  mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    minWidth: 800,
    minHeight: 560,
    backgroundColor: '#050A07',
    show: false,
    frame: true,
    titleBarStyle: 'default',
    title: "Adarsh's Media Player",
    icon: fs.existsSync(appIconPath) ? appIconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });

  mainWindow.setMenuBarVisibility(false);

  // Custom Always-On-Top Frameless Picture-in-Picture (PiP) Child Window
  mainWindow.webContents.setWindowOpenHandler(({ frameName, features }) => {
    if (frameName === 'am-player-pip') {
      const display = screen.getPrimaryDisplay();
      const wa = display.workArea || { x: 0, y: 0, width: 1280, height: 720 };

      // Preserve exact floating-point aspect ratio already sent via pip:setAspectRatio;
      // only derive from features if it differs materially (not just integer rounding)
      let requestedW = 0;
      let requestedH = 0;
      if (typeof features === 'string') {
        const wMatch = features.match(/\bwidth=(\d+)/i);
        const hMatch = features.match(/\bheight=(\d+)/i);
        if (wMatch) requestedW = parseInt(wMatch[1], 10);
        if (hMatch) requestedH = parseInt(hMatch[1], 10);
      }
      if (requestedW > 0 && requestedH > 0) {
        const featRatio = clampPipAspectRatio(requestedW / requestedH);
        if (Math.abs(featRatio - pipAspectRatio) > 0.025) {
          pipAspectRatio = featRatio;
        }
      }

      const limits = getPipSizeLimits(pipAspectRatio, wa);
      let pipW = requestedW > 0 ? requestedW : Math.min(540, Math.max(360, Math.round(wa.width * 0.34)));
      pipW = Math.max(limits.minW, Math.min(limits.maxW, pipW));
      let pipH = Math.round(pipW / limits.ratio);
      if (pipH < limits.minH || pipH > limits.maxH) {
        pipH = Math.max(limits.minH, Math.min(limits.maxH, pipH));
        pipW = Math.round(pipH * limits.ratio);
      }
      const pipX = wa.x + wa.width - pipW - 24;
      const pipY = wa.y + wa.height - pipH - 24;

      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: pipW,
          height: pipH,
          x: pipX,
          y: pipY,
          minWidth: limits.minW,
          minHeight: limits.minH,
          frame: false,
          transparent: false,
          backgroundColor: '#000000',
          alwaysOnTop: true,
          resizable: true,
          minimizable: true,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: false,
          autoHideMenuBar: true,
          roundedCorners: true,
          hasShadow: true,
          title: "AM Player - Picture in Picture",
          icon: fs.existsSync(appIconPath) ? appIconPath : undefined,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false,
            backgroundThrottling: false
          }
        }
      };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('did-create-window', (childWin, details) => {
    if (details && details.frameName === 'am-player-pip') {
      if (pipWindow && !pipWindow.isDestroyed() && pipWindow !== childWin) {
        try { pipWindow.close(); } catch (e) {}
      }
      pipWindow = childWin;
      let lastPipBounds = null;
      try { lastPipBounds = childWin.getBounds(); } catch (e) {}

      childWin.setMenuBarVisibility(false);
      childWin.setAlwaysOnTop(true, 'screen-saver');
      try {
        childWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch (e) {}

      // Strict aspect-ratio lock at both OS level and Electron resize events (zero letterboxing)
      const enforceNativeAspectRatio = () => {
        if (!childWin || childWin.isDestroyed()) return;
        try { childWin.setAspectRatio(pipAspectRatio); } catch (e) {}
      };
      enforceNativeAspectRatio();
      childWin.once('ready-to-show', enforceNativeAspectRatio);
      childWin.once('show', enforceNativeAspectRatio);

      childWin.on('will-resize', (event, newBounds, resizeDetails) => {
        if (isProgrammaticPipResize || childWin.isDestroyed()) return;
        try {
          const oldBounds = childWin.getBounds();
          const disp = screen.getDisplayMatching(oldBounds) || screen.getPrimaryDisplay();
          const wa = disp.workArea || { x: 0, y: 0, width: 1280, height: 720 };
          const edge = resizeDetails && resizeDetails.edge ? resizeDetails.edge : undefined;
          const constrained = computeProportionalPipBounds(newBounds, oldBounds, edge, pipAspectRatio, wa);

          if (Math.abs(constrained.width - newBounds.width) > 1 || Math.abs(constrained.height - newBounds.height) > 1) {
            event.preventDefault();
            isProgrammaticPipResize = true;
            childWin.setBounds(constrained, false);
            lastPipBounds = constrained;
            setImmediate(() => { isProgrammaticPipResize = false; });
          } else {
            lastPipBounds = newBounds;
          }
        } catch (e) {
          isProgrammaticPipResize = false;
        }
      });

      childWin.on('resize', () => {
        if (isProgrammaticPipResize || childWin.isDestroyed()) return;
        if (pipResizeVerifyTimer) clearTimeout(pipResizeVerifyTimer);
        pipResizeVerifyTimer = setTimeout(() => {
          pipResizeVerifyTimer = null;
          if (!childWin || childWin.isDestroyed() || isProgrammaticPipResize) return;
          try {
            const cur = childWin.getBounds();
            if (!cur || cur.width <= 0 || cur.height <= 0) return;
            const curRatio = cur.width / cur.height;
            if (Math.abs(curRatio - pipAspectRatio) > 0.012) {
              const disp = screen.getDisplayMatching(cur) || screen.getPrimaryDisplay();
              const wa = disp.workArea || { x: 0, y: 0, width: 1280, height: 720 };
              const constrained = computeProportionalPipBounds(cur, lastPipBounds || cur, undefined, pipAspectRatio, wa);
              isProgrammaticPipResize = true;
              childWin.setBounds(constrained, false);
              lastPipBounds = constrained;
              setImmediate(() => { isProgrammaticPipResize = false; });
            } else {
              lastPipBounds = cur;
            }
          } catch (e) {
            isProgrammaticPipResize = false;
          }
        }, 40);
      });

      // Prevent accidental navigation inside the PiP window (e.g. mouse Back button / Alt+Left)
      childWin.webContents.on('will-navigate', (event) => {
        event.preventDefault();
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('pip:back-pressed'); } catch (e) {}
        }
      });

      childWin.on('app-command', (_event, cmd) => {
        if (cmd === 'browser-backward' || cmd === 'browser-forward') {
          if (mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.webContents.send('pip:back-pressed'); } catch (e) {}
          }
        }
      });

      childWin.on('closed', () => {
        if (pipResizeVerifyTimer) {
          clearTimeout(pipResizeVerifyTimer);
          pipResizeVerifyTimer = null;
        }
        if (pipWindow === childWin) {
          pipWindow = null;
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('pip:window-closed'); } catch (e) {}
        }
      });
    }
  });

  mainWindow.on('app-command', (_event, cmd) => {
    if (cmd === 'browser-backward' && pipWindow && !pipWindow.isDestroyed()) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('pip:back-pressed'); } catch (e) {}
      }
    }
  });

  // Load the application
  const htmlPath = path.join(__dirname, 'index.html');
  mainWindow.loadFile(htmlPath);

  // Handle load failures gracefully
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error('[MainWindow] Failed to load:', errorCode, errorDescription, validatedURL);
  });

  // Explicit window reveal when renderer is ready
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // Mandatory Fail-Safe: Never allow window to stay permanently hidden in tray
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.log('[MainWindow] Triggering fail-safe window reveal');
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1500);

  // Handle direct file launch upon renderer completion (single-dispatch to avoid double reload)
  mainWindow.webContents.on('did-finish-load', () => {
    if (!pendingLaunchFile && !launchFileDispatched) {
      pendingLaunchFile = parseMediaArg(process.argv);
    }
    if (pendingLaunchFile && !launchFileDispatched) {
      const payloadToSend = pendingLaunchFile;
      launchFileDispatched = true;
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:open-file', payloadToSend);
        }
      }, 400);
    }
  });

  // Register default protocol client for Windows
  try {
    if (!app.isDefaultProtocolClient('amplayer')) {
      app.setAsDefaultProtocolClient('amplayer');
    }
  } catch (e) {}

  // Handle close to system tray (when closeToTray is enabled or Music Mode is active)
  mainWindow.on('close', (event) => {
    const cfg = loadAppConfig();
    const keepInTray = (cfg.closeToTray !== false) || musicBackgroundMode;
    if (!isQuitting && keepInTray) {
      event.preventDefault();
      setupSystemTray();
      mainWindow.hide();
      if (tray) {
        try {
          tray.displayBalloon?.({
            title: "AM Player Minimized to System Tray",
            content: "AM Player is still running in the system tray. Click the tray icon to restore."
          });
        } catch (e) {}
      }
    }
  });

  try {
    mainWindow.webContents.setBackgroundThrottling(false);
  } catch (e) {}

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.warn('[AM Player] Renderer process exited unexpectedly:', details && details.reason);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-state-changed', { isMaximized: true });
    }
  });

  mainWindow.on('unmaximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-state-changed', { isMaximized: false });
    }
  });
}

// ============================================================================
// 4. SYSTEM TRAY & MUSIC BACKGROUND PLAYBACK
// ============================================================================
function updateTrayContextMenu() {
  if (!tray) return;
  const cfg = loadAppConfig();
  const restoreWindow = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  };

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Open / Restore AM Player",
      click: restoreWindow
    },
    { type: 'separator' },
    {
      label: "Play / Pause",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tray-media-action', 'toggle-play');
        }
      }
    },
    {
      label: "Next Track",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tray-media-action', 'next');
        }
      }
    },
    {
      label: "Previous Track",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tray-media-action', 'prev');
        }
      }
    },
    { type: 'separator' },
    {
      label: "Launch at System Startup (Autostart)",
      type: 'checkbox',
      checked: cfg.autoStart !== false,
      click: (menuItem) => {
        const updated = loadAppConfig();
        updated.autoStart = Boolean(menuItem.checked);
        saveAppConfig(updated);
        applyAutoStartSetting(updated.autoStart);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('system-config-updated', {
            autoStart: updated.autoStart,
            closeToTray: updated.closeToTray !== false
          });
        }
      }
    },
    {
      label: "Keep in System Tray on Close",
      type: 'checkbox',
      checked: cfg.closeToTray !== false,
      click: (menuItem) => {
        const updated = loadAppConfig();
        updated.closeToTray = Boolean(menuItem.checked);
        saveAppConfig(updated);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('system-config-updated', {
            autoStart: updated.autoStart !== false,
            closeToTray: updated.closeToTray
          });
        }
      }
    },
    { type: 'separator' },
    {
      label: "Quit AM Player Completely",
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

function setupSystemTray() {
  if (tray) {
    updateTrayContextMenu();
    return;
  }

  let iconPath = path.join(__dirname, process.platform === 'win32' ? 'am-icon.ico' : 'am-icon.png');
  if (!fs.existsSync(iconPath)) {
    iconPath = path.join(__dirname, 'am-icon.png');
  }
  if (!fs.existsSync(iconPath)) {
    iconPath = path.join(__dirname, 'am-icon.ico');
  }

  const trayIcon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createEmpty();

  tray = new Tray(trayIcon);
  tray.setToolTip("Adarsh's Media Player");

  const restoreWindow = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  };

  updateTrayContextMenu();
  tray.on('click', restoreWindow);
  tray.on('double-click', restoreWindow);
}

// ============================================================================
// AUDIO METADATA & ALBUM ART EXTRACTION (ID3 / FLAC / MP4 / FOLDER ART)
// ============================================================================
function extractAudioCoverArt(filePath) {
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) return null;

  let fd = null;
  try {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath, ext);
    const fileSize = fs.statSync(filePath).size;
    if (!fileSize || fileSize < 12) return null;

    fd = fs.openSync(filePath, 'r');

    let coverDataUrl = null;
    let title = null;
    let artist = null;
    let album = null;

    const readSlice = (offset, length) => {
      if (offset < 0 || offset >= fileSize || length <= 0) return Buffer.alloc(0);
      const len = Math.min(length, fileSize - offset);
      const b = Buffer.alloc(len);
      const bytesRead = fs.readSync(fd, b, 0, len, offset);
      return bytesRead === len ? b : b.slice(0, bytesRead);
    };

    const detectImageMime = (buf, fallback = 'image/jpeg') => {
      if (!buf || buf.length < 12) return fallback;
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
      if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
      if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
      if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
          buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
      if (buf[0] === 0x42 && buf[1] === 0x4D) return 'image/bmp';
      return fallback;
    };

    const isValidImageHeader = (buf) => {
      if (!buf || buf.length < 32) return false;
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
      if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
      if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
      if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
          buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
      return false;
    };

    const trimToImageStart = (buf) => {
      if (!buf || buf.length < 32) return buf;
      if (isValidImageHeader(buf)) return buf;
      const limit = Math.min(buf.length - 12, 128);
      for (let i = 1; i < limit; i++) {
        if ((buf[i] === 0xFF && buf[i + 1] === 0xD8 && buf[i + 2] === 0xFF) ||
            (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4E && buf[i + 3] === 0x47)) {
          return buf.slice(i);
        }
      }
      return buf;
    };

    const decodeId3Text = (buf, enc) => {
      if (!buf || buf.length === 0) return '';
      try {
        if (enc === 1) {
          if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
            const swapped = Buffer.alloc(buf.length - 2);
            for (let i = 2; i + 1 < buf.length; i += 2) {
              swapped[i - 2] = buf[i + 1];
              swapped[i - 1] = buf[i];
            }
            return swapped.toString('utf16le').replace(/\0/g, '').trim();
          }
          const start = (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) ? 2 : 0;
          return buf.slice(start).toString('utf16le').replace(/\0/g, '').trim();
        }
        if (enc === 2) {
          const swapped = Buffer.alloc(buf.length);
          for (let i = 0; i + 1 < buf.length; i += 2) {
            swapped[i] = buf[i + 1];
            swapped[i + 1] = buf[i];
          }
          return swapped.toString('utf16le').replace(/\0/g, '').trim();
        }
        if (enc === 3) return buf.toString('utf8').replace(/\0/g, '').trim();
        return buf.toString('latin1').replace(/\0/g, '').trim();
      } catch (e) {
        return '';
      }
    };

    const unsyncBuffer = (buf) => {
      const out = [];
      for (let i = 0; i < buf.length; i++) {
        out.push(buf[i]);
        if (buf[i] === 0xFF && i + 1 < buf.length && buf[i + 1] === 0x00) {
          i++;
        }
      }
      return Buffer.from(out);
    };

    const parseFlacPictureBlock = (block) => {
      if (!block || block.length < 32) return null;
      try {
        let p = 4; // Picture type
        if (p + 4 > block.length) return null;
        const mimeLen = block.readUInt32BE(p); p += 4;
        if (mimeLen > 128 || p + mimeLen > block.length) return null;
        const rawMime = block.toString('ascii', p, p + mimeLen).trim(); p += mimeLen;
        if (p + 4 > block.length) return null;
        const descLen = block.readUInt32BE(p); p += 4;
        if (p + descLen + 20 > block.length) return null;
        p += descLen + 16; // skip description + width/height/depth/colors
        const dataLen = block.readUInt32BE(p); p += 4;
        if (dataLen <= 32 || p >= block.length) return null;
        const picData = trimToImageStart(block.slice(p, Math.min(block.length, p + dataLen)));
        if (picData.length > 32) {
          const mime = detectImageMime(picData, (rawMime && rawMime.includes('/')) ? rawMime : 'image/jpeg');
          return `data:${mime};base64,${picData.toString('base64')}`;
        }
      } catch (e) {}
      return null;
    };

    const parseVorbisComments = (buf, startOffset = 0) => {
      if (!buf || startOffset + 8 > buf.length) return;
      try {
        let p = startOffset;
        const vendorLen = buf.readUInt32LE(p); p += 4;
        if (p + vendorLen + 4 > buf.length) return;
        p += vendorLen;
        const commentCount = buf.readUInt32LE(p); p += 4;
        let legacyCoverB64 = null;
        let legacyCoverMime = 'image/jpeg';

        for (let i = 0; i < commentCount && p + 4 <= buf.length; i++) {
          const cLen = buf.readUInt32LE(p); p += 4;
          if (cLen <= 0 || p + cLen > buf.length) break;
          const eqIdx = buf.indexOf(0x3D, p);
          if (eqIdx !== -1 && eqIdx < p + cLen) {
            const key = buf.toString('ascii', p, eqIdx).toUpperCase().trim();
            const valStart = eqIdx + 1;
            const valEnd = p + cLen;
            if (key === 'METADATA_BLOCK_PICTURE' && !coverDataUrl) {
              const b64 = buf.toString('ascii', valStart, valEnd).replace(/\s+/g, '');
              const picBlock = Buffer.from(b64, 'base64');
              const parsedPic = parseFlacPictureBlock(picBlock);
              if (parsedPic) coverDataUrl = parsedPic;
            } else if (key === 'COVERART' && !legacyCoverB64) {
              legacyCoverB64 = buf.toString('ascii', valStart, valEnd).replace(/\s+/g, '');
            } else if (key === 'COVERARTMIME') {
              const m = buf.toString('ascii', valStart, valEnd).trim();
              if (m.includes('/')) legacyCoverMime = m;
            } else if (key === 'TITLE' && !title) {
              title = buf.toString('utf8', valStart, valEnd).trim();
            } else if (key === 'ARTIST' && !artist) {
              artist = buf.toString('utf8', valStart, valEnd).trim();
            } else if (key === 'ALBUM' && !album) {
              album = buf.toString('utf8', valStart, valEnd).trim();
            }
          }
          p += cLen;
        }

        if (!coverDataUrl && legacyCoverB64) {
          const rawImg = trimToImageStart(Buffer.from(legacyCoverB64, 'base64'));
          if (rawImg.length > 32) {
            const mime = detectImageMime(rawImg, legacyCoverMime);
            coverDataUrl = `data:${mime};base64,${rawImg.toString('base64')}`;
          }
        }
      } catch (e) {}
    };

    const parseId3v2Buffer = (rawBuf) => {
      if (!rawBuf || rawBuf.length < 10) return;
      if (rawBuf[0] !== 0x49 || rawBuf[1] !== 0x44 || rawBuf[2] !== 0x33) return;
      const versionMajor = rawBuf[3];
      const headerFlags = rawBuf[5];
      const globalUnsync = (headerFlags & 0x80) !== 0;
      const hasExtHeader = (headerFlags & 0x40) !== 0;
      const tagSize = ((rawBuf[6] & 0x7F) << 21) | ((rawBuf[7] & 0x7F) << 14) | ((rawBuf[8] & 0x7F) << 7) | (rawBuf[9] & 0x7F);

      let payload = rawBuf.slice(10, Math.min(rawBuf.length, 10 + tagSize));
      if (globalUnsync && versionMajor < 4) {
        payload = unsyncBuffer(payload);
      }

      let offset = 0;
      if (hasExtHeader && payload.length >= 6) {
        const extSize = (versionMajor === 4)
          ? (((payload[0] & 0x7F) << 21) | ((payload[1] & 0x7F) << 14) | ((payload[2] & 0x7F) << 7) | (payload[3] & 0x7F))
          : (payload.readUInt32BE(0) + 4);
        if (extSize > 0 && extSize < payload.length) offset += extSize;
      }

      while (offset < payload.length - 6) {
        let frameId = '';
        let frameSize = 0;
        let frameFlags = 0;

        if (versionMajor === 2) {
          frameId = payload.toString('latin1', offset, offset + 3);
          frameSize = (payload[offset + 3] << 16) | (payload[offset + 4] << 8) | payload[offset + 5];
          offset += 6;
        } else {
          if (offset + 10 > payload.length) break;
          frameId = payload.toString('latin1', offset, offset + 4);
          const syncsafeSize = ((payload[offset + 4] & 0x7F) << 21) | ((payload[offset + 5] & 0x7F) << 14) | ((payload[offset + 6] & 0x7F) << 7) | (payload[offset + 7] & 0x7F);
          const rawU32Size = payload.readUInt32BE(offset + 4);
          frameSize = (versionMajor === 4)
            ? ((syncsafeSize > 0 && offset + 10 + syncsafeSize <= payload.length) ? syncsafeSize : rawU32Size)
            : rawU32Size;
          frameFlags = payload.readUInt16BE(offset + 8);
          offset += 10;
        }

        if (!frameId || frameId.charCodeAt(0) === 0 || frameSize <= 0 || offset + frameSize > payload.length) {
          break;
        }

        let frameBuf = payload.slice(offset, offset + frameSize);
        if (versionMajor === 4) {
          const frameUnsync = (frameFlags & 0x0002) !== 0;
          const hasDataLen = (frameFlags & 0x0001) !== 0;
          if (hasDataLen && frameBuf.length > 4) frameBuf = frameBuf.slice(4);
          if (frameUnsync || globalUnsync) frameBuf = unsyncBuffer(frameBuf);
        }

        if ((frameId === 'APIC' || frameId === 'PIC') && !coverDataUrl) {
          try {
            const enc = frameBuf[0];
            let pos = 1;
            let mime = 'image/jpeg';

            if (versionMajor === 2) {
              const fmt = frameBuf.toString('latin1', pos, pos + 3).toLowerCase();
              pos += 3;
              mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
            } else {
              let mimeEnd = pos;
              while (mimeEnd < frameBuf.length && frameBuf[mimeEnd] !== 0) mimeEnd++;
              const parsedMime = frameBuf.toString('latin1', pos, mimeEnd).trim();
              if (parsedMime && parsedMime.includes('/')) mime = parsedMime;
              pos = mimeEnd + 1;
            }

            pos++; // Picture type byte
            if (enc === 1 || enc === 2) {
              while (pos < frameBuf.length - 1 && !(frameBuf[pos] === 0 && frameBuf[pos + 1] === 0)) {
                pos += 2;
              }
              pos += 2;
            } else {
              while (pos < frameBuf.length && frameBuf[pos] !== 0) pos++;
              pos += 1;
            }

            if (pos < frameBuf.length) {
              const imgData = trimToImageStart(frameBuf.slice(pos));
              if (imgData.length > 32) {
                const finalMime = detectImageMime(imgData, mime);
                coverDataUrl = `data:${finalMime};base64,${imgData.toString('base64')}`;
              }
            }
          } catch (e) {}
        } else if ((frameId === 'TIT2' || frameId === 'TT2') && !title) {
          title = decodeId3Text(frameBuf.slice(1), frameBuf[0]);
        } else if ((frameId === 'TPE1' || frameId === 'TP1') && !artist) {
          artist = decodeId3Text(frameBuf.slice(1), frameBuf[0]);
        } else if ((frameId === 'TALB' || frameId === 'TAL') && !album) {
          album = decodeId3Text(frameBuf.slice(1), frameBuf[0]);
        }

        offset += frameSize;
      }
    };

    const head = readSlice(0, Math.min(fileSize, 16384));
    const headMagic = head.toString('latin1', 0, 4);

    // 1. ID3v2 at start of file (MP3, AAC, etc.)
    if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
      const tagSize = ((head[6] & 0x7F) << 21) | ((head[7] & 0x7F) << 14) | ((head[8] & 0x7F) << 7) | (head[9] & 0x7F);
      const id3Buf = readSlice(0, Math.min(fileSize, Math.min(20 * 1024 * 1024, 10 + tagSize)));
      parseId3v2Buffer(id3Buf);
    }

    // 2. Ogg / Opus & Ogg Vorbis (multi-page packet reassembly for OpusTags / \x03vorbis)
    if (!coverDataUrl && headMagic === 'OggS') {
      const maxOggScan = Math.min(fileSize, 16 * 1024 * 1024);
      let filePos = 0;
      let packetChunks = [];
      let packetsParsed = 0;

      while (filePos + 27 <= maxOggScan && packetsParsed < 4 && !coverDataUrl) {
        const hdr = readSlice(filePos, 27);
        if (hdr.length < 27 || hdr.toString('latin1', 0, 4) !== 'OggS') break;
        const pageSegments = hdr[26];
        const segTable = readSlice(filePos + 27, pageSegments);
        if (segTable.length < pageSegments) break;

        let pageDataSize = 0;
        for (let i = 0; i < pageSegments; i++) pageDataSize += segTable[i];
        const pageDataOffset = filePos + 27 + pageSegments;
        const pageData = readSlice(pageDataOffset, pageDataSize);
        if (pageData.length < pageDataSize) break;

        let segOff = 0;
        for (let i = 0; i < pageSegments; i++) {
          const segLen = segTable[i];
          if (segLen > 0) {
            packetChunks.push(pageData.slice(segOff, segOff + segLen));
            segOff += segLen;
          }
          if (segLen < 255) {
            const fullPacket = Buffer.concat(packetChunks);
            packetChunks = [];
            packetsParsed++;
            if (fullPacket.length > 16) {
              if (fullPacket.toString('latin1', 0, 8) === 'OpusTags') {
                parseVorbisComments(fullPacket, 8);
              } else if (fullPacket[0] === 0x03 && fullPacket.toString('latin1', 1, 7) === 'vorbis') {
                parseVorbisComments(fullPacket, 7);
              }
            }
          }
        }

        filePos = pageDataOffset + pageDataSize;
      }
    }

    // 3. RIFF / WAV (walks ALL chunks across entire file including end-of-file 'id3 ' / 'ID3 ' & LIST/INFO)
    if (!coverDataUrl && (headMagic === 'RIFF' || headMagic === 'RF64') && head.length >= 12 && head.toString('latin1', 8, 12) === 'WAVE') {
      let chunkPos = 12;
      let guard = 0;
      while (chunkPos + 8 <= fileSize && guard < 2048) {
        guard++;
        const ch = readSlice(chunkPos, 8);
        if (ch.length < 8) break;
        const chunkId = ch.toString('latin1', 0, 4);
        const chunkSize = ch.readUInt32LE(4);
        const dataPos = chunkPos + 8;

        if (chunkId.toLowerCase() === 'id3 ') {
          const readLen = Math.min(chunkSize, 20 * 1024 * 1024);
          const id3Buf = readSlice(dataPos, readLen);
          parseId3v2Buffer(id3Buf);
        } else if (chunkId === 'LIST' && chunkSize >= 4 && chunkSize < 512 * 1024) {
          const listBuf = readSlice(dataPos, chunkSize);
          if (listBuf.toString('latin1', 0, 4) === 'INFO') {
            let lp = 4;
            while (lp + 8 <= listBuf.length) {
              const subId = listBuf.toString('latin1', lp, lp + 4);
              const subSize = listBuf.readUInt32LE(lp + 4);
              lp += 8;
              if (lp + subSize > listBuf.length) break;
              const val = listBuf.toString('utf8', lp, lp + subSize).replace(/\0/g, '').trim();
              if (subId === 'INAM' && !title) title = val;
              else if (subId === 'IART' && !artist) artist = val;
              else if (subId === 'IPRD' && !album) album = val;
              lp += subSize + (subSize % 2);
            }
          }
        }

        if (coverDataUrl) break;
        const nextPos = dataPos + chunkSize + (chunkSize % 2);
        if (nextPos <= chunkPos || nextPos > fileSize) break;
        chunkPos = nextPos;
      }
    }

    // 4. AIFF / AIFC ('FORM' container with 'ID3 ' chunk)
    if (!coverDataUrl && headMagic === 'FORM' && head.length >= 12 && (head.toString('latin1', 8, 12) === 'AIFF' || head.toString('latin1', 8, 12) === 'AIFC')) {
      let chunkPos = 12;
      let guard = 0;
      while (chunkPos + 8 <= fileSize && guard < 1024) {
        guard++;
        const ch = readSlice(chunkPos, 8);
        if (ch.length < 8) break;
        const chunkId = ch.toString('latin1', 0, 4);
        const chunkSize = ch.readUInt32BE(4);
        const dataPos = chunkPos + 8;
        if (chunkId.toLowerCase() === 'id3 ') {
          parseId3v2Buffer(readSlice(dataPos, Math.min(chunkSize, 20 * 1024 * 1024)));
          if (coverDataUrl) break;
        }
        const nextPos = dataPos + chunkSize + (chunkSize % 2);
        if (nextPos <= chunkPos || nextPos > fileSize) break;
        chunkPos = nextPos;
      }
    }

    // 5. FLAC (walks all metadata blocks across header, not limited to 2MB)
    if (!coverDataUrl && headMagic === 'fLaC') {
      let flacPos = 4;
      let guard = 0;
      while (flacPos + 4 <= fileSize && guard < 256) {
        guard++;
        const bh = readSlice(flacPos, 4);
        if (bh.length < 4) break;
        const isLast = (bh[0] & 0x80) !== 0;
        const blockType = bh[0] & 0x7F;
        const blockLen = (bh[1] << 16) | (bh[2] << 8) | bh[3];
        flacPos += 4;
        if (flacPos + blockLen > fileSize) break;

        if (blockType === 6 && !coverDataUrl && blockLen < 20 * 1024 * 1024) {
          const parsedPic = parseFlacPictureBlock(readSlice(flacPos, blockLen));
          if (parsedPic) coverDataUrl = parsedPic;
        } else if (blockType === 4 && blockLen < 4 * 1024 * 1024) {
          parseVorbisComments(readSlice(flacPos, blockLen), 0);
        }

        flacPos += blockLen;
        if (isLast) break;
      }
    }

    // 6. MP4 / M4A / ALAC / AAC (walks top-level boxes across ENTIRE file so end-of-file moov works!)
    if (!coverDataUrl && head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
      const parseIlstBuffer = (buf) => {
        const readAtomData = (atomName) => {
          let p = 0;
          while (p + 8 <= buf.length) {
            const sz = buf.readUInt32BE(p);
            const nm = buf.toString('latin1', p + 4, p + 8);
            if (sz < 8 || p + sz > buf.length) break;
            if (nm === atomName) {
              const sub = buf.slice(p + 8, p + sz);
              let dp = 0;
              while (dp + 16 <= sub.length) {
                const dsz = sub.readUInt32BE(dp);
                const dnm = sub.toString('latin1', dp + 4, dp + 8);
                if (dsz < 16 || dp + dsz > sub.length) break;
                if (dnm === 'data') {
                  return {
                    typeFlags: sub.readUInt32BE(dp + 8),
                    payload: sub.slice(dp + 16, dp + dsz)
                  };
                }
                dp += dsz;
              }
            }
            p += sz;
          }
          return null;
        };

        const covr = readAtomData('covr');
        if (covr && covr.payload && covr.payload.length > 32) {
          const img = trimToImageStart(covr.payload);
          const fallbackMime = covr.typeFlags === 14 ? 'image/png' : 'image/jpeg';
          const mime = detectImageMime(img, fallbackMime);
          coverDataUrl = `data:${mime};base64,${img.toString('base64')}`;
        }
        if (!title) {
          const nam = readAtomData('\xA9nam');
          if (nam && nam.payload) title = nam.payload.toString('utf8').replace(/\0/g, '').trim();
        }
        if (!artist) {
          const art = readAtomData('\xA9ART');
          if (art && art.payload) artist = art.payload.toString('utf8').replace(/\0/g, '').trim();
        }
        if (!album) {
          const alb = readAtomData('\xA9alb');
          if (alb && alb.payload) album = alb.payload.toString('utf8').replace(/\0/g, '').trim();
        }
      };

      const scanMp4Container = (buf, start, end, depth = 0) => {
        if (depth > 6 || coverDataUrl) return;
        let p = start;
        while (p + 8 <= end && !coverDataUrl) {
          let sz = buf.readUInt32BE(p);
          const nm = buf.toString('latin1', p + 4, p + 8);
          let hdrLen = 8;
          if (sz === 1 && p + 16 <= end) {
            sz = Number(buf.readBigUInt64BE(p + 8));
            hdrLen = 16;
          } else if (sz === 0) {
            sz = end - p;
          }
          if (sz < hdrLen || p + sz > end) break;
          if (nm === 'ilst') {
            parseIlstBuffer(buf.slice(p + hdrLen, p + sz));
            return;
          } else if (nm === 'udta' || nm === 'moov') {
            scanMp4Container(buf, p + hdrLen, p + sz, depth + 1);
          } else if (nm === 'meta') {
            // 'meta' is a FullBox (4 bytes version/flags) before child boxes
            scanMp4Container(buf, p + hdrLen + 4, p + sz, depth + 1);
            if (!coverDataUrl) scanMp4Container(buf, p + hdrLen, p + sz, depth + 1);
          }
          p += sz;
        }
      };

      let boxPos = 0;
      let guard = 0;
      while (boxPos + 8 <= fileSize && guard < 512 && !coverDataUrl) {
        guard++;
        const bh = readSlice(boxPos, 16);
        if (bh.length < 8) break;
        let boxSize = bh.readUInt32BE(0);
        const boxName = bh.toString('latin1', 4, 8);
        let hdrLen = 8;
        if (boxSize === 1 && bh.length >= 16) {
          boxSize = Number(bh.readBigUInt64BE(8));
          hdrLen = 16;
        } else if (boxSize === 0) {
          boxSize = fileSize - boxPos;
        }
        if (boxSize < hdrLen) break;

        if (boxName === 'moov' && boxSize < 24 * 1024 * 1024) {
          const moovBuf = readSlice(boxPos + hdrLen, boxSize - hdrLen);
          scanMp4Container(moovBuf, 0, moovBuf.length, 0);
        }
        const nextPos = boxPos + boxSize;
        if (nextPos <= boxPos || nextPos > fileSize) break;
        boxPos = nextPos;
      }
    }

    // 7. Fallback scan for WebM / Matroska (.opus/.mka/.webm), WMA, or trailing ID3/covr tags
    if (!coverDataUrl) {
      const scanRegions = [];
      scanRegions.push(readSlice(0, Math.min(fileSize, 4 * 1024 * 1024)));
      if (fileSize > 4 * 1024 * 1024) {
        const tailLen = Math.min(fileSize, 4 * 1024 * 1024);
        scanRegions.push(readSlice(fileSize - tailLen, tailLen));
      }

      for (const region of scanRegions) {
        if (coverDataUrl || !region || region.length < 64) break;
        // Look for embedded ID3v2 header anywhere inside metadata/tail
        let searchFrom = 0;
        while (!coverDataUrl) {
          const id3Idx = region.indexOf(Buffer.from('ID3'), searchFrom);
          if (id3Idx === -1 || id3Idx + 10 >= region.length) break;
          const ver = region[id3Idx + 3];
          if (ver >= 2 && ver <= 4 && region[id3Idx + 4] === 0) {
            parseId3v2Buffer(region.slice(id3Idx));
          }
          searchFrom = id3Idx + 3;
        }
        if (coverDataUrl) break;

        // Look for Matroska / WebM / WMA embedded JPEG or PNG cover attachment
        if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3 || ext === '.wma' || ext === '.mka' || ext === '.webm' || ext === '.opus') {
          const pngSig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
          const pngStart = region.indexOf(pngSig);
          if (pngStart !== -1) {
            const iendSig = Buffer.from([0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);
            const pngEnd = region.indexOf(iendSig, pngStart + 8);
            if (pngEnd !== -1 && (pngEnd + 8 - pngStart) > 128 && (pngEnd + 8 - pngStart) < 12 * 1024 * 1024) {
              const pngBytes = region.slice(pngStart, pngEnd + 8);
              coverDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
              break;
            }
          }
          const jpgSig = Buffer.from([0xFF, 0xD8, 0xFF]);
          const jpgStart = region.indexOf(jpgSig);
          if (jpgStart !== -1) {
            const jpgMarker = region[jpgStart + 3];
            if (jpgMarker === 0xE0 || jpgMarker === 0xE1 || jpgMarker === 0xDB || jpgMarker === 0xC0 || jpgMarker === 0xEE) {
              const eoiSig = Buffer.from([0xFF, 0xD9]);
              const jpgEnd = region.indexOf(eoiSig, jpgStart + 32);
              if (jpgEnd !== -1 && (jpgEnd + 2 - jpgStart) > 256 && (jpgEnd + 2 - jpgStart) < 12 * 1024 * 1024) {
                const jpgBytes = region.slice(jpgStart, jpgEnd + 2);
                coverDataUrl = `data:image/jpeg;base64,${jpgBytes.toString('base64')}`;
                break;
              }
            }
          }
        }
      }
    }

    // 8. Folder / Local artwork fallback if embedded tag was missing
    if (!coverDataUrl) {
      const candidateFilenames = [
        'cover.jpg', 'cover.png', 'cover.jpeg', 'cover.webp',
        'folder.jpg', 'folder.png', 'folder.jpeg',
        'album.jpg', 'album.png', 'album.jpeg',
        'front.jpg', 'front.png', 'front.jpeg',
        'artwork.jpg', 'artwork.png',
        `${baseName}.jpg`, `${baseName}.png`, `${baseName}.jpeg`, `${baseName}.webp`
      ];

      for (const name of candidateFilenames) {
        const candidatePath = path.join(dir, name);
        if (fs.existsSync(candidatePath)) {
          try {
            const extName = path.extname(candidatePath).toLowerCase();
            const mime = (extName === '.png') ? 'image/png' : (extName === '.webp' ? 'image/webp' : 'image/jpeg');
            const imgBuf = fs.readFileSync(candidatePath);
            coverDataUrl = `data:${mime};base64,${imgBuf.toString('base64')}`;
            break;
          } catch (e) {}
        }
      }
    }

    return {
      coverDataUrl,
      title: title || baseName,
      artist: artist || '',
      album: album || ''
    };
  } catch (err) {
    console.warn('[AudioCoverExtract] Notice:', err.message);
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

// ============================================================================
// 5. IPC HANDLERS (VLC ENGINE, AUDIO COVERS, FILE DIALOGS)
// ============================================================================
function setupIpcHandlers() {
  // Native Open File Dialog
  ipcMain.handle('dialog:openFile', async (event, options = {}) => {
    const defaultFilters = [
      {
        name: 'All Media Files (*.mp4, *.mkv, *.avi, *.flv, *.mov, *.webm, *.ts, *.mp3, *.wav, *.flac, *.m4a)',
        extensions: ['mp4', 'mkv', 'webm', 'avi', 'flv', 'mov', 'ts', 'wmv', 'm4v', '3gp', 'vob', 'ogv', 'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wma']
      },
      {
        name: 'Video Files (*.mkv, *.mp4, *.avi, *.flv, *.mov, *.webm, *.ts)',
        extensions: ['mkv', 'mp4', 'webm', 'avi', 'flv', 'mov', 'ts', 'wmv', 'm4v', '3gp', 'vob', 'ogv']
      },
      {
        name: 'Audio Files (*.mp3, *.wav, *.flac, *.m4a, *.aac, *.ogg)',
        extensions: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wma']
      },
      {
        name: 'Subtitle Files (*.srt, *.vtt, *.ass, *.ssa)',
        extensions: ['srt', 'vtt', 'ass', 'ssa']
      },
      {
        name: 'PDF Documents (*.pdf)',
        extensions: ['pdf']
      },
      { name: 'All Files (*.*)', extensions: ['*'] }
    ];

    const dialogParent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
    const result = await dialog.showOpenDialog(dialogParent, {
      title: options.title || 'Select Media File',
      properties: options.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: options.filters || defaultFilters
    });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }

    // Return rich metadata and Zero-Copy stream URL
    const fileInfos = result.filePaths.map((fullPath) => {
      try {
        const stats = fs.statSync(fullPath);
        const name = path.basename(fullPath);
        const ext = path.extname(fullPath).toLowerCase();
        const isAudio = ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'].includes(ext);
        const isPdf = ext === '.pdf';
        const isSub = ['.srt', '.vtt', '.ass', '.ssa'].includes(ext);

        return {
          path: fullPath,
          name: name,
          size: stats.size,
          lastModified: stats.mtimeMs,
          streamUrl: `http://127.0.0.1:${streamServerPort}/?file=${encodeURIComponent(fullPath)}`,
          isAudio,
          isPdf,
          isSub
        };
      } catch (err) {
        return null;
      }
    }).filter(Boolean);

    return options.multiple ? fileInfos : fileInfos[0];
  });

  // Native Open Folder Dialog
  ipcMain.handle('dialog:openFolder', async () => {
    const dialogParent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
    const result = await dialog.showOpenDialog(dialogParent, {
      title: 'Select Media Folder',
      properties: ['openDirectory']
    });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }

    const folderPath = result.filePaths[0];
    return scanDirectoryWithSubfolders(folderPath);
  });

  // Helper: Deep Directory Scanner with Nested Subfolder Hierarchy
  function scanDirectoryWithSubfolders(folderPath) {
    if (!folderPath || typeof folderPath !== 'string' || !fs.existsSync(folderPath)) {
      return { folderPath: folderPath || '', folderName: '', files: [], directFiles: [], subfolders: [], error: 'Directory does not exist' };
    }

    const mediaExtensions = new Set(['.mp4', '.mkv', '.webm', '.avi', '.flv', '.mov', '.ts', '.m2ts', '.wmv', '.m4v', '.3gp', '.vob', '.ogv', '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma']);
    const directFiles = [];
    const allFiles = [];
    const subfolders = [];

    try {
      const items = fs.readdirSync(folderPath);

      // 1. Direct files in root of folder
      for (const item of items) {
        const fullPath = path.join(folderPath, item);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isFile()) {
            const ext = path.extname(item).toLowerCase();
            if (mediaExtensions.has(ext)) {
              const fileObj = {
                path: fullPath,
                name: item,
                size: stat.size,
                lastModified: stat.mtimeMs,
                streamUrl: `http://127.0.0.1:${streamServerPort}/?file=${encodeURIComponent(fullPath)}`,
                isAudio: ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'].includes(ext),
                subfolder: null
              };
              directFiles.push(fileObj);
              allFiles.push(fileObj);
            }
          }
        } catch (e) {}
      }

      // 2. Scan immediate and nested sub-directories
      for (const item of items) {
        const subPath = path.join(folderPath, item);
        try {
          const stat = fs.statSync(subPath);
          if (stat.isDirectory()) {
            const subMediaFiles = [];
            
            // Scan files in this subfolder
            const scanSubDir = (dirPath, relPrefix) => {
              try {
                const subItems = fs.readdirSync(dirPath);
                for (const subItem of subItems) {
                  const subItemPath = path.join(dirPath, subItem);
                  try {
                    const subStat = fs.statSync(subItemPath);
                    if (subStat.isFile()) {
                      const ext = path.extname(subItem).toLowerCase();
                      if (mediaExtensions.has(ext)) {
                        const subFileObj = {
                          path: subItemPath,
                          name: subItem,
                          size: subStat.size,
                          lastModified: subStat.mtimeMs,
                          streamUrl: `http://127.0.0.1:${streamServerPort}/?file=${encodeURIComponent(subItemPath)}`,
                          isAudio: ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'].includes(ext),
                          subfolder: item,
                          relPath: path.join(relPrefix, subItem)
                        };
                        subMediaFiles.push(subFileObj);
                        allFiles.push(subFileObj);
                      }
                    } else if (subStat.isDirectory()) {
                      scanSubDir(subItemPath, path.join(relPrefix, subItem));
                    }
                  } catch (e2) {}
                }
              } catch (e) {}
            };

            scanSubDir(subPath, item);

            subfolders.push({
              name: item,
              path: subPath,
              fileCount: subMediaFiles.length,
              files: subMediaFiles
            });
          }
        } catch (e) {}
      }
    } catch (err) {
      console.error('[ScanFolder] Error scanning directory:', err);
    }

    // Natural alphabetical / name-wise sorting for all subfolders and files
    subfolders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    subfolders.forEach(sub => {
      if (Array.isArray(sub.files)) {
        sub.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      }
    });
    directFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    allFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    return {
      folderPath,
      folderName: path.basename(folderPath),
      files: allFiles,
      directFiles,
      subfolders
    };
  }

  // Direct Folder Scanner (Browse Folder Without Opening Windows Explorer)
  ipcMain.handle('media:scanFolder', async (event, folderPath) => {
    return scanDirectoryWithSubfolders(folderPath);
  });

  // Shell Open External Link / Desktop Shortcut Handler (safe launch without shell interpolation)
  ipcMain.handle('shell:openExternal', async (event, targetUrl) => {
    try {
      if (!targetUrl || typeof targetUrl !== 'string') return false;
      const trimmed = targetUrl.trim();
      if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;

      // 1. Web or registered custom protocol URLs (strict protocol allowlist)
      if (/^(https?|mailto|steam|spotify|discord|vlc):\/\//i.test(trimmed)) {
        await shell.openExternal(trimmed);
        return true;
      }

      // 2. Existing local file, directory, or executable path (launched safely via OS shell.openPath)
      if (fs.existsSync(trimmed)) {
        const openErr = await shell.openPath(trimmed);
        return !openErr;
      }

      // 3. Known system application allowlist (spawned directly with shell: false)
      const lower = trimmed.toLowerCase();
      const SAFE_WIN_APPS = {
        'chrome': 'chrome.exe',
        'google chrome': 'chrome.exe',
        'chrome.exe': 'chrome.exe',
        'notepad': 'notepad.exe',
        'notepad.exe': 'notepad.exe',
        'calc': 'calc.exe',
        'calc.exe': 'calc.exe',
        'explorer': 'explorer.exe',
        'explorer.exe': 'explorer.exe',
        'msedge': 'msedge.exe',
        'msedge.exe': 'msedge.exe'
      };
      if (Object.prototype.hasOwnProperty.call(SAFE_WIN_APPS, lower)) {
        const exeName = SAFE_WIN_APPS[lower];
        const child = spawn(exeName, [], {
          shell: false,
          detached: true,
          stdio: 'ignore',
          windowsHide: false
        });
        child.on('error', (err) => {
          console.warn('[Shell] App launch notice:', err.message);
        });
        child.unref();
        return true;
      }

      // 4. Web URLs without protocol (e.g. youtube.com or www.google.com)
      if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/[^\s]*)?$/.test(trimmed)) {
        const webUrl = `https://${trimmed}`;
        await shell.openExternal(webUrl);
        return true;
      }

      return false;
    } catch (e) {
      console.error('[Shell] Failed to open external target:', e);
      return false;
    }
  });

  // Persistent Custom Folders Management (Up to 10 Folders)
  ipcMain.handle('app:getCustomFolders', async () => {
    const cfg = loadAppConfig();
    return Array.isArray(cfg.customFolders) ? cfg.customFolders.slice(0, 10) : [];
  });

  ipcMain.handle('app:saveCustomFolders', async (event, folders) => {
    try {
      const cfg = loadAppConfig();
      const cleanFolders = Array.isArray(folders) ? folders.slice(0, 10) : [];
      cfg.customFolders = cleanFolders;
      saveAppConfig(cfg);
      return true;
    } catch (e) {
      console.error('[Config] Failed to save custom folders:', e);
      return false;
    }
  });

  // Persistent Shortcuts Management
  ipcMain.handle('app:getShortcuts', async () => {
    const cfg = loadAppConfig();
    return Array.isArray(cfg.shortcuts) ? cfg.shortcuts : [];
  });

  ipcMain.handle('app:saveShortcuts', async (event, shortcuts) => {
    try {
      const cfg = loadAppConfig();
      cfg.shortcuts = Array.isArray(shortcuts) ? shortcuts : [];
      saveAppConfig(cfg);
      return true;
    } catch (e) {
      console.error('[Config] Failed to save shortcuts:', e);
      return false;
    }
  });

  // ============================================================================
  // AUDIO METADATA & ALBUM ART EXTRACTION (ID3 / FLAC / MP4 / FOLDER ART)
  // ============================================================================
  ipcMain.handle('media:extractAudioCover', async (event, filePath) => {
    return extractAudioCoverArt(filePath);
  });

  // VLC Engine Lifecycle & Hardware Acceleration Config
  ipcMain.handle('vlc:getConfig', async () => {
    return {
      vlcFlags: [
        '--avcodec-hw=d3d11va',
        '--network-caching=3000',
        '--file-caching=2000',
        '--clock-jitter=0',
        '--no-audio-time-stretch',
        '--directx-hw-yuv'
      ],
      streamPort: streamServerPort,
      zeroCopy: true,
      hardwareDecoding: true,
      hardwareAcceleration: true
    };
  });

  // Natural Episode/File Detection & Numeric Sequencing
  ipcMain.handle('media:getAdjacentEpisodes', async (event, filePath) => {
    if (!filePath || typeof filePath !== 'string') return { hasPrev: false, hasNext: false };
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) return { hasPrev: false, hasNext: false };

      const mediaExtensions = new Set(['.mp4', '.mkv', '.webm', '.avi', '.flv', '.mov', '.ts', '.wmv', '.m4v', '.3gp', '.vob', '.ogv', '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma']);
      const allItems = fs.readdirSync(dir);

      const mediaFiles = [];
      for (const item of allItems) {
        const ext = path.extname(item).toLowerCase();
        if (mediaExtensions.has(ext)) {
          const full = path.join(dir, item);
          try {
            const st = fs.statSync(full);
            if (st.isFile()) {
              mediaFiles.push({
                name: item,
                path: full,
                size: st.size,
                lastModified: st.mtimeMs,
                streamUrl: `http://127.0.0.1:${streamServerPort}/?file=${encodeURIComponent(full)}`,
                isAudio: ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'].includes(ext)
              });
            }
          } catch (e) {}
        }
      }

      // Natural alphanumeric sorting (e.g. 100.mp4 <-> 101.mp4 <-> 102.mp4, Chapter_01.mkv <-> Chapter_02.mkv)
      mediaFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

      const currentName = path.basename(filePath);
      const currentIndex = mediaFiles.findIndex(f => f.name.toLowerCase() === currentName.toLowerCase() || f.path.toLowerCase() === filePath.toLowerCase());

      const prev = currentIndex > 0 ? mediaFiles[currentIndex - 1] : null;
      const next = (currentIndex >= 0 && currentIndex < mediaFiles.length - 1) ? mediaFiles[currentIndex + 1] : null;

      return {
        hasPrev: Boolean(prev),
        prev,
        hasNext: Boolean(next),
        next,
        currentIndex,
        totalCount: mediaFiles.length,
        currentFile: currentIndex >= 0 ? mediaFiles[currentIndex] : null,
        allFiles: mediaFiles
      };
    } catch (err) {
      console.error('[Main] getAdjacentEpisodes error:', err);
      return { hasPrev: false, hasNext: false, error: err.message };
    }
  });

  // Zero-Click Automatic Subtitle Auto-Detection (.SRT / .VTT / .ASS / .SSA)
  ipcMain.handle('media:findMatchingSubtitles', async (event, filePath) => {
    if (!filePath || typeof filePath !== 'string') return { found: false };
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) return { found: false };

      const ext = path.extname(filePath);
      const baseName = path.basename(filePath, ext);
      const subExts = ['.lrc', '.srt', '.vtt', '.ass', '.ssa', '.sub', '.sbv', '.smi', '.sami', '.ttml', '.dfxp', '.xml', '.txt', '.json'];
      const dirFiles = fs.readdirSync(dir);

      const candidates = [];
      const lowerBase = baseName.toLowerCase();

      for (const f of dirFiles) {
        const fExt = path.extname(f).toLowerCase();
        if (!subExts.includes(fExt)) continue;

        const fBase = path.basename(f, fExt);
        const lowerFBase = fBase.toLowerCase();

        if (lowerFBase === lowerBase) {
          // Priority 1: Exact base filename match
          candidates.push({ file: f, priority: 1, fullPath: path.join(dir, f), ext: fExt });
        } else if (lowerFBase.startsWith(lowerBase + '.') || lowerFBase.startsWith(lowerBase + '_') || lowerFBase.startsWith(lowerBase + '-')) {
          // Priority 2/3: Language / dialect tags (e.g. Physics_101.en.srt, Physics_101.hi.srt, Physics_101.eng.srt)
          const suffix = lowerFBase.slice(lowerBase.length + 1);
          const prio = (suffix === 'en' || suffix === 'eng' || suffix === 'english') ? 2 : 3;
          candidates.push({ file: f, priority: prio, fullPath: path.join(dir, f), ext: fExt });
        }
      }

      if (candidates.length === 0) return { found: false };

      // Sort by priority, then by format preference (.srt / .vtt / .ass)
      candidates.sort((a, b) => a.priority - b.priority);
      const bestMatch = candidates[0];
      const content = fs.readFileSync(bestMatch.fullPath, 'utf8');

      return {
        found: true,
        filename: bestMatch.file,
        fullPath: bestMatch.fullPath,
        content: content,
        format: bestMatch.ext.slice(1)
      };
    } catch (err) {
      console.error('[Main] Auto-subtitle detection error:', err);
      return { found: false, error: err.message };
    }
  });

  // Read Subtitle File from Path
  ipcMain.handle('media:readSubFile', async (event, subPath) => {
    if (!subPath || typeof subPath !== 'string') return null;
    try {
      if (fs.existsSync(subPath)) {
        const content = fs.readFileSync(subPath, 'utf8');
        return {
          filename: path.basename(subPath),
          fullPath: subPath,
          content
        };
      }
    } catch (e) {
      return null;
    }
    return null;
  });

  // Lecture Mode Automatic Matching PDF Detection in Same Folder & Notes Subfolders
  ipcMain.handle('media:findMatchingPdf', async (event, videoFilePath) => {
    if (!videoFilePath || typeof videoFilePath !== 'string') return { found: false };
    try {
      let resolvedVideoPath = videoFilePath.trim();
      if (/^file:\/\//i.test(resolvedVideoPath)) {
        try {
          resolvedVideoPath = require('url').fileURLToPath(resolvedVideoPath);
        } catch (urlErr) {
          resolvedVideoPath = decodeURIComponent(resolvedVideoPath.replace(/^file:\/\/\/?/i, process.platform === 'win32' ? '' : '/'));
        }
      }
      if (!fs.existsSync(resolvedVideoPath)) {
        try {
          const decoded = decodeURIComponent(resolvedVideoPath);
          if (fs.existsSync(decoded)) resolvedVideoPath = decoded;
        } catch (e) {}
      }

      const dir = path.dirname(resolvedVideoPath);
      if (!dir || !fs.existsSync(dir)) return { found: false };

      const videoExt = path.extname(resolvedVideoPath);
      const rawBase = path.basename(resolvedVideoPath, videoExt);
      const normalize = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const normalizeLoose = (s) => String(s || '').toLowerCase().replace(/[_\-()[\]{}.,]+/g, ' ').replace(/\s+/g, ' ').trim();
      const stripMediaTags = (s) => normalizeLoose(s)
        .replace(/\b(2160p|1440p|1080p|720p|540p|480p|360p|240p|4k|8k|uhd|fhd|hd|sd|x264|x265|h264|h265|hevc|av1|aac|webrip|web\s*dl|bluray|dvdrip|hdrip|remux|proper|repack|60fps|30fps|mp4|mkv|webm|mov|avi)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const stripPdfSuffixes = (s) => normalizeLoose(s)
        .replace(/\b(class\s*notes?|lecture\s*notes?|handwritten\s*notes?|annotated\s*notes?|short\s*notes?|notes?|slides?|ppt|pptx|pdf|handouts?|worksheet|sheet|solution|solutions|dpp|assignment|material|annotated|board\s*pdf)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const extractLectureNum = (s) => {
        const str = String(s || '').toLowerCase();
        const labeled = str.match(/(?:lec(?:ture)?|class|ep(?:isode)?|ch(?:apter)?|part|day|session|unit|module|week|vid(?:eo)?|no\.?|#)\s*[-_.:#]?\s*0*(\d{1,4})\b/i);
        if (labeled) return parseInt(labeled[1], 10);
        const leading = str.match(/^\s*0*(\d{1,4})(?:[\s._\-)\]:]|$)/);
        if (leading) return parseInt(leading[1], 10);
        const trailing = str.match(/(?:[\s._\-(\[])0*(\d{1,3})\s*$/);
        if (trailing) return parseInt(trailing[1], 10);
        return null;
      };

      const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'class', 'lecture', 'lec', 'notes', 'note', 'slides', 'slide', 'pdf', 'video', 'part', 'session', 'unit', 'chapter', 'day', 'week', 'by', 'of', 'in', 'on', 'to', 'at', 'no', 'hd', 'new', 'full', 'live', 'recorded']);
      const getTokens = (s) => stripPdfSuffixes(stripMediaTags(s))
        .split(' ')
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

      const baseNorm = normalize(rawBase);
      const baseLoose = normalizeLoose(rawBase);
      const baseClean = stripMediaTags(rawBase);
      const baseNum = extractLectureNum(rawBase);
      const baseTokens = getTokens(rawBase);
      if (!baseNorm) return { found: false };

      const isValidPrefixBoundary = (candidateStr, prefixStr) => {
        if (!prefixStr || !candidateStr.startsWith(prefixStr)) return false;
        if (candidateStr.length === prefixStr.length) return true;
        const nextChar = candidateStr.charAt(prefixStr.length);
        if (/\d$/.test(prefixStr) && /\d/.test(nextChar)) return false;
        return /[\s._\-(\[\]|,:;+]/.test(nextChar);
      };

      const scanDirs = [{ dirPath: dir, isSubfolder: false }];
      const SUBFOLDER_RE = /^(notes?|pdfs?|slides?|class[\s_-]*notes?|lecture[\s_-]*notes?|handouts?|materials?|study[\s_-]*materials?|docs?|documents?)$/i;
      let dirEntries = [];
      try {
        dirEntries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        dirEntries = fs.readdirSync(dir).map((name) => ({ name, isDirectory: () => false, isFile: () => true }));
      }
      for (const entry of dirEntries) {
        if (entry.isDirectory && entry.isDirectory() && SUBFOLDER_RE.test(entry.name)) {
          scanDirs.push({ dirPath: path.join(dir, entry.name), isSubfolder: true });
        }
      }
      // If videos live in a dedicated "Videos"/"Lectures" subfolder, also check sibling "Notes"/"PDF"/"Slides" folder
      const dirName = path.basename(dir);
      if (/^(videos?|lectures?|recordings?|classes)$/i.test(dirName)) {
        const parentDir = path.dirname(dir);
        if (parentDir && parentDir !== dir && fs.existsSync(parentDir)) {
          try {
            const siblingEntries = fs.readdirSync(parentDir, { withFileTypes: true });
            for (const entry of siblingEntries) {
              if (entry.isDirectory && entry.isDirectory() && SUBFOLDER_RE.test(entry.name)) {
                scanDirs.push({ dirPath: path.join(parentDir, entry.name), isSubfolder: true });
              }
            }
          } catch (e) {}
        }
      }

      const candidates = [];
      const sameDirPdfs = [];
      const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|avi|m4v|ts|flv|wmv|ogv)$/i;
      const sameDirVideoCount = dirEntries.filter((e) => (!e.isDirectory || !e.isDirectory()) && VIDEO_EXT_RE.test(e.name)).length;

      for (const { dirPath, isSubfolder } of scanDirs) {
        let files = [];
        try {
          files = fs.readdirSync(dirPath);
        } catch (e) {
          continue;
        }
        for (const f of files) {
          if (path.extname(f).toLowerCase() !== '.pdf') continue;
          const fullPath = path.join(dirPath, f);
          if (!isSubfolder) sameDirPdfs.push({ file: f, fullPath });

          const fBaseRaw = path.basename(f, path.extname(f));
          const fNorm = normalize(fBaseRaw);
          const fLoose = normalizeLoose(fBaseRaw);
          const fClean = stripPdfSuffixes(stripMediaTags(fBaseRaw));
          const fNum = extractLectureNum(fBaseRaw);

          let priority = null;
          if (fNorm === baseNorm) {
            priority = 1;
          } else if (isValidPrefixBoundary(fNorm, baseNorm)) {
            const suffix = fNorm.slice(baseNorm.length).trim();
            priority = /(class\s*notes?|notes?|slides?|handout|ppt|annotated)/i.test(suffix) ? 2 : 3;
          } else if (fLoose === baseLoose) {
            priority = 4;
          } else if (isValidPrefixBoundary(fLoose, baseLoose)) {
            const suffix = fLoose.slice(baseLoose.length).trim();
            priority = /(class\s*notes?|notes?|slides?|handout|ppt|annotated)/i.test(suffix) ? 5 : 6;
          } else if (baseClean && fClean && fClean === baseClean) {
            priority = 7;
          } else if (baseClean && fClean && (isValidPrefixBoundary(fClean, baseClean) || (fClean.length >= 4 && isValidPrefixBoundary(baseClean, fClean)))) {
            priority = 8;
          } else if (baseNum !== null && fNum !== null && baseNum === fNum) {
            // Same lecture/class number — boost if any non-stop token overlaps or PDF is short label like "Lec 5 Notes.pdf"
            const fTokens = getTokens(fBaseRaw);
            const overlap = fTokens.filter((t) => baseTokens.includes(t)).length;
            if (overlap > 0 || fTokens.length <= 2 || baseTokens.length <= 2) {
              priority = overlap > 0 ? 9 : 10;
            }
          } else if (baseTokens.length >= 2) {
            // High token overlap check, strictly rejecting conflicting lecture numbers
            const numbersConflict = baseNum !== null && fNum !== null && baseNum !== fNum;
            if (!numbersConflict) {
              const fTokens = getTokens(fBaseRaw);
              if (fTokens.length >= 2) {
                const overlap = fTokens.filter((t) => baseTokens.includes(t)).length;
                const minLen = Math.min(fTokens.length, baseTokens.length);
                if (overlap >= 2 && overlap / minLen >= 0.65) {
                  priority = 11;
                }
              }
            }
          }

          if (priority !== null) {
            candidates.push({
              file: f,
              priority: priority + (isSubfolder ? 0.5 : 0),
              fullPath
            });
          }
        }
      }

      // Fallback: if folder contains exactly 1 video and exactly 1 PDF, pair them unambiguously
      if (candidates.length === 0 && sameDirPdfs.length === 1 && sameDirVideoCount <= 1) {
        candidates.push({
          file: sameDirPdfs[0].file,
          priority: 12,
          fullPath: sameDirPdfs[0].fullPath
        });
      }

      if (candidates.length === 0) return { found: false };

      candidates.sort((a, b) => (a.priority - b.priority) || (a.file.length - b.file.length) || a.file.localeCompare(b.file));
      const bestMatch = candidates[0];
      const buffer = fs.readFileSync(bestMatch.fullPath);

      return {
        found: true,
        filename: bestMatch.file,
        fullPath: bestMatch.fullPath,
        dataBase64: buffer.toString('base64')
      };
    } catch (err) {
      console.error('[Main] Auto-PDF detection error:', err);
      return { found: false, error: err.message };
    }
  });

  // Direct Auto-Save / Overwrite Screenshots & Screen Recordings in Same Folder as Playing Video (No Save As Dialog)
  ipcMain.handle('media:saveCaptureInVideoFolder', async (event, payload = {}) => {
    try {
      const { videoFilePath, fileName, bytes, dataBase64 } = payload || {};
      let targetDir = '';
      if (videoFilePath && typeof videoFilePath === 'string') {
        const candidateDir = path.dirname(videoFilePath);
        if (candidateDir && fs.existsSync(candidateDir)) {
          targetDir = candidateDir;
        }
      }
      if (!targetDir) {
        try {
          targetDir = app.getPath('videos') || app.getPath('downloads');
        } catch (e) {
          targetDir = app.getPath('downloads');
        }
      }

      const safeFileName = path.basename(String(fileName || `Capture_${Date.now()}_Snapshot.png`))
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .trim() || `Capture_${Date.now()}_Snapshot.png`;

      const targetPath = path.join(targetDir, safeFileName);
      let fileBuffer;
      if (bytes) {
        fileBuffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      } else if (typeof dataBase64 === 'string') {
        const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
        fileBuffer = Buffer.from(cleanB64, 'base64');
      } else {
        return { success: false, error: 'Missing capture data payload' };
      }

      writeFileAtomically(targetPath, fileBuffer);
      return {
        success: true,
        savedPath: targetPath,
        fileName: safeFileName,
        folderPath: targetDir
      };
    } catch (err) {
      console.error('[Main] saveCaptureInVideoFolder error:', err);
      return { success: false, error: err.message };
    }
  });

  // Overwrite Original Lecture PDF File in its Original Source Location/Folder
  ipcMain.handle('media:overwritePdfFile', async (_event, payload = {}) => {
    try {
      const { filePath, videoFilePath, fileName, bytes, dataBase64 } = payload || {};
      let targetPath = '';

      if (filePath && typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0')) {
        const resolved = path.resolve(filePath.trim());
        const dir = path.dirname(resolved);
        if (dir && fs.existsSync(dir)) {
          targetPath = resolved;
        }
      }

      if (!targetPath && videoFilePath && typeof videoFilePath === 'string' && videoFilePath.trim() && !videoFilePath.includes('\0')) {
        const videoDir = path.dirname(videoFilePath.trim());
        if (videoDir && fs.existsSync(videoDir)) {
          const safeName = path.basename(String(fileName || 'Lecture_Notes.pdf'))
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .trim() || 'Lecture_Notes.pdf';
          targetPath = path.join(videoDir, safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`);
        }
      }

      if (!targetPath || path.extname(targetPath).toLowerCase() !== '.pdf') {
        return { success: false, error: 'Original PDF source path could not be resolved' };
      }

      let fileBuffer;
      if (bytes) {
        fileBuffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      } else if (typeof dataBase64 === 'string') {
        const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
        fileBuffer = Buffer.from(cleanB64, 'base64');
      } else {
        return { success: false, error: 'Missing PDF data payload' };
      }

      if (!fileBuffer || fileBuffer.length === 0) {
        return { success: false, error: 'Decoded PDF payload is empty' };
      }

      writeFileAtomically(targetPath, fileBuffer);
      return {
        success: true,
        savedPath: targetPath,
        fileName: path.basename(targetPath),
        folderPath: path.dirname(targetPath)
      };
    } catch (err) {
      console.error('[Main] overwritePdfFile error:', err);
      return { success: false, error: err.message };
    }
  });

  // Music Mode System Tray Background Playback Setting
  ipcMain.handle('app:setMusicBackgroundMode', (event, enabled) => {
    musicBackgroundMode = Boolean(enabled);
    return musicBackgroundMode;
  });

  // Custom Cache & Storage Repository Management
  ipcMain.handle('system:getCacheInfo', async () => {
    const cfg = loadAppConfig();
    const metrics = getDirectoryMetrics(cfg.cacheDir);
    const defaultDir = getDefaultCacheDir();
    return {
      cachePath: cfg.cacheDir,
      isDefault: path.resolve(cfg.cacheDir) === path.resolve(defaultDir),
      totalSizeBytes: metrics.totalSizeBytes,
      formattedSize: metrics.formattedSize,
      fileCount: metrics.fileCount
    };
  });

  ipcMain.handle('system:selectCacheDir', async () => {
    const dialogParent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
    const result = await dialog.showOpenDialog(dialogParent, {
      title: 'Select Custom Cache & Storage Folder',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate']
    });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }

    const selectedDir = result.filePaths[0];
    if (!fs.existsSync(selectedDir)) {
      try { fs.mkdirSync(selectedDir, { recursive: true }); } catch (e) {}
    }

    const cfg = loadAppConfig();
    cfg.cacheDir = selectedDir;
    saveAppConfig(cfg);

    const metrics = getDirectoryMetrics(selectedDir);
    const defaultDir = getDefaultCacheDir();

    return {
      success: true,
      cachePath: selectedDir,
      isDefault: path.resolve(selectedDir) === path.resolve(defaultDir),
      totalSizeBytes: metrics.totalSizeBytes,
      formattedSize: metrics.formattedSize,
      fileCount: metrics.fileCount
    };
  });

  ipcMain.handle('system:setCacheDir', async (event, customDir) => {
    if (!customDir || typeof customDir !== 'string') return null;
    const resolvedDir = path.resolve(customDir);
    if (!fs.existsSync(resolvedDir)) {
      try { fs.mkdirSync(resolvedDir, { recursive: true }); } catch (e) {}
    }
    const cfg = loadAppConfig();
    cfg.cacheDir = resolvedDir;
    saveAppConfig(cfg);
    const metrics = getDirectoryMetrics(resolvedDir);
    const defaultDir = getDefaultCacheDir();
    return {
      success: true,
      cachePath: resolvedDir,
      isDefault: path.resolve(resolvedDir) === path.resolve(defaultDir),
      totalSizeBytes: metrics.totalSizeBytes,
      formattedSize: metrics.formattedSize,
      fileCount: metrics.fileCount
    };
  });

  ipcMain.handle('system:resetCacheDir', async () => {
    const defaultDir = getDefaultCacheDir();
    if (!fs.existsSync(defaultDir)) {
      try { fs.mkdirSync(defaultDir, { recursive: true }); } catch (e) {}
    }
    const cfg = loadAppConfig();
    cfg.cacheDir = defaultDir;
    saveAppConfig(cfg);

    const metrics = getDirectoryMetrics(defaultDir);

    return {
      success: true,
      cachePath: defaultDir,
      isDefault: true,
      totalSizeBytes: metrics.totalSizeBytes,
      formattedSize: metrics.formattedSize,
      fileCount: metrics.fileCount
    };
  });

  ipcMain.handle('system:purgeCacheDir', async () => {
    const cfg = loadAppConfig();
    const result = purgeDirectoryContents(cfg.cacheDir);
    const updatedMetrics = getDirectoryMetrics(cfg.cacheDir);

    return {
      success: true,
      freedBytes: result.freedBytes,
      formattedFreed: result.formattedFreed,
      deletedCount: result.deletedCount,
      cachePath: cfg.cacheDir,
      totalSizeBytes: updatedMetrics.totalSizeBytes,
      formattedSize: updatedMetrics.formattedSize,
      fileCount: updatedMetrics.fileCount
    };
  });

  ipcMain.handle('system:openCacheFolder', async () => {
    const cfg = loadAppConfig();
    if (fs.existsSync(cfg.cacheDir)) {
      await shell.openPath(cfg.cacheDir);
      return { success: true };
    }
    return { success: false, error: 'Directory does not exist' };
  });

  // Native Disk Cache for Thumbnails in Active Storage Repository
  ipcMain.handle('cache:saveThumbnailFile', async (event, name, dataUrl) => {
    try {
      if (!name || !dataUrl || typeof dataUrl !== 'string') return false;
      const cfg = loadAppConfig();
      const thumbsDir = path.join(cfg.cacheDir, 'thumbnails');
      if (!fs.existsSync(thumbsDir)) {
        fs.mkdirSync(thumbsDir, { recursive: true });
      }

      const safeName = name.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 80);
      const hash = crypto.createHash('md5').update(name).digest('hex').slice(0, 10);
      const filePath = path.join(thumbsDir, `${safeName}_${hash}.jpg`);

      const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
      fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));
      return { success: true, filePath };
    } catch (e) {
      console.warn('[Cache] Save thumbnail file notice:', e.message);
      return false;
    }
  });

  ipcMain.handle('cache:getThumbnailFile', async (event, name) => {
    try {
      if (!name) return null;
      const cfg = loadAppConfig();
      const thumbsDir = path.join(cfg.cacheDir, 'thumbnails');
      if (!fs.existsSync(thumbsDir)) return null;

      const safeName = name.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 80);
      const hash = crypto.createHash('md5').update(name).digest('hex').slice(0, 10);
      const filePath = path.join(thumbsDir, `${safeName}_${hash}.jpg`);

      if (fs.existsSync(filePath)) {
        const data = fs.readFileSync(filePath);
        return `data:image/jpeg;base64,${data.toString('base64')}`;
      }
      return null;
    } catch (e) {
      return null;
    }
  });

  ipcMain.handle('cache:deleteThumbnailFile', async (event, name) => {
    try {
      if (!name) return false;
      const cfg = loadAppConfig();
      const thumbsDir = path.join(cfg.cacheDir, 'thumbnails');
      if (!fs.existsSync(thumbsDir)) return true;

      const safeName = name.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 80);
      const hash = crypto.createHash('md5').update(name).digest('hex').slice(0, 10);
      const filePath = path.join(thumbsDir, `${safeName}_${hash}.jpg`);

      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log('[Cache] 🗑️ Wiped thumbnail file on disk:', filePath);
      }
      return true;
    } catch (e) {
      return false;
    }
  });

  // Direct Startup Launch Media (consume once to avoid double launch)
  ipcMain.handle('app:getLaunchFile', async () => {
    if (launchFileDispatched) return null;
    if (!pendingLaunchFile) {
      pendingLaunchFile = parseMediaArg(process.argv);
    }
    if (pendingLaunchFile) {
      launchFileDispatched = true;
      const result = pendingLaunchFile;
      pendingLaunchFile = null;
      return result;
    }
    return null;
  });

  // Window Controls
  ipcMain.handle('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    const cfg = loadAppConfig();
    if ((cfg.closeToTray !== false) || musicBackgroundMode) {
      setupSystemTray();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      return { minimizedToTray: true };
    } else {
      isQuitting = true;
      app.quit();
      return { minimizedToTray: false };
    }
  });

  ipcMain.handle('window:quitCompletely', () => {
    isQuitting = true;
    app.quit();
  });

  ipcMain.handle('window:isMaximized', () => {
    return (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.isMaximized() : false;
  });

  // Custom Picture-in-Picture (PiP) Window Controls
  ipcMain.handle('pip:minimize', () => {
    if (pipWindow && !pipWindow.isDestroyed()) {
      pipWindow.minimize();
    }
  });

  ipcMain.handle('pip:close', () => {
    if (pipWindow && !pipWindow.isDestroyed()) {
      pipWindow.close();
    }
  });

  ipcMain.handle('pip:restoreMain', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  ipcMain.handle('pip:focus', () => {
    if (pipWindow && !pipWindow.isDestroyed()) {
      if (pipWindow.isMinimized()) pipWindow.restore();
      pipWindow.focus();
    }
  });

  ipcMain.handle('pip:getBounds', () => {
    if (pipWindow && !pipWindow.isDestroyed()) {
      return pipWindow.getBounds();
    }
    return null;
  });

  ipcMain.on('pip:setBounds', (_event, bounds) => {
    if (pipWindow && !pipWindow.isDestroyed() && bounds && typeof bounds.x === 'number' && typeof bounds.y === 'number') {
      try {
        const cur = pipWindow.getBounds();
        isProgrammaticPipResize = true;
        pipWindow.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: typeof bounds.width === 'number' ? Math.round(bounds.width) : cur.width,
          height: typeof bounds.height === 'number' ? Math.round(bounds.height) : cur.height
        }, false);
        setImmediate(() => { isProgrammaticPipResize = false; });
      } catch (e) {
        isProgrammaticPipResize = false;
      }
    }
  });

  ipcMain.on('pip:setAspectRatio', (_event, payload) => {
    const nextRatio = clampPipAspectRatio(payload && typeof payload === 'object' ? payload.ratio : payload);
    const resizeNow = Boolean(payload && typeof payload === 'object' ? payload.resizeNow : false);
    pipAspectRatio = nextRatio;

    if (pipWindow && !pipWindow.isDestroyed()) {
      try {
        const cur = pipWindow.getBounds();
        const disp = screen.getDisplayMatching(cur) || screen.getPrimaryDisplay();
        const wa = disp.workArea || { x: 0, y: 0, width: 1280, height: 720 };
        const limits = getPipSizeLimits(pipAspectRatio, wa);
        pipWindow.setMinimumSize(limits.minW, limits.minH);
        pipWindow.setAspectRatio(pipAspectRatio);

        if (resizeNow || Math.abs((cur.width / Math.max(1, cur.height)) - pipAspectRatio) > 0.015) {
          // Preserve approximate visual size while strictly locking to the new aspect ratio around bottom-right anchor
          const curArea = Math.max(limits.minW * limits.minH, cur.width * cur.height);
          let targetW = Math.round(Math.sqrt(curArea * limits.ratio));
          targetW = Math.max(limits.minW, Math.min(limits.maxW, targetW));
          let targetH = Math.round(targetW / limits.ratio);
          if (targetH < limits.minH || targetH > limits.maxH) {
            targetH = Math.max(limits.minH, Math.min(limits.maxH, targetH));
            targetW = Math.round(targetH * limits.ratio);
          }
          const rightEdge = cur.x + cur.width;
          const bottomEdge = cur.y + cur.height;
          const targetX = Math.max(wa.x, Math.min(wa.x + wa.width - targetW, rightEdge - targetW));
          const targetY = Math.max(wa.y, Math.min(wa.y + wa.height - targetH, bottomEdge - targetH));

          isProgrammaticPipResize = true;
          pipWindow.setBounds({
            x: Math.round(targetX),
            y: Math.round(targetY),
            width: targetW,
            height: targetH
          }, false);
          setImmediate(() => { isProgrammaticPipResize = false; });
        }
      } catch (e) {
        isProgrammaticPipResize = false;
      }
    }
  });

  // System Autostart & System Tray Settings IPC
  ipcMain.handle('system:getAutoStartTrayConfig', () => {
    const cfg = loadAppConfig();
    return {
      autoStart: cfg.autoStart !== false,
      closeToTray: cfg.closeToTray !== false
    };
  });

  ipcMain.handle('system:setAutoStart', (event, enabled) => {
    const cfg = loadAppConfig();
    cfg.autoStart = Boolean(enabled);
    saveAppConfig(cfg);
    applyAutoStartSetting(cfg.autoStart);
    updateTrayContextMenu();
    return {
      success: true,
      autoStart: cfg.autoStart,
      closeToTray: cfg.closeToTray !== false
    };
  });

  ipcMain.handle('system:setCloseToTray', (event, enabled) => {
    const cfg = loadAppConfig();
    cfg.closeToTray = Boolean(enabled);
    saveAppConfig(cfg);
    setupSystemTray();
    updateTrayContextMenu();
    return {
      success: true,
      autoStart: cfg.autoStart !== false,
      closeToTray: cfg.closeToTray
    };
  });

  // Explicitly release any active HTTP stream / read-ahead file handles before deleting on Windows
  ipcMain.handle('media:releaseFileLock', async (_event, filePath) => {
    if (!filePath || typeof filePath !== 'string') return { success: true };
    try {
      await releaseActiveStreamsForFile(filePath);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Permanent Media File Deletion on Disk (Windows lock-release + retry bridge)
  ipcMain.handle('media:permanentlyDeleteFile', async (event, filePath) => {
    if (!filePath || typeof filePath !== 'string' || !filePath.trim()) {
      return { success: false, error: 'Invalid or missing file path' };
    }
    const resolvedPath = normalizeNativePath(filePath);
    if (!resolvedPath || resolvedPath.includes('\0')) {
      return { success: false, error: 'Invalid file path' };
    }
    const lockKey = getStreamLockKey(resolvedPath);
    pendingDeletePaths.add(lockKey);

    try {
      // Release any open stream server handles or speculative read-ahead descriptors first
      await releaseActiveStreamsForFile(resolvedPath);

      if (!fs.existsSync(resolvedPath)) {
        return { success: true, note: 'File does not exist on disk' };
      }

      const retryDelays = [0, 120, 250, 450, 700, 1000];
      let lastErr = null;

      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (retryDelays[attempt] > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
          await releaseActiveStreamsForFile(resolvedPath);
        }

        if (!fs.existsSync(resolvedPath)) {
          return { success: true };
        }

        try {
          await fs.promises.unlink(resolvedPath);
          console.log('[Main] 🗑️ Permanently deleted file from disk:', resolvedPath);
          return { success: true, method: 'unlink' };
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code === 'ENOENT') {
            return { success: true };
          }
          lastErr = unlinkErr;

          // Fallback to Windows Recycle Bin / OS Trash when direct unlink is blocked
          const isLockError = unlinkErr && (unlinkErr.code === 'EBUSY' || unlinkErr.code === 'EPERM' || unlinkErr.code === 'EACCES' || unlinkErr.code === 'EMFILE');
          if (!isLockError || attempt >= 2) {
            try {
              await shell.trashItem(resolvedPath);
              if (!fs.existsSync(resolvedPath)) {
                console.log('[Main] 🗑️ Moved file to trash via shell:', resolvedPath);
                return { success: true, method: 'trash' };
              }
            } catch (trashErr) {
              lastErr = unlinkErr || trashErr;
            }
          }
        }
      }

      console.error('[Main] Failed to permanently delete file after retries:', resolvedPath, lastErr);
      return {
        success: false,
        error: (lastErr && lastErr.message) ? lastErr.message : 'File could not be deleted (file may be locked by another process)',
        code: (lastErr && lastErr.code) ? lastErr.code : 'DELETE_FAILED'
      };
    } catch (err) {
      console.error('[Main] Failed to permanently delete file:', err);
      return { success: false, error: err.message || 'Unknown deletion error' };
    } finally {
      pendingDeletePaths.delete(lockKey);
    }
  });
}

// ============================================================================
// 6. APP LIFECYCLE
// ============================================================================
app.whenReady().then(async () => {
  const initialCfg = loadAppConfig();
  applyAutoStartSetting(initialCfg.autoStart !== false);

  setupIpcHandlers();
  await createMainWindow();
  setupSystemTray();

  // If launched silently via --autostart flag, keep ready or show window smoothly
  if (process.argv.includes('--hidden-autostart') && mainWindow) {
    mainWindow.hide();
  }

  // Run 6-Hour Auto Purge on app startup and every 30 minutes
  try {
    purgeCacheOlderThan(initialCfg.cacheDir);
    if (autoPurgeInterval) clearInterval(autoPurgeInterval);
    autoPurgeInterval = setInterval(() => {
      try {
        const currentCfg = loadAppConfig();
        purgeCacheOlderThan(currentCfg.cacheDir);
      } catch (e) {}
    }, 30 * 60 * 1000);
  } catch (e) {
    console.warn('[AutoPurge] Startup purge notice:', e);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (autoPurgeInterval) {
    clearInterval(autoPurgeInterval);
    autoPurgeInterval = null;
  }
  if (pipResizeVerifyTimer) {
    clearTimeout(pipResizeVerifyTimer);
    pipResizeVerifyTimer = null;
  }
  speculativeBufferCache.clear();
  inFlightPrefetches.clear();
  if (pipWindow && !pipWindow.isDestroyed()) {
    try {
      pipWindow.close();
    } catch (e) {}
    pipWindow = null;
  }
  if (tray) {
    try {
      tray.destroy();
    } catch (e) {}
    tray = null;
  }
  if (internalStreamServer) {
    try {
      internalStreamServer.close();
    } catch (e) {}
    internalStreamServer = null;
  }
});

app.on('window-all-closed', () => {
  const cfg = loadAppConfig();
  if (process.platform !== 'darwin' && !musicBackgroundMode && cfg.closeToTray === false) {
    app.quit();
  }
});
