const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('anonymChat', {
  getState: () => ipcRenderer.invoke('chat:get-state'),
  create: (endpoint) => ipcRenderer.invoke('chat:create', endpoint),
  join: (invite) => ipcRenderer.invoke('chat:join', invite),
  send: (text) => ipcRenderer.invoke('chat:send', text),
  close: () => ipcRenderer.invoke('chat:close'),
  readQrImage: () => ipcRenderer.invoke('chat:read-qr-image'),
  onState: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('Invalid listener');
    const handle = (_event, state) => listener(state);
    ipcRenderer.on('chat:state', handle);
    return () => ipcRenderer.removeListener('chat:state', handle);
  }
});
