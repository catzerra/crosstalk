// Stand-in for the Codex CLI in test/smoke.js: `exec ... -o <file>` writes a reply naming the account
// folder (CODEX_HOME); a folder whose name contains "limited" answers like a ChatGPT usage limit.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
const home = process.env.CODEX_HOME || '';
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  if (/limited/.test(path.basename(home))) {
    process.stderr.write("ERROR: You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.\n");
    process.exit(1);
  }
  fs.writeFileSync(out, `reply via ${path.basename(home)} (${input.length} chars of prompt)`);
  process.stderr.write('tokens used\n1,234\n');
});
