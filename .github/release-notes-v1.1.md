Aeolus Wallet is a non-custodial desktop wallet for Zephyr. Your keys and seed phrase stay on your own computer, so only you control your funds. Create or import a wallet, then send, receive and swap from your desktop.

This is v1.1 beta, and it's still being tested. Start with a small amount, write your seed phrase on paper, and never share it with anyone. If you lose your seed phrase, nobody can recover it for you.

## What's new in v1.1

- If a send or swap may already have gone out, the wallet says so instead of calling it failed, so you don't pay twice.
- Pasted and typed amounts with commas, extra dots or text after them are read correctly.
- A long first sync is saved every 10 minutes, so a crash or power cut no longer loses it all.
- A wallet made while offline no longer misses its first payments.
- The node you choose is kept, and price lookups stay on the onion node when you use it.
- Covering the window or switching Spaces no longer locks the wallet.
- Many smaller fixes to history, rescan, setup and the debug log.

Updating from v1.0: have your seed phrase at hand, quit the app, then drag the new one to Applications and choose Replace. If macOS asks to use the Keychain, enter your Mac password and click Always Allow.

## Which file do I download?

To check your Mac, click the Apple menu, then About This Mac.

- Apple chip (M1, M2, M3 or newer), macOS 13 or newer:
  Aeolus-Wallet-v1.1-apple-silicon.dmg

- Intel Mac, macOS 13 or newer:
  Aeolus-Wallet-v1.1-intel.dmg

- Intel Mac, macOS 12 (Monterey) ONLY:
  Aeolus-Wallet-v1.1-intel-macos12.dmg

macOS 11 or older is not supported. Apple chip Macs on macOS 12 need to update to macOS 13 or newer first.

The app isn't notarized by Apple, so macOS blocks it the first time. Try to open it once, then go to System Settings > Privacy & Security and click Open Anyway. On macOS 12, that's System Preferences > Security & Privacy > General.

## SHA-256

