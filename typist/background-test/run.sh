#!/bin/zsh
# Tests whether a message can reach a Claude session while another app stays in front. Nothing in the
# hub uses this yet. It sends up to two test messages to one session, which you confirm first.
set -euo pipefail
here=${0:A:h}
app="$here/../Claude Hub Background Test.app"
binary="$app/Contents/MacOS/main"
id=local.claude-session-hub.background-test
claude_folder=${CLAUDE_CONFIG_DIR:-$HOME/.claude}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# macOS ties the permission to this exact build, so it is built again only when its source changed.
if [[ ! -e $binary || $here/main.swift -nt $binary || $here/../main.swift -nt $binary ]]; then
  echo "Building the test. This takes a moment."
  sed '/^let paths = CommandLine.arguments/,$d' "$here/../main.swift" > "$work/Helper.swift"
  swiftc -O -target "$(uname -m)-apple-macos14.0" "$work/Helper.swift" "$here/main.swift" -o "$work/main"
  mkdir -p "$app/Contents/MacOS"
  cp "$here/../Info.plist" "$app/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string $id "$app/Contents/Info.plist"
  plutil -replace CFBundleName -string "Claude Hub Background Test" "$app/Contents/Info.plist"
  cp "$work/main" "$binary"
  codesign --force --sign - "$app"
  tccutil reset Accessibility $id > /dev/null 2>&1 || true
fi

# Started by `open`, the test answers for itself when macOS checks the permission.
run() {
  : > "$work/report.txt"
  open -W -n -g "$app" --args "$1" "$work/report.txt" "$claude_folder" "${2:-}" || true
  [[ -s $work/report.txt ]] || echo "STOP The test ended without a report." > "$work/report.txt"
}

test_and_show() {
  run "$@"
  while grep -q '^PERMISSION' "$work/report.txt"; do
    echo
    echo "macOS has to allow this once: System Settings, Privacy & Security, Accessibility, then turn on"
    read -r "?\"Claude Hub Background Test\". Then click on this window and press Return. "
    run "$@"
  done
  sed 's/^/  /' "$work/report.txt"
}

echo
echo "1. In Claude, open a session that you do not need, such as a new one in which you said hi."
echo "   Its message box must be empty, and Claude must be done with its reply."
echo "   This test also replaces what you have copied."
read -r "?   Then click on this window and press Return. "
run which
if grep -q '^STOP' "$work/report.txt"; then
  cat "$work/report.txt"
  exit 1
fi
IFS=$'\t' read -r session title < "$work/report.txt"
echo
echo "   On screen in Claude: \"$title\""
read -r "?   Send it two test messages? Type yes: " answer
[[ $answer == yes ]] || { echo "Nothing was sent."; exit 0 }

echo
echo "Test 1: the session is on screen. Leave everything alone until this is done."
test_and_show send "$session"

echo
echo "2. In Claude, wait for its reply, then click on any other session."
read -r "?   Then click on this window and press Return. "
echo
echo "Test 2: another session is on screen. Leave everything alone until this is done."
test_and_show switch "$session"

echo
echo "Done. Copy everything from \"Test 1\" down and send it to Claude."
