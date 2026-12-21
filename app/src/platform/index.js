'use strict';
// The platform interface (platform/darwin.js). The rest of the app only uses this:
//
//   paths.data, paths.tor     private data directory, tor data directory
//   torBinary()               absolute path of the tor binary, or null
//   secureBackend()           'keychain' | 'weak'
//   seal(bytes) -> Buffer     encrypt bytes so only this user on this device can read them
//   unseal(Buffer) -> bytes
//   biometric.refresh()       -> Promise<boolean>   re-detect hardware + enrolment
//   biometric.available()     -> boolean
//   biometric.name
//   biometric.verify(reason, nativeWindowHandle) -> Promise<'ok'|'failed'|'cancelled'|'unavailable'|'invalidated'>
//            'ok' must mean the OS verified the user (a Secure Enclave signature), never a plain yes/no prompt
//   biometric.cancel()

function load(opts) {
  if (process.platform !== 'darwin') throw new Error('This build of Aeolus Wallet runs on macOS only');
  return require('./darwin').create(opts);
}

module.exports = { load };
