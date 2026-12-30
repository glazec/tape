#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
bash sync.sh
label=vc.iosg.tape-writing
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$plist" <<PLIST
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$PWD/sync.sh</string></array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>300</integer>
<key>EnvironmentVariables</key><dict><key>GIT_TERMINAL_PROMPT</key><string>0</string></dict>
<key>StandardErrorPath</key><string>$HOME/Library/Logs/$label.log</string>
</dict></plist>
PLIST
launchctl bootout "gui/$UID/$label" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$plist"
