#!/usr/bin/env bash
# Aeolus Wallet for Apple Silicon Macs (M1 and newer), macOS 13 or later.
exec "$(dirname "$0")/macos/build_app.sh" apple-silicon
