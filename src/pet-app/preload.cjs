const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zcodePet', {
  onRender(callback) {
    const listener = (_event, data) => {
      try { callback(data); } catch { /* 渲染层异常不拖垮主进程 */ }
    };
    ipcRenderer.on('pet:render', listener);
    return () => ipcRenderer.removeListener('pet:render', listener);
  },
  send(message) {
    ipcRenderer.send('pet:toMain', message);
  },
});
