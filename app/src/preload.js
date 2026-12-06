// Bridge between the sandboxed renderer and the main process. Terminal
// channels are tagged with a session id — one session per tab.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('limpet', {
  // 'win32' | 'darwin' | 'linux': the renderer picks key handling and the
  // modifier symbols by it (it has no Node access of its own).
  platform: process.platform,
  setupInfo: () => ipcRenderer.invoke('setup:info'),
  // An application-menu item was picked (macOS has a menu bar): 'new-tab'.
  onMenuAction: (cb) => ipcRenderer.on('menu:action', (_e, action) => cb(action)),
  // Full screen hides the macOS title bar and its window buttons, so the tab
  // bar shows its own: 'close' | 'minimize' | 'exit-fullscreen'.
  isFullScreen: () => ipcRenderer.invoke('window:is-fullscreen'),
  onFullScreen: (cb) => ipcRenderer.on('window:fullscreen', (_e, on) => cb(on)),
  windowControl: (action) => ipcRenderer.send('window:control', action),
  // macOS: whether this window is the key window (its title bar greys when not).
  onWindowKey: (cb) => ipcRenderer.on('window:key', (_e, on) => cb(on)),
  dockActivity: (id, value) => ipcRenderer.send('dock:activity', id, value),
  createSession: (options) => ipcRenderer.invoke('term:create', options),
  restoreWorkspace: () => ipcRenderer.invoke('workspace:restore'),
  sessionTitle: (id, title) => ipcRenderer.send('term:title', { id, title }),
  sessionReady: (id) => ipcRenderer.invoke('term:ready', id),
  closeSession: (id) => ipcRenderer.invoke('term:close', id),
  restartSession: (id) => ipcRenderer.invoke('term:restart', id),
  // Dragging tabs (tab-drag-ui.js <-> tab-drag.js).
  tabWarm: () => ipcRenderer.send('tab:warm'),
  tabDragStart: (info) => ipcRenderer.invoke('tab:drag-start', info),
  tabDragStop: (how) => ipcRenderer.send('tab:drag-stop', how),
  tabOrder: (ids) => ipcRenderer.send('tab:order', ids),
  tabSnapshot: (id, snapshot) => ipcRenderer.send('tab:snapshot', { id, snapshot }),
  tabAdopted: (id) => ipcRenderer.send('tab:adopted', id),
  onTabDragOver: (cb) => ipcRenderer.on('tab:drag-over', (_e, p) => cb(p)),
  onTabDragEnd: (cb) => ipcRenderer.on('tab:drag-end', (_e, p) => cb(p)),
  onTabDragDone: (cb) => ipcRenderer.on('tab:drag-done', () => cb()),
  onTabHold: (cb) => ipcRenderer.on('tab:hold', (_e, id) => cb(id)),
  onTabRelease: (cb) => ipcRenderer.on('tab:release', (_e, id) => cb(id)),
  onTabAdopt: (cb) => ipcRenderer.on('tab:adopt', (_e, p) => cb(p)),
  onTermRestore: (cb) => ipcRenderer.on('term:restore', (_e, p) => cb(p)),
  onData: (cb) => ipcRenderer.on('term:data', (_e, p) => cb(p)),
  onExit: (cb) => ipcRenderer.on('term:exit', (_e, p) => cb(p)),
  sendInput: (id, data) => ipcRenderer.send('term:input', { id, data }),
  resize: (id, cols, rows) => ipcRenderer.send('term:resize', { id, cols, rows }),
  dropFiles: (id, paths) => ipcRenderer.invoke('term:drop-files', { id, paths }),
  onTransfer: (cb) => ipcRenderer.on('transfer:status', (_e, p) => cb(p)),
  getSessionStatus: (id) => ipcRenderer.invoke('term:status', id),
  cancelTransfer: (sessionId, id) => ipcRenderer.invoke('transfer:cancel', { sessionId, id }),
  retryTransfer: (sessionId, id) => ipcRenderer.invoke('transfer:retry', { sessionId, id }),
  // A dropped File's local path ('' when it isn't backed by a file on disk).
  pathForFile: (file) => webUtils.getPathForFile(file),
  considerBackdrop: (id, snapshot, title) => ipcRenderer.invoke('term:backdrop-candidate', { id, snapshot, title }),
  onBackdrop: (cb) => ipcRenderer.on('term:backdrop', (_e, p) => cb(p)),
  onBackdropStatus: (cb) => ipcRenderer.on('term:backdrop-status', (_e, p) => cb(p)),
  backdropSetupState: () => ipcRenderer.invoke('backdrop:setup-state'),
  installBackdrop: () => ipcRenderer.invoke('backdrop:install'),
  cancelBackdropSetup: () => ipcRenderer.invoke('backdrop:cancel'),
  onBackdropSetup: (cb) => ipcRenderer.on('backdrop:setup', (_e, p) => cb(p)),
  clipboardCopy: (text) => ipcRenderer.invoke('clip:write', text),
  clipboardPaste: (id) => ipcRenderer.invoke('clip:read', id),
  openExternal: (url) => ipcRenderer.invoke('external:open', url),
  onMedia: (cb) => ipcRenderer.on('media:show', (_e, p) => cb(p)),
  onReels: (cb) => ipcRenderer.on('reels:toggle', (_e, url) => cb(url)),
  claudeAccounts: (id) => ipcRenderer.invoke('claude:accounts', id),
  claudeUsage: (id) => ipcRenderer.invoke('claude:usage', id),
  claudeSession: (id) => ipcRenderer.invoke('claude:session', id),
  claudeSwitch: (id, cmd) => ipcRenderer.invoke('claude:switch', { id, cmd }),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  getSettingsSync: () => ipcRenderer.sendSync('settings:get-sync'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  onSettingsChanged: (cb) => ipcRenderer.on('settings:changed', (_e, values) => cb(values)),
  onFailoverOffer: (cb) => ipcRenderer.on('failover:offer', (_e, p) => cb(p)),
});
