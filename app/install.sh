#!/bin/zsh
# Builds Claude Session Hub.app and puts it in the Applications folder, or in the folder given.
set -euo pipefail
source_folder=${0:A:h}
app="${1:-/Applications}/Claude Session Hub.app"
id=local.claude-session-hub.app

if [[ -e $app && $(defaults read "$app/Contents/Info" CFBundleIdentifier 2>/dev/null) != $id ]]; then
  echo "$app is a different app, so it was left alone." >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
built="$work/Claude Session Hub.app"
mkdir -p "$built/Contents/MacOS" "$built/Contents/Resources" "$work/icon.iconset"
cp "$source_folder/Info.plist" "$built/Contents/Info.plist"
plutil -insert HubFolder -string "${source_folder:h}" "$built/Contents/Info.plist"
swiftc -O -target "$(uname -m)-apple-macos14.0" "$source_folder/Hub.swift" "$source_folder/main.swift" -o "$built/Contents/MacOS/main" &
swiftc "$source_folder/icon.swift" -o "$work/icon" && "$work/icon" "$work/icon.iconset"
iconutil -c icns "$work/icon.iconset" -o "$built/Contents/Resources/icon.icns"
wait $!
codesign --force --sign - "$built"
rm -rf "$app"
ditto "$built" "$app"
echo "Installed $app"
