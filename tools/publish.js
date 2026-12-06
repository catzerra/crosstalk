#!/usr/bin/env node
// Publish a Crosstalk update that every install picks up on its own.
//
//   node tools/publish.js --init-key                       create the signing key (once)
//   node tools/publish.js --notes "Themes and tasks"       bump the patch version and publish
//   node tools/publish.js --bump minor --notes "..."        or --version 1.2.0
//   node tools/publish.js --github owner/repo               GitHub Releases (uses Git's GitHub sign-in, or CROSSTALK_GITHUB_TOKEN)
//   node tools/publish.js --out D:\share\crosstalk          a folder you host or sync yourself
//   node tools/publish.js --dry-run                         pack and sign, upload nothing
//
// Defaults come from .env: CROSSTALK_PUBLISH_REPO, CROSSTALK_GITHUB_TOKEN, CROSSTALK_PUBLISH_DIR.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.js';
import { publish, initKey } from '../lib/publish.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(path.join(root, '.env'));

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(name);

try {
  if (flag('--init-key')) {
    const k = initKey(root, { force: flag('--force') });
    console.log(k.created ? `Created signing key ${k.privateKey}\nPublic key written to ${k.publicKey}` : `Signing key already exists: ${k.privateKey}`);
    console.log('Keep the private key secret and backed up: it is the only key installs will accept.');
  } else {
    await publish(
      root,
      { version: opt('--version'), bump: opt('--bump'), notes: opt('--notes'), repo: opt('--github'), out: opt('--out'), baseUrl: opt('--base-url'), dryRun: flag('--dry-run') },
      (line) => console.log(line),
    );
  }
} catch (e) {
  console.error('Publish failed:', e.message);
  process.exitCode = 1;
}
