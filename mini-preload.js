const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mini', {
  onState: (cb) => ipcRenderer.on('mini:state', (_e, s) => cb(s)),
  cmd: (c) => ipcRenderer.send('mini:cmd', c),
  expand: () => ipcRenderer.send('mini:expand'),
});
