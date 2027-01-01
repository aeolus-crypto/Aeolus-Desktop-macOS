Aeolus Wallet is a non-custodial desktop wallet for Zephyr. Your keys and seed phrase stay on your own computer, so only you control your funds. Create or import a wallet, then send, receive and swap from your desktop.

This is v1.4.1 beta, and it's still being tested. Start with a small amount, write your seed phrase on paper, and never share it with anyone. If you lose your seed phrase, nobody can recover it for you.

## What's new in v1.4.1

Combine Coins is now much faster. It joins many small coins, for example from mining, into fewer, bigger ones, so sends and swaps work better.

- The first batch is small, so the confirm step comes up much sooner.
- A progress bar shows how far it is and about how much time is left.
- You confirm once. It keeps going while the app is locked or hidden. Your Mac has to stay awake, and if it sleeps, combining goes on after it wakes up.
- If the wallet locks while the first batch is being made, that work is kept. Enter your PIN and go on.
- If the connection is lost, it waits up to an hour and then goes on by itself.
- If a node gives no clear answer for a batch, that batch is left alone and the next one is made. Its coins are never sent twice.
- When you have many coins, a few big ones stay free, so you can still send while it runs.
- If you have 100 or more small coins, Home offers to combine them.

Combined coins are locked for about 20 minutes, as before. On the blockchain, combining links these coins to one owner.

Coming from 1.3.2 or older? Enter your PIN or passphrase, and your wallet is scanned once, which can take a while.

Updating from an earlier version: have your seed phrase on paper, quit the app, then drag the new one to Applications and choose Replace. If macOS asks to use the Keychain, enter your Mac password and click Always Allow.

## Which file do I download?

To check your Mac, click the Apple menu, then About This Mac.

- Apple chip (M1, M2, M3 or newer), macOS 13 or newer:
  Aeolus-Wallet-v1.4.1-apple-silicon.dmg

- Intel Mac, macOS 13 or newer:
  Aeolus-Wallet-v1.4.1-intel.dmg

- Intel Mac, macOS 12 (Monterey) ONLY:
  Aeolus-Wallet-v1.4.1-intel-macos12.dmg

macOS 11 or older is not supported. Apple chip Macs on macOS 12 need to update to macOS 13 or newer first.

The app isn't notarized by Apple, so macOS blocks it the first time. Try to open it once, then go to System Settings > Privacy & Security and click Open Anyway. On macOS 12, that's System Preferences > Security & Privacy > General.

## SHA-256

