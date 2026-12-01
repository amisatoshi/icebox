#!/usr/bin/env bash
# Copies Icebox's Android launcher icons (src-tauri/android-res/) into the generated Android
# project, replacing Tauri's default ones. The project under src-tauri/gen/android isn't kept in
# git, so run this after every `cargo tauri android init` (CI and the release workflow do).
# The icons themselves are made by dev/make-android-icons.py.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
res="$root/src-tauri/gen/android/app/src/main/res"
[ -d "$res" ] || { echo "No Android project yet: run 'cargo tauri android init' first." >&2; exit 1; }
cp -R "$root/src-tauri/android-res/." "$res/"
echo "Icebox launcher icons copied into src-tauri/gen/android."
