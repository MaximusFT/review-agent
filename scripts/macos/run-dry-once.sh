#!/usr/bin/env zsh
set -euo pipefail

ROOT="${0:A:h:h:h}"
TMP_CONFIG="$ROOT/.state/tmp-review-agent.config.json"
mkdir -p "$ROOT/.state"
node -e "const fs=require('fs');const c=JSON.parse(fs.readFileSync('$ROOT/config/review-agent.config.json','utf8'));c.publishReviews=false;c.recordStateInDryRun=false;fs.writeFileSync('$TMP_CONFIG',JSON.stringify(c,null,2)+'\\n');"
REVIEW_AGENT_DRY_RUN=true REVIEW_AGENT_CONFIG="$TMP_CONFIG" node "$ROOT/src/review-agent.js"
rm -f "$TMP_CONFIG"
