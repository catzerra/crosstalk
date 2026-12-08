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
// Name style + typing text: the page knows every font the server accepts, and sends typing pings.
{
  const { NAME_FONTS } = await import('../lib/store.js');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const block = /const NAME_FONTS = \{([\s\S]*?)\n\};/.exec(html)?.[1] ?? '';
  const keys = [...block.matchAll(/^\s*(\w+): \[/gm)].map((m) => m[1]);
  const need = ['data-pffield="nameFont"', 'data-pfnamecolor', 'data-pffield="typingText"', "api('/api/typing'", 'nameStyle(pr, isMine(m)'];
  if (keys.join() !== NAME_FONTS.join() || need.some((s) => !html.includes(s)) || /fonts\.googleapis|@font-face/.test(html)) {
    bad++;
    console.error(`  FAIL name style / typing: page fonts [${keys}] vs server [${NAME_FONTS}], missing: ${need.filter((s) => !html.includes(s)).join(', ') || 'none'}`);
  }
}
if (bad) {
  console.error(`page: ${bad} script(s) don't parse`);
  process.exit(1);
}
console.log(`page: all ${n} scripts parse`);
