#!/bin/sh
# Hooks can run with a minimal PATH, so also look where Node and Bun are usually installed.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.local/bin"
dir=$(dirname "$0")
for js in node bun; do
  command -v "$js" >/dev/null 2>&1 && exec "$js" "$dir/hook.mjs"
done
exit 0
