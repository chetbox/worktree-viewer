#!/bin/bash
# Hooks for Claude sessions started in a task (a worktree of the home repo), so they make other repos' worktrees with
# task-repo, where the app shows them under the task:
# - SessionStart: tells the session how to work in other repos.
# - PreToolUse (Bash): refuses `git worktree add`, saying to run task-repo instead. This covers subagents too.
# The app writes the home repo's path to ./home-repo. Outside a task, does nothing.
input=$(cat)
dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
home=$(cat "$dir/home-repo" 2>/dev/null); [ -n "$home" ] || exit 0
start=${CLAUDE_PROJECT_DIR:-$(jq -r '.cwd // empty' <<<"$input")}
start=${start%/repos/*} # started in one of the task's repos
task=$(git -C "$start" rev-parse --show-toplevel 2>/dev/null) || exit 0
common=$(git -C "$task" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
[ "$(dirname "$common")" = "$home" ] && [ "$task" != "$home" ] || exit 0
branch=$(git -C "$task" branch --show-current)

case $(jq -r '.hook_event_name' <<<"$input") in
SessionStart)
  jq -n --arg c "This session is in a task: $task, a worktree of the home repo $home, on branch $branch. Code lives in other repos.
Before you change, build or test another repo, run \`task-repo <path-to-repo>\` (it is on your PATH). It makes or reuses that repo's worktree for this task, at $task/repos/<repo-name> on branch $branch, and prints its path. Work and commit there.
The user wants all work in another repo done by subagents, even a small change, so that work in different repos runs in parallel. Don't edit, build or test another repo yourself. After running task-repo for each repo you need, start one subagent per repo, all in the same message, and give each the path that task-repo printed for its repo and what to do there. Don't run two subagents in the same repo at once, because they would share one worktree.
Don't make worktrees with \`git worktree add\`: they don't show up in the task." \
    '{hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:$c}}' ;;
PreToolUse)
  jq -r '.tool_input.command // ""' <<<"$input" | grep -qE 'worktree[[:space:]]+add' || exit 0
  jq -n --arg r "This session is in a task ($task, branch $branch). Don't use git worktree add here. Run \`task-repo <path-to-repo>\` instead: it makes that repo's worktree for this task (or reuses it) and prints its path. Work there." \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}' ;;
esac
