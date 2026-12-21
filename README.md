# Aeolus Wallet Desktop (macOS)

A non-custodial Zephyr wallet for Macs. It is an Electron app around `aeolus-engine`, a small helper
process built on the same Zephyr wallet engine as the Aeolus iOS app. It has PIN or passphrase unlock,
encrypted local storage backed by the macOS Keychain, a fixed node allowlist with TLS, and optional Tor.

| Folder | What it is |
|---|---|
| `zephyr-engine/` | The pinned Zephyr engine sources, patch layers and its C interface |
| `engine/` | `aeolus-engine`, the helper process over that interface |
| `app/` | The Electron app: main process, security core, page, tests and packaging config |
| `macos/` | macOS build scripts for the engine and Tor |

## Build

Needs a Mac on macOS 13 or later with the Xcode command line tools, Node.js 22, cmake and pkg-config
(`brew install cmake pkgconf`).

```sh
macos/build_tor.sh                                        # both architectures
macos/build_engine.sh arm64 && macos/build_engine.sh x86_64
cd app && npm ci
npm test
npm run dist:mac         # app/dist/*.dmg, one for Apple silicon (arm64) and one for Intel (x64)
```

## Run

```sh
cd app && npm start      # from source
```

`npm start` needs only the engine and Tor for your own Mac's architecture. `.github/workflows/macos.yml`
does the whole build on GitHub's Mac runners; start it by hand from the Actions tab.

Packaged: open the .dmg and drag Aeolus Wallet to Applications. The app is ad-hoc signed and not
notarized by Apple, so macOS blocks the first launch. Open System Settings > Privacy & Security and
choose Open Anyway. macOS may also ask for your login password so the app can use its Keychain item,
and asks again after each new version.
