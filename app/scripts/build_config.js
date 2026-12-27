'use strict';
// electron-builder config: package.json's plus the differences between the three Mac builds.
// AEOLUS_BUILD picks one; the build-*.sh scripts at the top of the repository set it.
const { build, version } = require('../package.json');

const BUILDS = {
  'apple-silicon': {
    arch: 'arm64', bin: 'arm64', minimum: '13.0', electron: '45.8.2',
    sha256: '4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e',
  },
  intel: {
    arch: 'x64', bin: 'x64', minimum: '13.0', electron: '45.8.2',
    sha256: '5f24b6b10fdc4c40ca1ff4927cc4f7f29a3743f63230a4970d10c282f5b8ab2f',
  },
  // Electron 43 is the last version that runs on macOS 12.
  'intel-macos12': {
    arch: 'x64', bin: 'x64-macos12', minimum: '12.0', electron: '43.10.1',
    sha256: 'e858eedb493d9280a51c17bfb29c37416a22a702d61519adce85d3bd0ead6089',
  },
};

function config(name) {
  if (!Object.hasOwn(BUILDS, name)) throw new Error('AEOLUS_BUILD must be one of: ' + Object.keys(BUILDS).join(', '));
  const b = BUILDS[name];
  return {
    ...build,
    electronVersion: b.electron,
    electronDownload: { checksums: { [`electron-v${b.electron}-darwin-${b.arch}.zip`]: b.sha256 } },
    directories: { ...build.directories, output: 'dist/' + name },
    artifactName: 'Aeolus-Wallet-v' + version + '-' + name + '.${ext}',
    extraResources: [
      ...build.extraResources,
      { from: 'resources/bin-mac/' + b.bin, to: 'bin', filter: ['aeolus-engine', 'tor'] },
    ],
    mac: { ...build.mac, minimumSystemVersion: b.minimum, target: [{ target: 'dmg', arch: [b.arch] }] },
  };
}

module.exports = () => config(process.env.AEOLUS_BUILD);
Object.assign(module.exports, { config, BUILDS });
