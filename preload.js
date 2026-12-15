const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('salaryAPI', {
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (store) => ipcRenderer.invoke('store:save', store),
  openMain: (tab) => ipcRenderer.invoke('app:open-main', tab),
  toggleWidget: () => ipcRenderer.invoke('app:toggle-widget'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  exportCSV: (csvContent) => ipcRenderer.invoke('export:csv', csvContent),
  exportJSON: (jsonContent) => ipcRenderer.invoke('export:json', jsonContent),
  onStoreUpdated: (cb) => {
    ipcRenderer.removeAllListeners('store-updated');
    ipcRenderer.on('store-updated', (_e, store) => cb(store));
  },
  onNavigateTab: (cb) => {
    ipcRenderer.removeAllListeners('navigate-tab');
    ipcRenderer.on('navigate-tab', (_e, tab) => cb(tab));
  }
});
