'use strict';
// electron-builder afterPack hook: signs aeolus-engine and tor with the hardened runtime and no
// entitlements. The main signing step skips them (mac.signIgnore), because it would give them
// Electron's JIT entitlement.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

module.exports = async (context) => {
  const bin = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents', 'Resources', 'bin');
  for (const name of ['aeolus-engine', 'tor']) {
    const file = path.join(bin, name);
    if (!fs.existsSync(file)) throw new Error('missing ' + file + ': build the engine and tor first (see README)');
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', file], { stdio: 'inherit' });
    }
  }
};
