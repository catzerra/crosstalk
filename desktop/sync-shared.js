// Copies the hub's connector code (lib/connectors.js, lib/gateway.js) into desktop/shared as .mjs, so PC tools
// (pctools.js) find and run connectors exactly like the PC hub does. Runs before `npm start` and `npm run dist`.
const fs = require('node:fs');
const path = require('node:path');

const lib = path.join(__dirname, '..', 'lib');
const out = path.join(__dirname, 'shared');
fs.mkdirSync(out, { recursive: true });
for (const f of ['connectors.js', 'gateway.js']) {
  const src = fs.readFileSync(path.join(lib, f), 'utf8');
  if (/^import .* from '\.\//m.test(src)) throw new Error(`lib/${f} imports another lib file; copy that too`);
  fs.writeFileSync(path.join(out, f.replace(/\.js$/, '.mjs')), `// Copied from lib/${f} by sync-shared.js. Edit lib/${f}, not this file.\n${src}`);
}
console.log('desktop/shared: connectors.mjs, gateway.mjs');
