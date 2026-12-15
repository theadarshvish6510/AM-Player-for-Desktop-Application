/**
 * Adarsh's Media Player (AM Player) - Electron Preload Script
 * Exposes secure `window.electronVLC` APIs to renderer process via contextBridge.
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function addSafeIpcListener(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const handler = (_event, ...args) => {
    try {
      callback(...args);
    } catch (err) {
      console.error(`[Preload] IPC listener error on ${channel}:`, err);
    }
  };
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('electronVLC', {
  isElectron: true,
  isNativeDesktop: true,
  platform: process.platform,

  // File Picker Dialogs & Folder Scanner
  openNativeFileDialog: (options) => ipcRenderer.invoke('dialog:openFile', options),
  openNativeFolderDialog: () => ipcRenderer.invoke('dialog:openFolder'),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  openFile: (options) => ipcRenderer.invoke('dialog:openFile', options),
  scanFolder: (folderPath) => ipcRenderer.invoke('media:scanFolder', folderPath),

  // Shell & External URL/App Launcher
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Persistent Custom 10-Folder Directory Watcher & Shortcuts
  getCustomFolders: () => ipcRenderer.invoke('app:getCustomFolders'),
  loadCustomFolders: () => ipcRenderer.invoke('app:getCustomFolders'),
  saveCustomFolders: (folders) => ipcRenderer.invoke('app:saveCustomFolders', folders),
  getShortcuts: () => ipcRenderer.invoke('app:getShortcuts'),
  saveShortcuts: (shortcuts) => ipcRenderer.invoke('app:saveShortcuts', shortcuts),

  // Hardware-Accelerated LibVLC Configuration
  getVlcConfig: () => ipcRenderer.invoke('vlc:getConfig'),

  // Natural Episode/File Detection, Subtitle & PDF Auto-Detection, and Direct Capture Save
  getAdjacentEpisodes: (filePath) => ipcRenderer.invoke('media:getAdjacentEpisodes', filePath),
  findMatchingSubtitles: (filePath) => ipcRenderer.invoke('media:findMatchingSubtitles', filePath),
  readSubtitleFile: (subPath) => ipcRenderer.invoke('media:readSubFile', subPath),
  findMatchingPdf: (filePath) => ipcRenderer.invoke('media:findMatchingPdf', filePath),
  saveCaptureInVideoFolder: (payload) => ipcRenderer.invoke('media:saveCaptureInVideoFolder', payload),
  overwritePdfFile: (payload) => ipcRenderer.invoke('media:overwritePdfFile', payload),

  // Native Audio Metadata & Cover Art Extraction
  extractAudioCover: (filePath) => ipcRenderer.invoke('media:extractAudioCover', filePath),

  // Music Background Playback Mode in System Tray
  setMusicBackgroundMode: (enabled) => ipcRenderer.invoke('app:setMusicBackgroundMode', enabled),

  // Custom Cache & Storage Repository Management
  getCacheInfo: () => ipcRenderer.invoke('system:getCacheInfo'),
  selectCacheDirectory: () => ipcRenderer.invoke('system:selectCacheDir'),
  setCacheDirectory: (dirPath) => ipcRenderer.invoke('system:setCacheDir', dirPath),
  resetCacheDirectory: () => ipcRenderer.invoke('system:resetCacheDir'),
  purgeCacheDirectory: () => ipcRenderer.invoke('system:purgeCacheDir'),
  openCacheFolder: () => ipcRenderer.invoke('system:openCacheFolder'),
  saveThumbnailDisk: (name, dataUrl) => ipcRenderer.invoke('cache:saveThumbnailFile', name, dataUrl),
  getThumbnailDisk: (name) => ipcRenderer.invoke('cache:getThumbnailFile', name),
  deleteThumbnailDisk: (name) => ipcRenderer.invoke('cache:deleteThumbnailFile', name),

  // Direct File Launch & Startup Parameter
  getLaunchFile: () => ipcRenderer.invoke('app:getLaunchFile'),
  onOpenFile: (callback) => addSafeIpcListener('app:open-file', callback),

  // Permanent & Recycle Bin File Deletion on Disk
  releaseFileLock: (filePath) => ipcRenderer.invoke('media:releaseFileLock', filePath),
  permanentlyDeleteFile: (filePath) => ipcRenderer.invoke('media:permanentlyDeleteFile', filePath),
  deleteFile: (filePath) => ipcRenderer.invoke('media:permanentlyDeleteFile', filePath),
  trashItem: (filePath) => ipcRenderer.invoke('media:permanentlyDeleteFile', filePath),
  deleteMediaFile: (filePath) => ipcRenderer.invoke('media:permanentlyDeleteFile', filePath),

  // Window Controls
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowMaximize: () => ipcRenderer.invoke('window:maximize'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  quitCompletely: () => ipcRenderer.invoke('window:quitCompletely'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // Custom Picture-in-Picture (PiP) Window Controls
  pipMinimize: () => ipcRenderer.invoke('pip:minimize'),
  pipClose: () => ipcRenderer.invoke('pip:close'),
  pipRestoreMain: () => ipcRenderer.invoke('pip:restoreMain'),
  pipFocus: () => ipcRenderer.invoke('pip:focus'),
  pipGetBounds: () => ipcRenderer.invoke('pip:getBounds'),
  pipSetBounds: (bounds) => ipcRenderer.send('pip:setBounds', bounds),
  pipSetAspectRatio: (ratio, resizeNow = false) => ipcRenderer.send('pip:setAspectRatio', { ratio, resizeNow }),
  onPipClosed: (callback) => addSafeIpcListener('pip:window-closed', callback),
  onPipBack: (callback) => addSafeIpcListener('pip:back-pressed', callback),

  // System Autostart & System Tray Configuration
  getAutoStartTrayConfig: () => ipcRenderer.invoke('system:getAutoStartTrayConfig'),
  setAutoStart: (enabled) => ipcRenderer.invoke('system:setAutoStart', enabled),
  setCloseToTray: (enabled) => ipcRenderer.invoke('system:setCloseToTray', enabled),
  onSystemConfigUpdated: (callback) => addSafeIpcListener('system-config-updated', callback),

  // Event Listeners from Main Process
  onTrayMediaAction: (callback) => addSafeIpcListener('tray-media-action', callback),
  onWindowStateChange: (callback) => addSafeIpcListener('window-state-changed', callback)
});

