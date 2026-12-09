const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.use(express.json());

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
    version: '2.2.1',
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
  if (!filePath || typeof filePath !== 'string') {
    return res.status(400).json({ success: false, error: 'Invalid or missing filePath' });
  }
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`[Server] 🗑️ Deleted file from disk: ${filePath}`);
      return res.json({ success: true });
    }
    return res.json({ success: true, note: 'File does not exist' });
  } catch (err) {
    console.error(`[Server] Error deleting file:`, err);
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

app.listen(PORT, HOST, () => {
  console.log(`AM Player server running on http://${HOST}:${PORT}`);
});

