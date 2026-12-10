#!/usr/bin/env sh
# Catalog static review for desktop/plugin.js. Exits non-zero on any finding.
# Run from the repo root: sh scripts/static-check.sh
set -eu

file=desktop/plugin.js
status=0

node --check "$file"

banned='(^|[^A-Za-z0-9_])fetch([^A-Za-z0-9_]|$)|XMLHttpRequest|WebSocket|eval\(|new Function|import\(|approval\.respond|clarify\.respond|restartGateway|data-slot|data-sidebar|data-testid|MutationObserver|window\.hermesDesktop'
if grep -nE "$banned" "$file"; then
  echo "static-check: banned pattern found in $file" >&2
  status=1
fi

bad_imports=$(grep -oE "from '[^']+'" "$file" | grep -vE "^from '(@hermes/plugin-sdk|react|react/jsx-runtime)'$" || true)
if [ -n "$bad_imports" ]; then
  echo "static-check: imports outside the allowed three:" >&2
  echo "$bad_imports" >&2
  status=1
fi

if grep -nE "^\s*import\s+['\"]" "$file"; then
  echo "static-check: side-effect imports are not allowed" >&2
  status=1
fi

if grep -nE "require\(" "$file"; then
  echo "static-check: require() is not allowed" >&2
  status=1
fi

[ "$status" -eq 0 ] && echo "static-check: OK"
exit "$status"
