// Nothing from Node or Electron is exposed to the page: Crosstalk runs exactly as on the website.
// The page can tell it is inside the desktop app from this flag, and can open this PC's PC tools window
// (the settings themselves can only be changed in that window).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('crosstalkDesktop', { version: '1.1.0', platform: process.platform, pcTools: true, openPcTools: () => ipcRenderer.send('pctools:open') });
