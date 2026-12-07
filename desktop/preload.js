// Nothing from Node or Electron is exposed to the page: Crosstalk runs exactly as on the website.
// The page can tell it is inside the desktop app from this flag, and can open this PC's PC tools window
// (the settings themselves can only be changed in that window).
const { contextBridge, ipcRenderer } = require('electron');
// It can also check for a newer Crosstalk Desktop and start the update (the page's "Check for updates").
contextBridge.exposeInMainWorld('crosstalkDesktop', {
  version: '1.5.1',
  platform: process.platform,
  pcTools: true,
  openPcTools: () => ipcRenderer.send('pctools:open'),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  updateState: () => ipcRenderer.invoke('update:state'),
  installUpdate: () => ipcRenderer.send('update:install'),
});
