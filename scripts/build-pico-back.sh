#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Library/Android/sdk"}}
platform="$sdk/platforms/android-30/android.jar"
build_tools="$sdk/build-tools/35.0.0"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

javac --release 11 -cp "$platform" -d "$scratch" scripts/PicoVirtualDisplayBack.java
"$build_tools/d8" --min-api 29 --lib "$platform" --output "$scratch/pico-virtual-display-back.jar" \
    "$scratch/PicoVirtualDisplayBack.class"
cp "$scratch/pico-virtual-display-back.jar" public/vendor/
