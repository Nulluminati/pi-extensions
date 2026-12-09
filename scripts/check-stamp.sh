#!/bin/sh
# Remember which working tree passed `npm run check`.
#
# The pre-commit hook runs the full check. When the same tree already passed
# the check by hand, the second run only loads the machine. This script lets
# the hook skip that repeat run.
#
# Usage:
#   sh scripts/check-stamp.sh run <command> [args...]
#     Run the command. If it passes and the working tree did not change
#     during the run, record the working tree hash.
#   sh scripts/check-stamp.sh fresh
#     Exit 0 if the tree to commit is the recorded tree, else exit 1.
#
# The hash covers tracked and untracked files that .gitignore does not
# exclude. The stamp lives in the worktree's own Git directory.

# Print the tree hash of the working tree, as `git add -A` would stage it.
#
# The hash comes from file content, never from the stat data in the index. A
# copy of the index keeps that stat data but not the index file's time, so
# Git stops calling the entries racy and trusts a stale entry for an edit
# that keeps the size and the timestamp. Reading the tree into a scratch
# index clears the stat data, so `git add -A` hashes every file again.
worktree_tree() {
  base=${1-}
  if [ -z "$base" ]; then
    base=$(git write-tree) || return 1
  fi
  scratch=$(mktemp) || return 1
  rm -f "$scratch"
  GIT_INDEX_FILE="$scratch" git read-tree "$base" &&
    GIT_INDEX_FILE="$scratch" git add -A &&
    GIT_INDEX_FILE="$scratch" git write-tree
  status=$?
  rm -f "$scratch"
  return $status
}

stamp_file() {
  git rev-parse --git-path pi-extensions-check-stamp
}

case "$1" in
  run)
    shift
    before=$(worktree_tree 2>/dev/null)
    # A hook exports GIT_DIR, GIT_INDEX_FILE and the other repository-local
    # variables. The checked command must not inherit them: a test fixture
    # that runs `git init` would re-initialize this repository and set
    # core.bare = true on it.
    (
      unset $(git rev-parse --local-env-vars 2>/dev/null)
      exec "$@"
    ) || exit $?
    if [ -n "$before" ] && [ "$(worktree_tree 2>/dev/null)" = "$before" ]; then
      echo "$before" >"$(stamp_file)"
    fi
    ;;
  fresh)
    stamp=$(cat "$(stamp_file 2>/dev/null)" 2>/dev/null) || exit 1
    staged=$(git write-tree 2>/dev/null) || exit 1
    current=$(worktree_tree "$staged" 2>/dev/null) || exit 1
    [ -n "$stamp" ] && [ "$stamp" = "$current" ] && [ "$stamp" = "$staged" ]
    ;;
  *)
    echo "usage: sh scripts/check-stamp.sh run <command> [args...] | fresh" >&2
    exit 2
    ;;
esac
