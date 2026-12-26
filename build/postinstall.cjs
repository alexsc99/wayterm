// npm does not keep the executable bit of this helper, without which node-pty cannot start a shell on macOS.
const fs = require('fs');
const path = require('path');

const helper = path.join(__dirname, '../node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper');
if (process.platform !== 'win32' && fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
