#!/bin/bash
# Run the home collector as a macOS LaunchAgent (starts at login, restarts on crash).
#
#   scripts/collector-launchd.sh install | uninstall | status
set -euo pipefail

LABEL="com.kbo-live-stats.collector"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/kbo-collector.log"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
DOMAIN="gui/$(id -u)"

case "${1:-}" in
  install)
    NODE="$(command -v node)"
    [ -f "$REPO/.env.local" ] || { echo "$REPO/.env.local 파일이 없습니다."; exit 1; }
    [ -d "$REPO/node_modules/tsx" ] || { echo "먼저 npm install을 실행하세요."; exit 1; }
    case "$REPO" in
      "$HOME"/Documents/*|"$HOME"/Desktop/*|"$HOME"/Downloads/*)
        echo "주의: macOS가 이 폴더에 대한 백그라운드 접근을 막을 수 있습니다. 로그에 'Operation not permitted'가 보이면 저장소를 다른 폴더로 옮기세요." ;;
    esac
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>--import</string>
    <string>tsx</string>
    <string>scripts/collector.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    plutil -lint "$PLIST"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "설치했습니다. 로그: $LOG"
    ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "제거했습니다."
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|pid|last exit" || echo "실행 중이 아닙니다."
    [ -f "$LOG" ] && tail -n 20 "$LOG"
    ;;
  *)
    echo "사용법: $0 install | uninstall | status"; exit 1 ;;
esac
