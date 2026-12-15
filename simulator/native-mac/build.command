#!/bin/zsh
set -eu
cd "$(dirname "$0")"
bundle="$HOME/Library/Application Support/EchoDesk/Echo Desk Recorder.app"
mkdir -p "$bundle/Contents/MacOS"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.echo-desk.recorder</string>
<key>CFBundleName</key><string>Echo Desk Recorder</string>
<key>CFBundleExecutable</key><string>Recorder</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSMicrophoneUsageDescription</key><string>Record audio locally after pressing the Wokwi recording button.</string>
</dict></plist>
PLIST
swiftc -o "$bundle/Contents/MacOS/Recorder" main.swift
codesign --force --sign - "$bundle"
