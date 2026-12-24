// 给网页用的几个功能：移动 / 改大小 / 关闭窗口、改服务器地址、全屏字幕换屏幕（网页本身拿不到别的权限）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayHost', {
  platform: process.platform,
  getBounds: () => ipcRenderer.invoke('overlay:get-bounds'),
  setBounds: (b) => ipcRenderer.send('overlay:set-bounds', b),
  savePrefs: (prefs) => ipcRenderer.send('overlay:save-prefs', prefs), // 字幕的样子（颜色、位置、字号、透明度）：见 main.js
  close: () => ipcRenderer.send('overlay:close'),
  getServer: () => ipcRenderer.invoke('overlay:get-server'),
  setServer: (url) => ipcRenderer.invoke('overlay:set-server', url),
  allowTyping: (on) => ipcRenderer.send('overlay:allow-typing', on),
  // 全屏字幕（4.11）：换到下一个屏幕；现在在第几个屏幕
  moveScreen: () => ipcRenderer.invoke('overlay:move-screen'),
  screenInfo: () => ipcRenderer.invoke('overlay:screen-info'),
});
