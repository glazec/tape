#!/bin/bash
# Run on the Dock host. Export only published Writing files, never Git credentials.
set -euo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
repo=${1:-"$HOME/developer/glaze-marketplace"}
cd "$repo"
git fetch --quiet --no-tags --no-write-fetch-head origin +refs/heads/main:refs/tape/writing
revision=$(git rev-parse 'refs/tape/writing^{commit}')
root=/opt/tape-writing
if [[ $(limactl shell iosg-capy readlink "$root/current" || true) == "$revision" ]]; then
  exit 0
fi
git archive "$revision:writing" strategy-workflow.json skills/{strategy-research,strategy-research-checker,ai-checker} |
  limactl shell iosg-capy sudo bash -ec '
    cd /opt
    mkdir -p tape-writing
    cd tape-writing
    temp=$(mktemp -d)
    trap "rm -rf $temp" EXIT
    tar -xf - -C "$temp" --no-same-owner
    for skill in strategy-research strategy-research-checker ai-checker; do
      test -s "$temp/skills/$skill/SKILL.md"
    done
    python3 -m json.tool "$temp/strategy-workflow.json" >/dev/null
    chmod -R a+rX "$temp"
    if ! test -d "$1"; then mv "$temp" "$1"; fi
    ln -s "$1" "$temp.link"
    mv -Tf "$temp.link" current
  ' bash "$revision"
