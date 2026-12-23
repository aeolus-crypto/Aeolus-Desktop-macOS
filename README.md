# Aeolus Wallet Desktop (macOS)

A non-custodial Zephyr wallet for Macs: PIN or passphrase unlock, encrypted storage backed by the
macOS Keychain, a fixed list of nodes over TLS, and optional Tor.

## Which build do I need?

Open the Apple menu > About This Mac. "Chip: Apple M…" is Apple Silicon. "Processor: Intel" is Intel.

| Your Mac | macOS | Run this |
|---|---|---|
| **Apple Silicon** (M1 and newer) | 13 or later | `./build-apple-silicon.sh` |
| **Intel** | 13 or later | `./build-intel.sh` |
| **Intel, macOS 12 only** | 12 | `./build-intel-macos12.sh` |

Use the macOS 12 build only on a Mac that can't update to macOS 13. It needs an older Electron
(version 43), whose security updates end around January 5, 2027. macOS 11 and older are not supported.

## Build it

1. Install Apple's command line tools: `xcode-select --install`
2. Install the build tools. On Apple Silicon, with [Homebrew](https://brew.sh):

   ```sh
   brew install cmake pkgconf node@22
   export PATH="$(brew --prefix node@22)/bin:$PATH"
   ```

   On Intel, Homebrew no longer makes ready-built packages and would compile Node.js itself, which is slow
   and can fail. Install [Node.js 22](https://nodejs.org/en/download) (the macOS x64 installer) and
   [CMake](https://cmake.org/download/) (drag it to Applications) from their own sites, then:

   ```sh
   brew install pkgconf
   export PATH="/Applications/CMake.app/Contents/bin:$PATH"
   ```
3. Put this folder at a path without spaces, open Terminal in it and run the script for your Mac.
   The first build compiles everything from source and takes a while.

The DMG is saved in its own folder, with the Mac it is for in its name:

- `app/dist/apple-silicon/Aeolus-Wallet-v1.0-apple-silicon.dmg`
- `app/dist/intel/Aeolus-Wallet-v1.0-intel.dmg`
- `app/dist/intel-macos12/Aeolus-Wallet-v1.0-intel-macos12.dmg`

An Apple Silicon Mac can make all three. To test the Intel engine there too, install Rosetta first:
`softwareupdate --install-rosetta`.

Next to each DMG is a `.sha256` file. To check a DMG, open Terminal in the folder that holds both and run
`shasum -a 256 -c *.sha256`.

## Open it

Open the DMG and drag Aeolus Wallet to Applications. The app is not notarized by Apple, so if macOS
blocks the first launch, choose Open Anyway in System Settings > Privacy & Security. macOS may ask for
your login password so the app can use its Keychain item, and asks again after you install a new build.

Touch ID is off, because it needs a paid Apple Developer account.

## What's inside

| Folder | What it is |
|---|---|
| `app/` | The Electron app, its tests and packaging |
| `engine/` | `aeolus-engine`, the wallet process the app talks to |
| `zephyr-engine/` | Pinned Zephyr sources and patches |
| `macos/` | Build scripts for the engine, Tor and the app |

Run the tests with `cd app && npm ci && npm test`.
