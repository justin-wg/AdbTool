#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Library/Android/sdk"}}
platform="$sdk/platforms/android-30/android.jar"
build_tools="$sdk/build-tools/35.0.0"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

javac --release 11 -cp "$platform" -d "$scratch" scripts/InstalledAppIcons.java scripts/InstalledAppStorage.java scripts/InstalledServices.java scripts/ApkSignatures.java
"$build_tools/d8" --min-api 23 --lib "$platform" --output "$scratch/installed-app-icons.jar" \
    "$scratch/InstalledAppIcons.class" "$scratch/InstalledAppStorage.class" "$scratch/InstalledServices.class" "$scratch/ApkSignatures.class"
mkdir -p src-tauri/assets
cp "$scratch/installed-app-icons.jar" src-tauri/assets/
