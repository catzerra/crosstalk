// "Sign in with Google" (OpenID Connect, authorization-code flow with PKCE and a nonce).
// Settings (.env): CROSSTALK_GOOGLE_CLIENT_ID and CROSSTALK_GOOGLE_CLIENT_SECRET from a Google Cloud
// OAuth client of type "Web application", whose authorized redirect URI is
// <CROSSTALK_PUBLIC_URL>/api/auth/google/callback.
// The ID token comes straight from Google's token endpoint over TLS in exchange for the client secret,
// so (as OpenID Connect allows for this flow) its claims are checked but its signature is not.
import crypto from 'node:crypto';

const FLOW_MS = 10 * 60_000;
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const b64url = (buf) => Buffer.from(buf).toString('base64url');

export class Google {
  constructor(env = process.env) {
    this.clientId = String(env.CROSSTALK_GOOGLE_CLIENT_ID || '').trim();
    this.secret = String(env.CROSSTALK_GOOGLE_CLIENT_SECRET || '').trim();
    // Only the tests point these elsewhere (a fake Google).
    this.authUrl = env.CROSSTALK_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
    this.tokenUrl = env.CROSSTALK_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
    this.flows = new Map(); // state -> { nonce, verifier, redirect, ...extra, exp }
  }

  get ready() {
    return Boolean(this.clientId && this.secret);
  }

  // Where to send the browser. extra: what to do after (log in, link an account, join with an invite).
  start(redirect, extra = {}) {
    const now = Date.now();
    for (const [k, f] of this.flows) if (f.exp < now) this.flows.delete(k);
    if (this.flows.size > 5000) throw new Error('Too many sign-ins at once. Try again in a few minutes.');
    const state = b64url(crypto.randomBytes(24));
    const nonce = b64url(crypto.randomBytes(16));
    const verifier = b64url(crypto.randomBytes(32));
    this.flows.set(state, { ...extra, nonce, verifier, redirect, exp: now + FLOW_MS });
    const q = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirect,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return { state, url: `${this.authUrl}?${q}` };
  }

  // Google sent the browser back with ?state&code. Returns { sub, email, emailVerified, name, flow }.
  async finish(state, code) {
    const flow = this.flows.get(String(state ?? ''));
    this.flows.delete(String(state ?? ''));
    if (!flow || flow.exp < Date.now()) throw new Error('That Google sign-in expired. Try again.');
    if (!code) throw new Error('Google did not sign you in');
    const res = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ code: String(code), client_id: this.clientId, client_secret: this.secret, redirect_uri: flow.redirect, grant_type: 'authorization_code', code_verifier: flow.verifier }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id_token) throw new Error('Google refused the sign-in' + (data.error ? ` (${String(data.error).slice(0, 80)})` : ''));
    const claims = Google.claims(data.id_token);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!ISSUERS.has(claims.iss) || !aud.includes(this.clientId) || !(claims.exp * 1000 > Date.now()) || claims.nonce !== flow.nonce || !claims.sub) {
      throw new Error('Google sent a sign-in that does not check out');
    }
    return {
      sub: String(claims.sub),
      email: typeof claims.email === 'string' ? claims.email.toLowerCase() : '',
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: String(claims.name ?? claims.given_name ?? ''),
      flow,
    };
  }

  static claims(jwt) {
    const part = String(jwt).split('.')[1];
    try {
      return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    } catch {
      throw new Error('Google sent an unreadable sign-in');
    }
  }
}
