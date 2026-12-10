const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('appDir', ipcRenderer.sendSync('app-dir'));
contextBridge.exposeInMainWorld('api', {
  scan: () => ipcRenderer.invoke('scan'),
  missing: paths => ipcRenderer.invoke('missing', paths),
});
contextBridge.exposeInMainWorld('wt', {
  add: (repo, prompt) => ipcRenderer.invoke('wt:add', repo, prompt),
  pr: (repo, n, branch) => ipcRenderer.invoke('wt:pr', repo, n, branch),
  issue: (repo, n, branch) => ipcRenderer.invoke('wt:issue', repo, n, branch),
  remove: (repo, p, pids, force) => ipcRenderer.invoke('wt:remove', repo, p, pids, force),
});
contextBridge.exposeInMainWorld('setup', {
  set: (repo, cmd) => ipcRenderer.invoke('setup:set', repo, cmd),
  log: p => ipcRenderer.invoke('setup:log', p),
});
contextBridge.exposeInMainWorld('task', {
  setHome: repo => ipcRenderer.invoke('home:set', repo),
  addRepo: (task, repo) => ipcRenderer.invoke('task:repo', task, repo),
  remove: (home, task, repos, pids, force) => ipcRenderer.invoke('task:remove', home, task, repos, pids, force),
});
