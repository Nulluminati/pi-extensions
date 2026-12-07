#!/bin/sh
# Run a command while holding one machine-wide test lock.
#
# Several worktrees of this repository can run `npm run check` at the same
# time. Full test runs that overlap overload the machine, and timing-sensitive
# tests then fail. This wrapper makes the runs queue instead.
#
# Usage: sh scripts/with-test-lock.sh <command> [args...]
#
# PI_EXTENSIONS_TEST_LOCK overrides the lock file path. Without flock (for
# example on macOS without util-linux), the command runs without the lock.

lock="${PI_EXTENSIONS_TEST_LOCK:-${XDG_CACHE_HOME:-$HOME/.cache}/pi-extensions-test.lock}"

# A locked run that starts another locked run must not wait on itself.
if [ -n "$PI_EXTENSIONS_TEST_LOCK_HELD" ] || ! command -v flock >/dev/null 2>&1; then
  exec "$@"
fi

mkdir -p "$(dirname "$lock")"
export PI_EXTENSIONS_TEST_LOCK_HELD=1

if ! flock --nonblock "$lock" true 2>/dev/null; then
  echo "Another test run holds $lock. Waiting for it to finish." >&2
fi
exec flock "$lock" "$@"
