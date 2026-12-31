'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopBridge', {
  isDesktop: true,
  getStorageInfo: () => ipcRenderer.invoke('desktop:get-storage-info'),
  openDataFolder: () => ipcRenderer.invoke('desktop:open-data-folder'),
  importLegacyData: () => ipcRenderer.invoke('desktop:import-legacy-data'),
});
