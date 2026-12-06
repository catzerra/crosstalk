// GitHub access for private update feeds and publishing.
//
// The token comes from .env (CROSSTALK_UPDATE_TOKEN for installs, CROSSTALK_GITHUB_TOKEN / GITHUB_TOKEN /
// GH_TOKEN for publishing) or, when none is set, from the GitHub sign-in Git already has on this PC
// (`git credential fill`, i.e. Git Credential Manager). The token is kept in memory only, never written.
import { spawnSync } from 'node:child_process';

export const API = 'https://api.github.com';
let cached = null; // { token, at }

function fromGit() {
  try {
    const r = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      // never pop a sign-in window or prompt from inside the hub
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    });
    if (r.status !== 0) return '';
    return /^password=(.+)$/m.exec(r.stdout ?? '')?.[1]?.trim() ?? '';
  } catch {
    return '';
  }
}

// kind: 'update' (read releases), 'publish' (write releases) or 'sync' (shared rooms)
export function githubToken(kind = 'update') {
  const env = process.env;
  const fromEnv = kind === 'publish'
    ? env.CROSSTALK_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN
    : kind === 'sync'
      ? env.CROSSTALK_SYNC_TOKEN || env.CROSSTALK_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN
      : env.CROSSTALK_UPDATE_TOKEN || env.CROSSTALK_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv) return { token: fromEnv, source: 'env' };
  // cache the git answer (a miss for 10 minutes) so checks don't spawn git every time
  if (!cached || (!cached.token && Date.now() - cached.at > 10 * 60_000)) cached = { token: fromGit(), at: Date.now() };
  return { token: cached.token, source: cached.token ? 'git' : '' };
}
export function forgetGitToken() {
  cached = null;
}

export async function ghApi(token, method, url, body, headers = {}) {
  const res = await fetch(url.startsWith('http') ? url : API + url, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'crosstalk', ...headers },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* empty */
  }
  if (!res.ok) throw Object.assign(new Error(`GitHub ${method} ${url.replace(API, '')}: ${res.status} ${data.message ?? text.slice(0, 200)}`), { status: res.status, data });
  return data;
}

// https://github.com/<owner>/<repo>/releases/latest/download/<file>  or  .../releases/download/<tag>/<file>
export function parseReleaseUrl(url) {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/(?:latest\/download|download\/([^/]+))\/([^/?#]+)$/i.exec(String(url));
  return m ? { owner: m[1], repo: m[2], tag: m[3] ? decodeURIComponent(m[3]) : null, file: decodeURIComponent(m[4]) } : null;
}

// Fetches a release asset through the API, which also works for private repositories.
// Returns a fetch Response for the file (GitHub redirects to its storage; fetch drops the token on that hop).
export async function fetchReleaseAsset(url, token, signal) {
  const r = parseReleaseUrl(url);
  const rel = await ghApi(token, 'GET', `/repos/${r.owner}/${r.repo}/releases/${r.tag ? 'tags/' + encodeURIComponent(r.tag) : 'latest'}`);
  const asset = (rel.assets ?? []).find((a) => a.name === r.file);
  if (!asset) throw new Error(`release ${rel.tag_name} of ${r.owner}/${r.repo} has no ${r.file}`);
  return fetch(asset.url, { redirect: 'follow', signal, headers: { authorization: `Bearer ${token}`, accept: 'application/octet-stream', 'user-agent': 'crosstalk-updater' } });
}
