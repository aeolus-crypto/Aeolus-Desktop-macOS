Aeolus Wallet is a non-custodial desktop wallet for Zephyr. Your keys and seed phrase stay on your own computer, so only you control your funds. Create or import a wallet, then send, receive and swap from your desktop.

This is v1.4.0 beta, and it's still being tested. Start with a small amount, write your seed phrase on paper, and never share it with anyone. If you lose your seed phrase, nobody can recover it for you.

## What's new in v1.4.0

This version has a new wallet engine, the same one the Aeolus phone apps already use.

What happens after the update:

- Enter your PIN or passphrase, as always. The app needs it to set up your wallet for the new engine.
- Your wallet is then scanned one time. This can take a few minutes, or much longer if your wallet is old or you use Tor. You can lock or quit the app, the scan goes on where it stopped.
- Until the scan is finished you see your last known balance, and you can't send, swap or combine coins.
- If the app says that your balance is lower than before the scan, use Rescan in Settings and choose an earlier block. Your coins are not lost.
- Your coins, addresses, seed phrase and PIN stay the same. The files of the old version stay on your Mac until you delete the wallet in the app.

Good to know:

- An incoming payment now shows up once it is in a block, usually about two minutes after it was sent.
- If a node refuses a payment or does not answer, the app says that it may have gone out. Don't send it again right away. If it did not go out, your coins are free again after about 20 minutes.
- The wallet engine can now only open its own wallet folder on your Mac, and only connect through the app.
- The setting "History from Wallet Records" is gone, because the history now always comes from the wallet.

Updating from an earlier version: have your seed phrase on paper, quit the app, then drag the new one to Applications and choose Replace. If macOS asks to use the Keychain, enter your Mac password and click Always Allow.

## Which file do I download?

To check your Mac, click the Apple menu, then About This Mac.

- Apple chip (M1, M2, M3 or newer), macOS 13 or newer:
  Aeolus-Wallet-v1.4.0-apple-silicon.dmg

- Intel Mac, macOS 13 or newer:
  Aeolus-Wallet-v1.4.0-intel.dmg

- Intel Mac, macOS 12 (Monterey) ONLY:
  Aeolus-Wallet-v1.4.0-intel-macos12.dmg

macOS 11 or older is not supported. Apple chip Macs on macOS 12 need to update to macOS 13 or newer first.

The app isn't notarized by Apple, so macOS blocks it the first time. Try to open it once, then go to System Settings > Privacy & Security and click Open Anyway. On macOS 12, that's System Preferences > Security & Privacy > General.

## SHA-256

