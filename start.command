#!/bin/zsh
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$HOME/.local/node/bin:$PATH"
if [[ ! -x .venv/bin/uvicorn || ! -f dist/index.html || ! -f admin-dist/index.html ]]; then
  uv venv --allow-existing --python 3.12
  uv pip install -r requirements.txt
  npm ci
  npm run build
fi
[[ -f .env.local ]] || (umask 077; cp .env.example .env.local)
exec .venv/bin/uvicorn app:app --host 127.0.0.1 --port "${ECHO_PORT:-8765}"
