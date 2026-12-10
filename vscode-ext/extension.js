// Open a Claude Code tab when a folder opens, unless one is already open (for example, a tab restored from last time).
// The tab resumes the folder's latest Claude session, so it keeps its name after the app restarts.
const vscode = require('vscode');
const fs = require('fs'), path = require('path'), os = require('os');

// Claude keeps each folder's sessions in ~/.claude/projects/<the path, with every other character as '-'>/<id>.jsonl.
function latestSession(dir) {
  const proj = path.join(os.homedir(), '.claude/projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    return fs.readdirSync(proj).filter(f => f.endsWith('.jsonl'))
      .map(f => ({ id: f.slice(0, -6), t: fs.statSync(path.join(proj, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0]?.id;
  } catch { return undefined; }
}

exports.activate = async () => {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  const claudeTabs = vscode.window.tabGroups.all.flatMap(g => g.tabs)
    .filter(tab => (tab.input?.viewType || '').includes('claudeVSCodePanel'));
  // A tab that came back with its session shows the session's name. One labelled just "Claude Code" came back
  // empty, so swap it for the latest session.
  if (claudeTabs.some(tab => tab.label !== 'Claude Code')) return;
  await vscode.window.tabGroups.close(claudeTabs);
  await vscode.commands.executeCommand('claude-vscode.editor.open', latestSession(folder.uri.fsPath));
};
