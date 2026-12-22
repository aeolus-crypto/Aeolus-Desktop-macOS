'use strict';

function load(opts) {
  if (process.platform !== 'darwin') throw new Error('This build of Aeolus Wallet runs on macOS only');
  return require('./darwin').create(opts);
}

module.exports = { load };
