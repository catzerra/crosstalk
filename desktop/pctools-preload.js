// For the PC tools window only (a local page of this app, never the server's page).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pcTools', {
  get: (refresh) => ipcRenderer.invoke('pctools:get', Boolean(refresh)),
  setShare: (on) => ipcRenderer.invoke('pctools:share', Boolean(on)),
  setConnectors: (names) => ipcRenderer.invoke('pctools:connectors', Array.isArray(names) ? names.map(String) : []),
  onUpdate: (cb) => ipcRenderer.on('pctools:update', () => cb()),
  setMnemos: (patch) => ipcRenderer.invoke('pctools:mnemos', patch && typeof patch === 'object' ? { on: patch.on, write: patch.write } : {}),
  mnemosDir: () => ipcRenderer.invoke('pctools:mnemosDir'),
  mnemosCheck: () => ipcRenderer.invoke('pctools:mnemosCheck'),
  mnemosLogin: () => ipcRenderer.invoke('pctools:mnemosLogin'),
});
