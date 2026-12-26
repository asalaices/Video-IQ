# Mandatory branch cleanup after merge

Once this session has **verified** that its task branch is merged into authoritative `main` (the PR is merged, or the branch tip is an ancestor of `origin/main`), complete cleanup in the same session:

1. Delete this session's remote branch.
2. Delete this session's local branch.
3. Remove this session's task worktree.
4. Run `git fetch --prune`.

Work is not complete until cleanup is done or a blocker is reported.

## Safety limits

Never delete a branch that is dirty, has unpushed commits ("pending flush"), has an open PR, is protected (`main` or the default branch), is checked out in another worktree, or was not created by this session.

Never force-delete unmerged work (no `git branch -D` on unmerged branches). Never use `--no-verify`.

Report any of those cases as pending.

GitHub "Automatically delete head branches" is enabled. If the remote branch is already gone after merge, that counts as success for remote cleanup; still delete the local branch and remove the worktree.
