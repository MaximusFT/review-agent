#!/usr/bin/env zsh
set -euo pipefail

ROOT="${0:A:h:h:h}"
node "$ROOT/src/review-agent.js"
