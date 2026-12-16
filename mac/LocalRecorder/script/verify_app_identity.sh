#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_BUNDLE="${1:?usage: verify_app_identity.sh <app> <Development|Release>}"
case "${2:-}" in
  Development|Release) REQUIREMENT="$(cat "$ROOT_DIR/Resources/$2.requirement")" ;;
  *) echo "Specify the expected signing profile: Development or Release." >&2; exit 1 ;;
esac
# Existing grants check the old requirement. New grants save the app's current one.
codesign --verify --deep --strict --test-requirement "=$REQUIREMENT" "$APP_BUNDLE"
ACTUAL_REQUIREMENT="$(codesign -d -r- "$APP_BUNDLE" 2>&1 | sed -n 's/^designated => //p')"
if [[ "$ACTUAL_REQUIREMENT" != "$REQUIREMENT" ]]; then
  echo "App identity changed. Refusing a build that would invalidate saved permissions." >&2
  exit 1
fi
