#!/usr/bin/env bash
# Aeolus Wallet for Intel Macs that can't update past macOS 12.
exec "$(dirname "$0")/macos/build_app.sh" intel-macos12
