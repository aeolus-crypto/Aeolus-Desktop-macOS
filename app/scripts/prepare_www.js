#!/usr/bin/env node
// Builds build/www from www/: the shared wallet page under a strict CSP (scripts/csp_strict.py:
// no inline script, no inline handlers), plus the desktop layer (www/desktop/).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'www');
const OUT = path.join(ROOT, 'build', 'www');
fs.rmSync(OUT, { recursive: true, force: true });
fs.cpSync(SRC, OUT, { recursive: true });
execFileSync('python3', ['-I', path.join(__dirname, 'csp_strict.py'), OUT], { stdio: 'inherit' });

const f = path.join(OUT, 'index.html');
let html = fs.readFileSync(f, 'utf8');
if (!/script-src 'self'[;"]/.test(html) || /script-src[^;]*unsafe-inline/.test(html)) throw new Error('strict CSP missing');
// privacy helpers (shared with the main process) load first; the privacy layer loads after desktop.js
fs.copyFileSync(path.join(ROOT, 'src', 'core', 'privacy.js'), path.join(OUT, 'desktop', 'privacy.js'));
html = html.replace('</head>', '<link rel="stylesheet" href="desktop/desktop.css">\n<script src="desktop/privacy.js"></script>\n</head>');
const i = html.lastIndexOf('</body>');
html = html.slice(0, i) + '<script src="desktop/desktop.js"></script>\n<script src="desktop/privacy-ui.js"></script>\n' + html.slice(i);
fs.writeFileSync(f, html);
console.log('build/www ready');
