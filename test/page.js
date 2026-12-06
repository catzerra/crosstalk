// Parses the inline scripts of the web pages, so a syntax slip can't leave the app stuck on its loading screen.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
let bad = 0;
for (const page of ['public/index.html', 'public/admin.html']) {
  const html = fs.readFileSync(path.join(root, page), 'utf8');
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)) {
    n++;
    const code = /type=["']module["']/.test(m[1]) ? m[2].replace(/^\s*import\s.*$/gm, '') : m[2];
    try {
      new Function(`return async () => {\n${code}\n}`);
    } catch (e) {
      bad++;
      console.error(`  FAIL ${page} script ${n}: ${e.message}`);
    }
  }
}
for (const f of ['public/theme.js']) {
  try {
    new Function(fs.readFileSync(path.join(root, f), 'utf8'));
    n++;
  } catch (e) {
    bad++;
    console.error(`  FAIL ${f}: ${e.message}`);
  }
}
if (bad) {
  console.error(`page: ${bad} script(s) don't parse`);
  process.exit(1);
}
console.log(`page: all ${n} scripts parse`);
