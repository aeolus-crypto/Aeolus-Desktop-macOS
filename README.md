# Aeolus Wallet for macOS, BETA

**Support development:** Aeolus Wallet is free. If you'd like to tip the developer, send ZPH to:

```
ZEPHYR3E2UhHa4tqXWs3DBHpRbQBDrX8p4eK6F3R4iozWH4zBJeG2LicLtejgizbMW3tMvemM3X6iFTnsE61mSFrFnttJDVM5uR5D
```

A non-custodial Zephyr wallet for Macs: PIN or passphrase unlock, encrypted storage backed by the
macOS Keychain, a fixed list of nodes over TLS, and optional Tor.

This is beta software. Write down your seed phrase and keep it safe before you put funds in the wallet.

## Which build do I need?

Open the Apple menu > About This Mac. "Chip: Apple M…" is Apple Silicon. "Processor: … Intel …" is Intel.

| Your Mac | macOS | Build | Run this |
|---|---|---|---|
| **Apple Silicon** (M1 and newer) | 13 or later | `apple-silicon` | `./build-apple-silicon.sh` |
| **Intel** | 13 or later | `intel` | `./build-intel.sh` |
| **Intel, macOS 12 only** | 12 | `intel-macos12` | `./build-intel-macos12.sh` |

Use the macOS 12 build only on a Mac that can't update to macOS 13. It needs an older Electron
(version 43), whose security updates are due to end on January 5, 2027. macOS 11 and older are not supported.

## Build it

The steps are the same on Intel and Apple Silicon. Leave about 10 GB free (a rough estimate).

1. Open Terminal and install Apple's command line tools. You don't need the full Xcode.

   ```sh
   xcode-select --install
   ```

   Click Install and wait for it to finish. If it says the tools are already installed, go on. If you have
   upgraded macOS since installing them, check Software Update for a newer version.

2. Install the build tools:

   - [Node.js 22](https://nodejs.org/en/download): choose v22 and the macOS installer (`.pkg`).
   - [CMake](https://cmake.org/download/): get the macOS universal `.dmg` and drag CMake to Applications.
   - [Rust](https://rustup.rs): run the command shown there. The build fetches the compiler version it needs.

3. Download the source and go into its folder. The folder's full path must not contain spaces.

   ```sh
   cd ~
   git clone https://github.com/aeolus-crypto/aeolus-desktop-macos.git
   cd aeolus-desktop-macos
   ```

   If you have the source zip instead, unzip it in your home folder, go into the unzipped folder with `cd`,
   and remove the download mark so macOS lets the scripts run:

   ```sh
   xattr -dr com.apple.quarantine .
   ```

4. In the same Terminal window, make CMake available and check the tools. Each line should print a version,
   and Node.js must be 22.12 or newer.

   ```sh
   export PATH="/Applications/CMake.app/Contents/bin:$HOME/.cargo/bin:$PATH"
   node --version
   cmake --version
   rustup --version
   ```

   The `export` line lasts until you close the window. Run it again in a new one.

5. Run the script for your Mac from the table above. The first build needs an internet connection and
   compiles everything from source, which can take a long time. Later builds reuse part of that work.

The DMG is saved in its own folder, with the Mac it is for in its name:

- `app/dist/apple-silicon/Aeolus-Wallet-v1.4.0-apple-silicon.dmg`
- `app/dist/intel/Aeolus-Wallet-v1.4.0-intel.dmg`
- `app/dist/intel-macos12/Aeolus-Wallet-v1.4.0-intel-macos12.dmg`

An Apple Silicon Mac can make all three. To test the Intel engine there too, install Rosetta first:
`softwareupdate --install-rosetta`.

Next to each DMG is a `.sha256` file. To check a DMG, open Terminal in the folder that holds both and run
`shasum -a 256 -c *.sha256`.

## Build it on GitHub

The workflow `.github/workflows/macos.yml` also builds all three DMGs, on GitHub's own Macs.

1. On the repository's GitHub page, open Actions > macOS app > Run workflow. This needs write access to
   the repository.
2. When the run has finished, open it and download your build under Artifacts, for example
   `aeolus-wallet-intel`. You must be signed in to GitHub. By default, GitHub deletes these files after 90 days.
3. Unzip it. The DMG and its `.sha256` file are inside, in `app/dist`.

Use files only from a run with a green check mark. A failed run can leave files too.

`.github/workflows/publish.yml` turns such builds into a draft release. It only runs when started by hand.

## Open it

Open the DMG and drag Aeolus Wallet to Applications. The app is not notarized by Apple, so macOS blocks a
downloaded copy the first time. A copy you built on the same Mac normally opens without this.

Only continue if you trust where the DMG came from. Try to open the app once, close the warning, then:

- **macOS 13 or later:** open System Settings > Privacy & Security, scroll down to Security and click Open
  Anyway. Confirm, and enter your password if asked. The button is there for about an hour after you try
  to open the app.
- **macOS 12:** open System Preferences > Security & Privacy > General and click Open Anyway.

On macOS 14 and older you can instead Control-click the app, choose Open, then click Open. macOS 15 removed
that shortcut.

If Open Anyway doesn't appear, this Terminal command removes the download mark that triggers the block, for
this app only:

```sh
xattr -dr com.apple.quarantine "/Applications/Aeolus Wallet.app"
```

macOS may ask for your login password so the app can use its Keychain item. Always Allow stops it asking
again for that build. It can ask again after you install a new one, because the app has no Apple developer
signature.

Touch ID is off, because it needs a paid Apple Developer account.

## What's inside

| Folder | What it is |
|---|---|
| `app/` | The Electron app, its tests and packaging |
| `engine/` | `aeolus-engine`, the process that holds the keys. It runs in a sandbox and can only use the wallet folder and the app's own connection |
| `macos/` | Build scripts for the engine, Tor and the app. `ffi.env` pins the source of the wallet engine, zephyr-wallet-ffi |

The build scripts run the app's tests. To run them on their own: `cd app && npm ci && npm test`.

`macos/chain_test.sh` runs the app's wallet code and engine on a private test chain, with sends, swaps and
combines, and upgrades a wallet made by v1.3.2. It needs Python 3 and some minutes.
