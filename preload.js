const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  whipCrack: () => ipcRenderer.send('whip-crack'),
  hideOverlay: () => ipcRenderer.send('hide-overlay'),
  onSpawnWhip: (fn) => ipcRenderer.on('spawn-whip', () => fn()),
  onDropWhip: (fn) => ipcRenderer.on('drop-whip', () => fn()),
  onExplosionText: (fn) => ipcRenderer.on('explosion-text', (_e, text) => fn(text)),
  onAutoWhip: (fn) => ipcRenderer.on('auto-whip', (_e, cursorX, cursorY) => fn(cursorX, cursorY)),
});
