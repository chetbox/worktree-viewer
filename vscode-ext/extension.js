// Open a Claude Code tab when a folder opens, unless one is already open (for example, a tab restored from last time).
// The tab resumes the folder's latest Claude session, so it keeps its name after the app restarts.
// If the app left a prompt for the folder (a task started from the home screen), the tab starts a new session and sends it.
const vscode = require('vscode');
const fs = require('fs'), path = require('path'), os = require('os');

// Claude keeps each folder's sessions in ~/.claude/projects/<the path, with every other character as '-'>/<id>.jsonl.
const encode = dir => dir.replace(/[^a-zA-Z0-9]/g, '-');
function latestSession(dir) {
  const proj = path.join(os.homedir(), '.claude/projects', encode(dir));
  try {
    return fs.readdirSync(proj).filter(f => f.endsWith('.jsonl'))
      .map(f => ({ id: f.slice(0, -6), t: fs.statSync(path.join(proj, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0]?.id;
  } catch { return undefined; }
}

// The app writes a task's prompt to vscode-data/task-prompts/<encoded folder>.txt. This extension is installed
// in vscode-data/extensions/<this extension>/. Reading the prompt removes it, so it is sent once.
function takePrompt(dir) {
  const f = path.join(__dirname, '../../task-prompts', encode(dir) + '.txt');
  try { const p = fs.readFileSync(f, 'utf8'); fs.rmSync(f); return p; } catch { return undefined; }
}

// Open a new Claude Code tab and send the prompt in it. The Claude Code extension's editor.open only fills in a
// prompt (its second argument). It sends one only when its last argument has a task, under a private Symbol key, so
// a Proxy hands the task over when the extension asks for that key. Returns false if it never asked, for example
// after the Claude Code extension changed.
async function openWithPrompt(prompt) {
  let asked = false;
  const opts = new Proxy({ programmatic: 'pin-to-panel' }, { get: (o, k) => {
    if (typeof k === 'symbol' && k.description === 'task') { asked = true; return { prompt }; }
    return o[k];
  } });
  await vscode.commands.executeCommand('claude-vscode.editor.open', undefined, undefined, undefined, undefined, undefined, opts);
  return asked;
}

exports.activate = async () => {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  const claudeTabs = vscode.window.tabGroups.all.flatMap(g => g.tabs)
    .filter(tab => (tab.input?.viewType || '').includes('claudeVSCodePanel'));
  const prompt = takePrompt(folder.uri.fsPath);
  if (prompt) {
    await vscode.window.tabGroups.close(claudeTabs.filter(tab => tab.label === 'Claude Code')); // empty ones
    if (await openWithPrompt(prompt)) return;
    await vscode.env.clipboard.writeText(prompt);
    return vscode.window.showWarningMessage('Could not send the task\'s prompt to Claude. It is on the clipboard: paste it into the Claude Code tab.');
  }
  // A tab that came back with its session shows the session's name. One labelled just "Claude Code" came back
  // empty, so swap it for the latest session.
  if (claudeTabs.some(tab => tab.label !== 'Claude Code')) return;
  await vscode.window.tabGroups.close(claudeTabs);
  await vscode.commands.executeCommand('claude-vscode.editor.open', latestSession(folder.uri.fsPath));
};
