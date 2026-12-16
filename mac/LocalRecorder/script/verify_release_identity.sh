#!/usr/bin/env bash
set -euo pipefail
exec "$(dirname "${BASH_SOURCE[0]}")/verify_app_identity.sh" "${1:?usage: verify_release_identity.sh <app>}" Release
