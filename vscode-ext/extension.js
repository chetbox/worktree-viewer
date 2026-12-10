// Open a Claude Code tab when a folder opens, unless one is already open (for example, a tab restored from last time).
const vscode = require('vscode');

exports.activate = async () => {
  if (!vscode.workspace.workspaceFolders?.length) return;
  const isClaude = tab => (tab.input?.viewType || '').includes('claudeVSCodePanel');
  if (vscode.window.tabGroups.all.some(g => g.tabs.some(isClaude))) return;
  await vscode.commands.executeCommand('claude-vscode.editor.open');
};
