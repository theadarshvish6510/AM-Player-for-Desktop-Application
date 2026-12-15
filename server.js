const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '150mb' }));

// Return clean JSON error on malformed JSON payloads instead of stack traces
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Malformed JSON request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: 'Payload exceeds size limit' });
  }
  return next(err);
});

const DELETABLE_EXTS = new Set([
  '.mp4', '.mkv', '.webm', '.avi', '.flv', '.mov', '.ts', '.m2ts', '.wmv', '.m4v', '.3gp', '.vob', '.ogv',
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma',
  '.pdf', '.srt', '.vtt', '.ass', '.ssa', '.lrc', '.sub', '.sbv', '.smi', '.sami', '.ttml', '.dfxp', '.xml', '.txt', '.json'
]);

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

// Serve static files from root directory with proper cache headers
app.use(express.static(__dirname, {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    }
    if (filePath.endsWith('.woff2')) {
      res.setHeader('Content-Type', 'font/woff2');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }
}));

// Rust Native Engine Telemetry & Hardware status endpoint
app.get('/api/rust/status', (req, res) => {
  res.json({
    status: 'online',
    version: '2.2.4',
    engine: 'AM Player Rust Native Core',
    modules: ['dsp', 'metadata', 'vlc_bridge'],
    hardwareAcceleration: 'Direct3D11 / DXVA2 / Vulkan Video Decode',
    memoryFootprint: '< 35MB RAM',
    maxFps: 120,
    zeroCopySlices: true
  });
});

// System-level file deletion endpoint for local environment
app.post('/api/fs/delete', (req, res) => {
  const { filePath } = req.body || {};
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
    return res.status(400).json({ success: false, error: 'Invalid or missing filePath' });
  }
  try {
    const resolved = path.resolve(filePath.trim());
    const ext = path.extname(resolved).toLowerCase();
    if (!DELETABLE_EXTS.has(ext)) {
      return res.status(400).json({ success: false, error: 'Unsupported file type for deletion' });
    }
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (!st.isFile()) {
        return res.status(400).json({ success: false, error: 'Target path is not a regular file' });
      }
      fs.unlinkSync(resolved);
      console.log(`[Server] 🗑️ Deleted file from disk: ${resolved}`);
      return res.json({ success: true });
    }
    return res.json({ success: true, note: 'File does not exist' });
  } catch (err) {
    console.error(`[Server] Error deleting file:`, err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// System-level PDF overwrite endpoint for local environment
app.post('/api/fs/write-pdf', (req, res) => {
  const { filePath, videoFilePath, fileName, dataBase64 } = req.body || {};
  if (!dataBase64 || typeof dataBase64 !== 'string') {
    return res.status(400).json({ success: false, error: 'Missing PDF data payload' });
  }
  try {
    let targetPath = '';
    if (filePath && typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0')) {
      const resolved = path.resolve(filePath.trim());
      if (path.extname(resolved).toLowerCase() === '.pdf' && fs.existsSync(path.dirname(resolved))) {
        targetPath = resolved;
      }
    }
    if (!targetPath && videoFilePath && typeof videoFilePath === 'string' && videoFilePath.trim() && !videoFilePath.includes('\0')) {
      const videoDir = path.dirname(path.resolve(videoFilePath.trim()));
      if (fs.existsSync(videoDir)) {
        const safeName = path.basename(String(fileName || 'Lecture_Notes.pdf'))
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
          .trim() || 'Lecture_Notes.pdf';
        targetPath = path.join(videoDir, safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`);
      }
    }
    if (!targetPath || path.extname(targetPath).toLowerCase() !== '.pdf') {
      return res.status(400).json({ success: false, error: 'Original PDF source path could not be resolved' });
    }
    const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ success: false, error: 'Decoded PDF payload is empty' });
    }
    writeFileAtomically(targetPath, buffer);
    return res.json({ success: true, savedPath: targetPath, fileName: path.basename(targetPath), folderPath: path.dirname(targetPath) });
  } catch (err) {
    console.error('[Server] Error overwriting PDF file:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Fallback to index.html for SPA/PWA routes (excluding missing files with extensions)
app.get('*', (req, res) => {
  if (path.extname(req.path)) {
    return res.status(404).send('Not Found');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

const server = app.listen(PORT, HOST, () => {
  console.log(`AM Player server running on http://${HOST}:${PORT}`);
});

server.on('error', (err) => {
  console.error('[Server] HTTP server error:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', err);
});


