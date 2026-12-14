#!/bin/zsh
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$HOME/.local/node/bin:$PATH"
[[ -d node_modules/playwright-core ]] || npm ci --ignore-scripts
exec node run.mjs "$@"
