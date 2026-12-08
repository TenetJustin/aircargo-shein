#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  python3.12 -m venv .venv
fi
if ! .venv/bin/python -c 'import fastapi, uvicorn, multipart, openpyxl, scipy' >/dev/null 2>&1; then
  .venv/bin/python -m pip install -r requirements.txt
fi
[ -f demo/verification.json ] || .venv/bin/python scripts/prepare_demo.py
F3_HOST="${F3_HOST:-127.0.0.1}" exec .venv/bin/python server.py
