// PestPass deploy helper — run after editing index.html, before uploading:
//
//   node stamp-version.js
//
// Why: the service worker serves index.html from cache, so the browser only
// picks up a new index.html when sw.js itself changes. This script derives the
// cache version from the SHA-256 of index.html (the boss art is embedded in
// it as data URIs), so ANY edit to the app automatically produces a new
// worker version and users get fresh files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = __dirname;
const htmlPath = path.join(dir, 'index.html');
const swPath = path.join(dir, 'sw.js');

const hash = crypto.createHash('sha256').update(fs.readFileSync(htmlPath)).digest('hex').slice(0, 10);
const next = 'ga-pest-' + hash;

let sw = fs.readFileSync(swPath, 'utf8');
const m = sw.match(/const CACHE\s*=\s*'([^']+)'/);
if (!m) { console.error('ERROR: CACHE name not found in sw.js — not stamped.'); process.exit(1); }
if (m[1] === next) {
  console.log('sw.js already current (' + next + '). Nothing to do.');
} else {
  sw = sw.replace(m[0], "const CACHE='" + next + "'");
  fs.writeFileSync(swPath, sw);
  console.log('Stamped sw.js: ' + m[1] + '  ->  ' + next);
  console.log('Deploy index.html + sw.js (+ privacy-policy.html) together.');
}
