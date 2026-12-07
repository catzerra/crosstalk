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
  // "DRAW-A-RIVER" in the chat: draw a picture like Codex's image generation does (a PNG in
  // <CODEX_HOME>/generated_images/<session id>/), and print the session id the way codex exec does.
  const sid = '01a24f60-0c50-7c81-8540-b835b37d8550';
  if (input.includes('DRAW-A-RIVER')) {
    const dir = path.join(home, 'generated_images', sid);
    fs.mkdirSync(dir, { recursive: true });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    fs.writeFileSync(path.join(dir, 'exec-river.png'), Buffer.from(png, 'base64'));
  }
  fs.writeFileSync(out, `reply via ${path.basename(home)} (${input.length} chars of prompt)`);
  process.stderr.write(`session id: ${sid}\ntokens used\n1,234\n`);
});
