# worktree-viewer

A macOS desktop app for juggling git worktrees and the Claude Code sessions running in them.

It scans your code folders for git repos and lists every worktree and open pull request. Click one to open it in an embedded VS Code with the Claude Code extension. A Claude Code tab opens with it, unless one is already open.

- See which worktrees have a `claude` process running in them.
- Create a worktree on a new, randomly named branch with one click.
- Check out a pull request into its own worktree (uses `gh pr checkout`).
- Remove a worktree. This also stops any Claude sessions running in it.
- Type `!<command>` in a Claude prompt to run a shell command in that worktree and see the output.

## Requirements

- macOS (it uses `pgrep` and `lsof` to find Claude sessions)
- [Node.js](https://nodejs.org/) and npm
- `git`
- [VS Code](https://code.visualstudio.com/) with the `code` command on your `PATH` (in VS Code, run **Shell Command: Install 'code' command in PATH**)
- [GitHub CLI](https://cli.github.com/) (`gh`), signed in with `gh auth login`, to list and check out PRs
- `jq`, used by the Claude wrapper and the `!command` hook

## Getting started

```sh
git clone https://github.com/chetbox/worktree-viewer
cd worktree-viewer
npm install
npm start
```

The first launch takes a while. `code serve-web` downloads the VS Code server, and then the app installs the Claude Code extension into `vscode-data/` in this folder. It also installs a small extension of its own, from `vscode-ext/`, that opens the Claude Code tab.

### Choosing which folders to scan

By default the app looks for repos up to 3 levels deep under `~/Code`. To scan other folders, pass them as arguments:

```sh
npm start -- ~/work ~/projects
```

or set `WT_ROOTS` to a colon-separated list:

```sh
WT_ROOTS=~/work:~/projects npm start
```

## Working on this app

To edit this app while you use it, run a second copy that reloads when you save:

```sh
npm run dev
```

Your normal window stays as it is, so your Claude sessions keep running. Check your changes in the "Worktrees (dev)" window.

The dev window works on your real worktrees, so "Remove" really removes them.

## Where worktrees go

New worktrees are created next to the repo, in a `<repo>-worktrees` folder:

```
~/Code/my-app
~/Code/my-app-worktrees/brave-otter
~/Code/my-app-worktrees/fix-login-bug
```

## Worktree names

Each worktree is named after the latest Claude session started in it: the name you gave it with `/rename`, or else the title Claude Code gave it. With no session, it shows its branch. To name a worktree yourself, right-click it and choose **Rename…**; save an empty name, or choose **Use the automatic name**, to go back. Names only change what the sidebar shows: branches and folders stay as they are.

## Setting up new worktrees

To run a command in each new worktree of a repo, such as `npm install`, right-click the repo's heading and choose **Set worktree setup command…**. Press Enter to save; save an empty box to remove the command.

The command runs in the background with `bash -l`, in the new worktree's folder. The worktree shows "setting up…" while it runs. If it fails, the worktree shows "setup failed": click that to see the end of the log. `task-repo` also runs the command, in the foreground. The commands are saved in `setup-commands.json` in this folder.

## Tasks across several repos: the home repo

For work that spans several repos, start every task from one "home" repo. When no worktree is open, the app shows its home screen. Pick the home repo there, or hover over a repo's heading and click 🏠. (Once there is a home repo, the 🏠 button no longer shows on other repos: right-click a repo's heading to change the home repo, or to pin it.) It moves to the top of the sidebar, and its **+ task** button starts a task: a new worktree of the home repo on a randomly named branch.

Once there is a home repo, the home screen asks what you want to work on. Type it and press Enter (Shift+Enter for a new line) to start a task: a new worktree, as with **+ task**, whose Claude Code tab starts a session and sends what you typed. The task's branch gets a short name from what you typed, such as `fix-login-redirect`. Claude Haiku makes the name, which takes a few seconds. If that fails, the branch is named after the first words you typed. Click the home repo's 🏠 to get back to the home screen.

A task keeps worktrees of the other repos it needs inside its own `repos/` folder, on a branch named after the task:

```
~/Code/home-worktrees/brave-otter                ← the task (branch brave-otter)
~/Code/home-worktrees/brave-otter/repos/my-app   ← my-app worktree (branch brave-otter)
~/Code/home-worktrees/brave-otter/repos/my-api   ← my-api worktree (branch brave-otter)
```

The sidebar lists these under the task. A Claude session started in the task folder can reach all of them.

To add a repo to a task:

- **Claude** runs `task-repo <path-to-repo>` from anywhere in the task. Claude sessions started from this app have `task-repo` on their `PATH`. Elsewhere, run `bin/task-repo` from this folder.
- **You** click **+ repo** on the task and pick any repo the app found.

Claude sessions started from this app in a task are told about `task-repo` when they start. If one of them, or one of its subagents, runs `git worktree add`, it is stopped and told to run `task-repo` instead, because the app wouldn't show that worktree under the task. You don't need to say any of this in the home repo. See `task-hook.sh`.

The new branch starts from the repo's `origin` default branch, or from the repo's local `HEAD` if it has no `origin`. If a branch with the task's name already exists in that repo, `task-repo` uses it. It also adds `/repos/` to the home repo's `.git/info/exclude`, so git ignores the task's `repos/` folder.

Clicking 🗑 on a task stops its Claude sessions and removes all its worktrees. All the branches are kept.

### What goes in the home repo

Put an `AGENTS.md` (or `CLAUDE.md`) in the home repo that lists the repos and how to use them. For example:

```markdown
# Home

Every task starts here. Code lives in other repos. Before you change a repo, add it to this task:

    task-repo <path>

This prints the path of the repo's worktree for this task (under `repos/`). Work and commit there.

## Repos

- `~/Code/my-app`: the web front end (React)
- `~/Code/my-api`: the backend API (Go)
```

## Security notes

- The embedded VS Code server listens on `127.0.0.1:8765` **without a connection token**. Any process on your machine can connect to it.
- Workspace trust is turned off in the embedded VS Code so the Claude Code extension can run.
- The `!command` hook runs whatever you type in a shell. It applies only to Claude sessions started from this app.
