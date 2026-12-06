// Nothing from Node or Electron is exposed to the page: Crosstalk runs exactly as on the website.
// The page can tell it is inside the desktop app from this flag.
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('crosstalkDesktop', { version: '1.0.0', platform: process.platform });
