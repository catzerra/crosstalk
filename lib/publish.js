// Publishes a Crosstalk release: bumps the version, packs the bundle, signs the manifest,
// and uploads it to GitHub Releases (or writes it to a folder you host yourself).
// Used by tools/publish.js (command line) and Admin → Updates → Publish.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BUNDLE, bundleFiles, sha256, run, TAR } from './updater.js';
import { githubToken, ghApi } from './github.js';

export const keyFile = () => process.env.CROSSTALK_SIGNING_KEY || path.join(os.homedir(), '.crosstalk', 'update-signing-key.pem');

// Creates the signing key pair once. The private key stays in your user folder; update-public.pem ships with the app.
export function initKey(root, { force = false } = {}) {
  const priv = keyFile();
  const pub = path.join(root, 'update-public.pem');
  if (fs.existsSync(priv) && !force) {
    if (!fs.existsSync(pub)) fs.writeFileSync(pub, crypto.createPublicKey(fs.readFileSync(priv, 'utf8')).export({ type: 'spki', format: 'pem' }));
    return { created: false, privateKey: priv, publicKey: pub };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(priv), { recursive: true });
  fs.writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(pub, publicKey.export({ type: 'spki', format: 'pem' }));
  return { created: true, privateKey: priv, publicKey: pub };
}

export function bumpVersion(v, kind = 'patch') {
  const [a, b, c] = String(v).split('.').map((x) => parseInt(x, 10) || 0);
  return kind === 'major' ? `${a + 1}.0.0` : kind === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`;
}

export function publishConfig() {
  return {
    repo: process.env.CROSSTALK_PUBLISH_REPO || '',
    hasToken: Boolean(githubToken('publish').token),
    tokenSource: githubToken('publish').source,
    out: process.env.CROSSTALK_PUBLISH_DIR || '',
    keyFile: keyFile(),
    hasKey: fs.existsSync(keyFile()),
  };
}

const gh = ghApi;

// opts: { version | bump, notes, repo, token, out, baseUrl, dryRun }. log(line) gets progress.
export async function publish(root, opts = {}, log = console.log) {
  const pkgFile = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const repo = opts.repo ?? process.env.CROSSTALK_PUBLISH_REPO ?? '';
  const token = opts.token ?? (repo ? githubToken('publish').token : '');
  const out = opts.out ?? process.env.CROSSTALK_PUBLISH_DIR ?? '';
  if (!repo && !out && !opts.dryRun) throw new Error('Nowhere to publish: set CROSSTALK_PUBLISH_REPO (owner/name) or CROSSTALK_PUBLISH_DIR in .env, or pass --github / --out.');
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`"${repo}" is not owner/name`);
  if (repo && !token && !opts.dryRun) throw new Error('Publishing to GitHub needs a GitHub sign-in: sign in to GitHub with Git on this PC, or set CROSSTALK_GITHUB_TOKEN in .env (a fine-grained token with Contents: read & write on that repo).');

  const keys = initKey(root);
  if (keys.created) log(`Created a signing key: ${keys.privateKey} (keep it private; back it up). Public key: update-public.pem`);
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keys.privateKey, 'utf8'));
  const pubShipped = fs.readFileSync(path.join(root, 'update-public.pem'), 'utf8').trim();
  const pubFromKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).trim();
  if (pubShipped !== pubFromKey) throw new Error('update-public.pem does not match your signing key; installs would refuse this release.');

  const exe = path.join(root, 'app', 'Crosstalk.exe');
  const cs = path.join(root, 'app', 'Crosstalk.cs');
  if (fs.existsSync(exe) && fs.existsSync(cs) && fs.statSync(cs).mtimeMs > fs.statSync(exe).mtimeMs + 2000) {
    log('Warning: app/Crosstalk.cs is newer than Crosstalk.exe. Rebuild with app\\build.ps1 first if you changed the tray app.');
  }

  const version = opts.version || bumpVersion(pkg.version, opts.bump || 'patch');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Bad version "${version}"`);
  const notes = String(opts.notes ?? '').trim();
  log(`Publishing Crosstalk ${version} (was ${pkg.version})`);
  if (!opts.dryRun) {
    pkg.version = version;
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crosstalk-publish-'));
  try {
    const file = `crosstalk-${version}.tar.gz`;
    const archive = path.join(work, file);
    const files = bundleFiles(root);
    const list = path.join(work, 'files.txt');
    fs.writeFileSync(list, files.join('\n') + '\n');
    await run(TAR, ['-czf', archive, '-C', root, '-T', list], { timeoutMs: 120_000 });
    const buf = fs.readFileSync(archive);
    log(`Packed ${files.length} files (${(buf.length / 1024).toFixed(0)} KB) from: ${BUNDLE.join(', ')}`);

    const assetUrl = repo ? `https://github.com/${repo}/releases/download/v${version}/${file}` : opts.baseUrl ? opts.baseUrl.replace(/\/?$/, '/') + file : file;
    const manifest = { name: 'crosstalk', version, notes, date: new Date().toISOString(), url: assetUrl, sha256: sha256(buf), size: buf.length };
    const payload = JSON.stringify(manifest);
    const feed = JSON.stringify({ payload, sig: crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64') }, null, 2);
    fs.writeFileSync(path.join(work, 'latest.json'), feed);

    if (opts.dryRun) {
      log('Dry run: nothing uploaded, package.json unchanged.');
      return { version, manifest, dryRun: true };
    }
    let feedUrl = '';
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      fs.copyFileSync(archive, path.join(out, file));
      fs.writeFileSync(path.join(out, 'latest.json'), feed);
      feedUrl = opts.baseUrl ? opts.baseUrl.replace(/\/?$/, '/') + 'latest.json' : path.join(out, 'latest.json');
      log(`Wrote ${file} and latest.json to ${out}`);
    }
    if (repo) {
      let rel;
      const create = () => gh(token, 'POST', `/repos/${repo}/releases`, { tag_name: `v${version}`, name: `Crosstalk ${version}`, body: notes || `Crosstalk ${version}`, make_latest: 'true' });
      try {
        rel = await create();
      } catch (e) {
        if (e.status !== 409 && !/empty/i.test(e.message)) throw e;
        // A brand-new repo has no commit to tag yet: add a README first.
        log('Repository is empty: adding a README so releases can be tagged.');
        await gh(token, 'PUT', `/repos/${repo}/contents/README.md`, { message: 'Crosstalk update feed', content: Buffer.from('# Crosstalk updates\n\nSigned release feed for the Crosstalk desktop app.\n').toString('base64') });
        rel = await create();
      }
      for (const [name, body, type] of [
        [file, buf, 'application/gzip'],
        ['latest.json', Buffer.from(feed), 'application/json'],
      ]) {
        await gh(token, 'POST', `https://uploads.github.com/repos/${repo}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, body, { 'content-type': type });
        log(`Uploaded ${name}`);
      }
      feedUrl = `https://github.com/${repo}/releases/latest/download/latest.json`;
      log(`Release: ${rel.html_url}`);
    }
    log(`Done. Installs with this update feed will pick it up: ${feedUrl}`);
    return { version, manifest, feedUrl };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
