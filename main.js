const { app, BrowserWindow, ipcMain, nativeTheme, shell } = require('electron');
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');

const PORT = 8765;
const DEV = !!process.env.WT_DEV;
// A dev copy runs next to the normal app, so give it its own browser data folder.
if (DEV) app.setPath('userData', app.getPath('userData') + '-dev');
const ROOTS = (process.argv.slice(2).filter(a => !a.startsWith('-') && a !== '.').length
  ? process.argv.slice(2).filter(a => !a.startsWith('-') && a !== '.')
  : (process.env.WT_ROOTS || path.join(os.homedir(), 'Code')).split(':'));

const run = (cmd, args, opts = {}) => new Promise(r =>
  execFile(cmd, args, { maxBuffer: 1 << 24, ...opts }, (e, out) => r(e ? '' : out)));

// Find git repos up to depth 3 under each root
function findRepos(dir, depth = 0, acc = []) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  if (ents.some(e => e.name === '.git' && e.isDirectory())) { acc.push(dir); }
  if (depth >= 3) return acc;
  for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    findRepos(path.join(dir, e.name), depth + 1, acc);
  return acc;
}

async function worktrees(repo) {
  const out = await run('git', ['-C', repo, 'worktree', 'list', '--porcelain']);
  return out.split('\n\n').filter(Boolean).map(b => {
    const w = {};
    for (const l of b.split('\n')) {
      const [k, ...v] = l.split(' ');
      if (k === 'worktree') w.path = v.join(' ');
      else if (k === 'branch') w.branch = v.join(' ').replace('refs/heads/', '');
      else if (k === 'detached') w.branch = '(detached)';
      else if (k === 'bare') w.bare = true;
    }
    return w;
  }).filter(w => w.path && !w.bare);
}

async function claudeSessions() {
  const pids = (await run('pgrep', ['-x', 'claude'])).split('\n').filter(Boolean);
  if (!pids.length) return [];
  const out = await run('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']);
  const res = []; let pid;
  for (const l of out.split('\n')) {
    if (l[0] === 'p') pid = l.slice(1);
    else if (l[0] === 'n') res.push({ pid, cwd: l.slice(1) });
  }
  return res;
}

// The name of the latest Claude session started in a folder: its /rename name, else the title Claude gave it.
// Claude keeps each folder's sessions in ~/.claude/projects/<the path, with every other character as '-'>/<id>.jsonl.
// Transcripts can be tens of MB, so each is read once, then only its new lines.
const transcripts = new Map(); // transcript path -> { read: bytes read so far, custom, ai }
function sessionTitle(dir) {
  const proj = path.join(os.homedir(), '.claude/projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  let files; try { files = fs.readdirSync(proj).filter(f => f.endsWith('.jsonl')); } catch { return undefined; }
  const latest = files.map(f => { try { const p = path.join(proj, f); return { p, st: fs.statSync(p) }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)[0];
  if (!latest) return undefined;
  let t = transcripts.get(latest.p);
  if (!t || latest.st.size < t.read) transcripts.set(latest.p, t = { read: 0 }); // new, or rewritten
  if (latest.st.size > t.read) readTitles(latest.p, t, latest.st.size);
  return t.custom || t.ai;
}
// Read whole lines from t.read up to size, keeping the last titles found.
function readTitles(file, t, size) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const buf = Buffer.alloc(size - t.read);
    fs.readSync(fd, buf, 0, buf.length, t.read);
    const end = buf.lastIndexOf(10); // the last line may be half written: leave it for next time
    if (end < 0) return;
    for (const l of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!l.includes('-title"')) continue;
      try { const o = JSON.parse(l); if (o.type === 'custom-title') t.custom = o.customTitle; else if (o.type === 'ai-title') t.ai = o.aiTitle; } catch {}
    }
    t.read += end + 1;
  } finally { fs.closeSync(fd); }
}

ipcMain.on('app-dir', e => { e.returnValue = __dirname; });
// Which of these folders no longer exist
ipcMain.handle('missing', (_, paths) => paths.filter(p => !fs.existsSync(p)));
// The home repo, for task-hook.sh. The page keeps the setting; this copies it where the hook can read it.
ipcMain.handle('home:set', (_, repo) => fs.writeFileSync(path.join(__dirname, 'home-repo'), repo));
ipcMain.handle('scan', async () => {
  const repos = [...new Set(ROOTS.flatMap(r => findRepos(r)))];
  const ext = await claudeSessions();
  const seen = new Set(), groups = [];
  for (const repo of repos) {
    const wts = (await worktrees(repo)).filter(w => !seen.has(w.path));
    wts.forEach(w => seen.add(w.path));
    if (!wts.length) continue;
    wts.forEach((w, i) => w.main = i === 0);
    for (const w of wts) {
      w.claude = ext.filter(s => s.cwd === w.path || s.cwd.startsWith(w.path + '/')).map(s => s.pid);
      w.title = sessionTitle(w.path);
    }
    const gh = ghFor(repo), wtFor = br => wts.find(w => w.branch === br)?.path;
    const prs = gh.prs.map(pr => ({ ...pr, wt: wtFor(pr.headRefName) }));
    groups.push({ repo, worktrees: wts, prs, issues: gh.issues }); // the page finds each issue's worktree
  }
  groups.sort((a, b) => b.worktrees.some(w => w.claude.length) - a.worktrees.some(w => w.claude.length));
  // Claude sessions not matched to any listed worktree
  const matched = new Set(groups.flatMap(g => g.worktrees.flatMap(w => w.claude)));
  return { roots: ROOTS, home: os.homedir(), groups, orphans: ext.filter(s => !matched.has(s.pid)), port: PORT,
    setupCommands: readSetup(), setups: Object.fromEntries(setups) };
});

// ---- Open GitHub PRs and issues (cached; refreshed in the background, at most once a minute per repo) ----
const ghCache = new Map();
let me; // my GitHub login
// A branch name from some text (an issue's title, or a task's name): the text in kebab case.
const kebabBranch = (text, fallback) => {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (s.length > 50 ? s.slice(0, 51).replace(/-[^-]*$/, '') : s) || fallback; // cut at a word boundary
};
function ghFor(repo) {
  let c = ghCache.get(repo);
  if (!c) ghCache.set(repo, c = { t: 0, prs: [], issues: [] });
  if (!c.busy && Date.now() - c.t > 60000) {
    c.busy = true;
    (async () => {
      const remote = await run('git', ['-C', repo, 'remote', 'get-url', 'origin']);
      if (remote.includes('github.com')) {
        const out = await run('gh', ['pr', 'list', '--limit', '50', '--json', 'number,title,headRefName,isDraft,author'], { cwd: repo });
        try { c.prs = JSON.parse(out).map(p => ({ ...p, author: p.author?.login })); } catch {}
        // All open issues; the ones assigned to me first.
        me ??= (await run('gh', ['api', 'user', '--jq', '.login'])).trim();
        const iss = await run('gh', ['issue', 'list', '--state', 'open', '--limit', '300', '--json', 'number,title,assignees'], { cwd: repo });
        try {
          c.issues = JSON.parse(iss).map(i => ({ number: i.number, title: i.title, branch: kebabBranch(i.title, 'issue'), mine: i.assignees.some(a => a.login === me) }))
            .sort((a, b) => b.mine - a.mine);
        } catch {}
      }
      c.t = Date.now(); c.busy = false;
    })();
  }
  return c;
}

// ---- Worktree setup commands: one per repo, run in each new worktree of it ----
// Kept in the app folder so the dev copy and bin/task-repo use the same commands.
const SETUP_FILE = path.join(__dirname, 'setup-commands.json');
const readSetup = () => { try { return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')); } catch { return {}; } };
ipcMain.handle('setup:set', (_, repo, cmd) => {
  const all = readSetup();
  if (cmd) all[repo] = cmd; else delete all[repo];
  fs.writeFileSync(SETUP_FILE, JSON.stringify(all, null, 2) + '\n');
});
// Setups that are running or failed, by worktree path. A setup that succeeds is dropped.
const setups = new Map();
function runSetup(repo, dir) {
  const cmd = readSetup()[repo]; if (!cmd) return;
  const logs = path.join(app.getPath('userData'), 'setup-logs');
  fs.mkdirSync(logs, { recursive: true });
  const log = path.join(logs, `${path.basename(repo)}-${path.basename(dir)}-${Date.now()}.log`);
  const fd = fs.openSync(log, 'a');
  fs.writeSync(fd, `$ ${cmd}\n`);
  setups.set(dir, { state: 'running', log });
  const p = spawn('bash', ['-lc', cmd], { cwd: dir, stdio: ['ignore', fd, fd], env: childEnv() });
  fs.closeSync(fd);
  const done = code => code === 0 ? setups.delete(dir) : setups.set(dir, { state: 'failed', log, code });
  p.on('exit', done); p.on('error', () => done(-1));
}
// The end of a failed setup's log. Reading it dismisses the failure.
ipcMain.handle('setup:log', (_, dir) => {
  const s = setups.get(dir); if (!s) return '';
  if (s.state === 'failed') setups.delete(dir);
  try { return fs.readFileSync(s.log, 'utf8').slice(-4000) + `\n\n(full log: ${s.log})`; } catch { return s.log; }
});

// ---- Worktree add/remove ----
const ADJ = ['happy','brave','calm','eager','fuzzy','gentle','jolly','lucky','mellow','nimble','plucky','quiet','sunny','swift','witty','zesty','cosy','bright','bouncy','merry'];
const NOUN = ['otter','badger','falcon','panda','heron','walrus','fox','koala','lemur','puffin','gecko','marmot','beaver','robin','tapir','yak','newt','owl','seal','wombat'];
const pick = a => a[Math.floor(Math.random() * a.length)];
const git = (args) => new Promise(r => execFile('git', args, (e, out, err) => r({ ok: !e, out, err: err || (e && e.message) })));

// A branch name for a task's prompt. Haiku sums up the prompt in a few words. If that fails, use the prompt's first words.
// Claude runs in the temp folder, so its session is not the latest one in the repo.
async function taskBranch(prompt) {
  const bin = fs.globSync(path.join(DATA, 'extensions/anthropic.claude-code-*/resources/native-binary/claude')).pop() || 'claude';
  const ask = 'Reply with only a git branch name for this task: 2 to 5 lowercase words in kebab case, such as fix-login-redirect. No other text.\n\nTask:\n' + prompt;
  const out = await run(bin, ['-p', '--model', 'haiku', ask], { cwd: os.tmpdir(), env: childEnv(), timeout: 20000 });
  return kebabBranch(out.trim().split('\n').pop(), '') || kebabBranch(prompt, 'task');
}

// With a prompt (a task started from the home screen), the branch is named after the prompt, and the Claude Code tab
// that opens in the worktree sends the prompt. Without one, the branch gets a random name.
ipcMain.handle('wt:add', async (_, repo, prompt) => {
  const base = path.join(path.dirname(repo), path.basename(repo) + '-worktrees');
  const taken = async (name, dir) => fs.existsSync(dir) || (await git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + name])).ok;
  let name, dir;
  if (prompt) {
    const stem = await taskBranch(prompt);
    for (let i = 1; await taken(name = i > 1 ? `${stem}-${i}` : stem, dir = path.join(base, name)); i++);
  } else do { name = `${pick(ADJ)}-${pick(NOUN)}`; dir = path.join(base, name); } while (await taken(name, dir));
  const r = await git(['-C', repo, 'worktree', 'add', '-b', name, dir]);
  if (!r.ok) return r;
  if (prompt) leavePrompt(dir, prompt);
  runSetup(repo, dir);
  return { ok: true, path: dir };
});
// vscode-ext/extension.js reads the prompt from here when VS Code opens the folder, and removes it.
function leavePrompt(dir, prompt) {
  const prompts = path.join(DATA, 'task-prompts');
  fs.mkdirSync(prompts, { recursive: true });
  fs.writeFileSync(path.join(prompts, dir.replace(/[^a-zA-Z0-9]/g, '-') + '.txt'), prompt);
}

// Check out a PR's branch as a new worktree (one worktree per branch).
ipcMain.handle('wt:pr', async (_, repo, number, branch) => {
  const base = path.join(path.dirname(repo), path.basename(repo) + '-worktrees');
  let dir = path.join(base, branch.replace(/[^\w.-]+/g, '-'));
  if (fs.existsSync(dir)) dir += '-pr' + number;
  const r = await git(['-C', repo, 'worktree', 'add', '--detach', dir]);
  if (!r.ok) return r;
  const c = await new Promise(res => execFile('gh', ['pr', 'checkout', String(number)], { cwd: dir },
    (e, out, err) => res({ ok: !e, err: err || (e && e.message) })));
  if (!c.ok) { await git(['-C', repo, 'worktree', 'remove', '--force', dir]); return c; }
  runSetup(repo, dir);
  return { ok: true, path: dir };
});

// Make a branch for an issue on GitHub (linked to the issue), then check it out as a new worktree.
ipcMain.handle('wt:issue', async (_, repo, number, branch) => {
  const base = path.join(path.dirname(repo), path.basename(repo) + '-worktrees');
  let dir = path.join(base, branch.replace(/[^\w.-]+/g, '-'));
  if (fs.existsSync(dir)) dir += '-issue' + number;
  // If the branch is already here, use it.
  if ((await git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + branch])).ok)
    return finish(await git(['-C', repo, 'worktree', 'add', dir, branch]));
  const d = await new Promise(res => execFile('gh', ['issue', 'develop', String(number), '--name', branch], { cwd: repo },
    (e, out, err) => res({ ok: !e, err: err || (e && e.message) })));
  if (!d.ok) return d;
  const f = await git(['-C', repo, 'fetch', 'origin', branch]);
  if (!f.ok) return f;
  return finish(await git(['-C', repo, 'worktree', 'add', '--track', '-b', branch, dir, 'origin/' + branch]));
  function finish(r) { if (r.ok) runSetup(repo, dir); return r.ok ? { ok: true, path: dir } : r; }
});

ipcMain.handle('wt:remove', async (_, repo, wtPath, extPids, force) => {
  // stop Claude sessions running in this worktree
  for (const pid of extPids || []) { try { process.kill(+pid, 'SIGTERM'); } catch {} }
  const r = await git(['-C', repo, 'worktree', 'remove', ...(force ? ['--force'] : []), wtPath]);
  return r;
});

// ---- Tasks: worktrees of the home repo. Each task holds worktrees of other repos in its repos/ folder. ----
// Add a repo to a task, the same way Claude does it from inside the task.
ipcMain.handle('task:repo', (_, task, repo) => new Promise(res =>
  execFile(path.join(__dirname, 'bin/task-repo'), [repo], { cwd: task },
    (e, out, err) => res(e?.code === 3 ? { ok: true, path: out.trim(), warn: err.slice(-4000) } // the worktree was made, but its setup failed
      : e ? { ok: false, err: err || e.message } : { ok: true, path: out.trim() }))));

// Remove a task: stop its Claude sessions, remove its repos' worktrees, then the task's own worktree. Branches are kept.
// Stops at the first worktree that git won't remove, so the task is never left without the worktrees it lists.
ipcMain.handle('task:remove', async (_, home, task, repos, pids, force) => {
  for (const pid of pids || []) { try { process.kill(+pid, 'SIGTERM'); } catch {} }
  for (const r of [...repos, { repo: home, path: task }]) {
    if (!fs.existsSync(r.path)) { await git(['-C', r.repo, 'worktree', 'prune']); continue; } // removed by an earlier attempt
    const res = await git(['-C', r.repo, 'worktree', 'remove', ...(force ? ['--force'] : []), r.path]);
    if (!res.ok) return { ok: false, path: r.path, err: res.err };
  }
  return { ok: true };
});

// Install the Claude Code extension, and ours that opens a Claude Code tab (vscode-ext/), into the embedded VS Code server if missing
const DATA = path.join(__dirname, 'vscode-data');
function ensureExtension() {
  const extDir = path.join(DATA, 'extensions');
  const have = id => fs.existsSync(extDir) && fs.readdirSync(extDir).some(n => n.startsWith(id));
  const ours = JSON.parse(fs.readFileSync(path.join(__dirname, 'vscode-ext/package.json'), 'utf8'));
  const install = [have('anthropic.claude-code') ? null : 'anthropic.claude-code',
    have(`${ours.publisher}.${ours.name}-${ours.version}`) ? null : buildVsix(ours)].filter(Boolean);
  if (!install.length) return;
  const base = path.join(os.homedir(), '.vscode/cli/serve-web');
  let dirs = []; try { dirs = fs.readdirSync(base).filter(d => fs.existsSync(path.join(base, d, 'bin/code-server'))); } catch {}
  if (!dirs.length) return setTimeout(ensureExtension, 5000); // server still downloading
  const bin = path.join(base, dirs.sort((a, b) => fs.statSync(path.join(base, b)).mtimeMs - fs.statSync(path.join(base, a)).mtimeMs)[0], 'bin/code-server');
  execFile(bin, ['--server-data-dir', DATA, '--extensions-dir', extDir, ...install.flatMap(x => ['--install-extension', x])], { env: childEnv() },
    (e, out, err) => console.log('extension install:', install.map(x => path.basename(x)).join(', '), e ? err : 'ok'));
}
// Package vscode-ext/ as a VSIX (a zip with a manifest), which is the only local form the server installs. Returns its path.
function buildVsix(pkg) {
  const dir = path.join(DATA, 'vsix'), out = path.join(DATA, `${pkg.name}.vsix`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(__dirname, 'vscode-ext'), path.join(dir, 'extension'), { recursive: true });
  fs.writeFileSync(path.join(dir, '[Content_Types].xml'), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>`);
  fs.writeFileSync(path.join(dir, 'extension.vsixmanifest'), `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata><Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}"/><DisplayName>${pkg.displayName}</DisplayName><Description>${pkg.description}</Description></Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>
</PackageManifest>`);
  fs.rmSync(out, { force: true });
  execFileSync('zip', ['-qrX', out, '.'], { cwd: dir });
  fs.rmSync(dir, { recursive: true });
  return out;
}

// Env for the embedded VS Code server (and so its terminals/extensions): drop vars leaked
// from Electron, npm/npx, and any parent Claude session.
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(ELECTRON_|CHROME_|npm_|CLAUDE)/i.test(k) && !['NODE', 'NODE_OPTIONS', 'NODE_ENV', 'INIT_CWD'].includes(k)));

// Resolve true if a VS Code server already listens on PORT (for example, one that the other copy started).
const serverUp = () => new Promise(r => {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 1000 }, res => { res.resume(); r(true); });
  req.on('error', () => r(false)); req.on('timeout', () => { req.destroy(); r(false); });
});

let server;
async function startServer() {
  ensureExtension();
  if (await serverUp()) return console.log(`Using the VS Code server that already runs on port ${PORT}`);
  // Write output to a file, not to this app's stdio. The server can outlive the app. If it holds the app's
  // terminal and that terminal closes, every later process spawn fails with EBADF and no extension starts.
  fs.mkdirSync(DATA, { recursive: true });
  const log = fs.openSync(path.join(DATA, 'server.log'), 'a');
  server = spawn('code', ['serve-web', '--without-connection-token', '--accept-server-license-terms',
    '--host', '127.0.0.1', '--server-data-dir', DATA, '--port', String(PORT)], { stdio: ['ignore', log, log], env: childEnv() });
  fs.closeSync(log);
}

// Two copies on the same browser data folder can't both open VS Code's storage, and VS Code then shows nothing.
// So a second copy only brings the first copy's window to the front.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark'; // VS Code web picks its default theme from prefers-color-scheme
  app.dock?.setIcon(path.join(__dirname, 'icon.png')); // icon.png is made from icon.svg
  startServer();
  const win = new BrowserWindow({ width: 1500, height: 950, title: DEV ? 'Worktrees (dev)' : 'Worktrees',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), webviewTag: true } });
  win.loadFile('index.html');
  if (DEV) watchForChanges(win);
  if (process.env.WT_SHOT) { // debug: click first worktree, then screenshot
    setTimeout(() => win.webContents.executeJavaScript(process.env.WT_JS || "document.querySelector('[data-new]').click()"), 4000);
    setTimeout(async () => { if (process.env.WT_JS2) console.log('JS2>', await win.webContents.executeJavaScript(process.env.WT_JS2));
      fs.writeFileSync(process.env.WT_SHOT, (await win.capturePage()).toPNG()); app.quit(); }, +(process.env.WT_WAIT || 25000));
  }
});
// Dev mode: reload the window when index.html changes, and restart the app when main.js or preload.js changes.
// Watch the folder, not the files, because some editors save by replacing the file.
function watchForChanges(win) {
  let timer;
  fs.watch(__dirname, (_, file) => {
    if (!['index.html', 'main.js', 'preload.js'].includes(file)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (file === 'index.html') { console.log('index.html changed: reloading'); win.webContents.reloadIgnoringCache(); }
      else { console.log(file + ' changed: restarting'); app.relaunch(); app.quit(); }
    }, 200);
  });
}

// Links clicked in VS Code (window.open from the webview) open in the default browser, not a new Electron window.
app.on('web-contents-created', (_, wc) => {
  if (wc.getType() !== 'webview') return;
  wc.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.on('window-all-closed', () => app.quit());
app.on('quit', () => server && server.kill());
