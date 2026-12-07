// Sends the hub's few emails (password reset, confirm your email) over SMTP, with no extra packages.
// Settings (.env):
//   CROSSTALK_SMTP_HOST   e.g. smtp.gmail.com
//   CROSSTALK_SMTP_PORT   465 (TLS from the start, the default) or 587 (STARTTLS)
//   CROSSTALK_SMTP_USER   the login, e.g. you@gmail.com
//   CROSSTALK_SMTP_PASS   its password (for Gmail: an app password, not your Google password)
//   CROSSTALK_MAIL_FROM   the sender shown, e.g. "Crosstalk <you@gmail.com>" (default: the SMTP user)
//   CROSSTALK_SMTP_TLS    "off" only for a relay on this same machine (localhost); never across a network
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);
// One address, no names or line breaks (keeps headers and SMTP commands clean).
export const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export function cleanEmail(raw) {
  const e = String(raw ?? '').trim();
  if (e.length > 200 || !EMAIL_RE.test(e)) throw new Error('Type an email address like you@example.com');
  return e.toLowerCase();
}

export class Mailer {
  constructor(env = process.env) {
    this.host = String(env.CROSSTALK_SMTP_HOST || '').trim();
    this.port = Number(env.CROSSTALK_SMTP_PORT || 465);
    this.user = String(env.CROSSTALK_SMTP_USER || '').trim();
    this.pass = String(env.CROSSTALK_SMTP_PASS || '');
    this.from = String(env.CROSSTALK_MAIL_FROM || this.user).trim();
    this.plain = String(env.CROSSTALK_SMTP_TLS || '').toLowerCase() === 'off';
    this.timeout = 20_000;
  }

  // Ready to send? (a host and a sender; a plain-text connection only to this machine)
  get ready() {
    return Boolean(this.host && this.fromAddress && (!this.plain || LOCAL.has(this.host)));
  }
  get fromAddress() {
    const m = /<([^<>]+)>\s*$/.exec(this.from);
    const a = (m ? m[1] : this.from).trim();
    return EMAIL_RE.test(a) ? a : '';
  }

  async send({ to, subject, text }) {
    if (!this.ready) throw new Error('Email is not set up on this hub');
    const rcpt = cleanEmail(to);
    const name = /^(.*?)\s*<[^<>]+>\s*$/.exec(this.from)?.[1]?.replace(/["\r\n]/g, '').trim();
    const head = [
      `From: ${name ? `"${name}" ` : ''}<${this.fromAddress}>`,
      `To: <${rcpt}>`,
      `Subject: ${String(subject).replace(/[\r\n]+/g, ' ').slice(0, 200)}`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${this.fromAddress.split('@')[1]}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      'Auto-Submitted: auto-generated',
    ];
    const body = Buffer.from(String(text), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
    await this.#session(rcpt, head.join('\r\n') + '\r\n\r\n' + body);
  }

  // A small SMTP conversation: EHLO, (STARTTLS, EHLO), AUTH, MAIL, RCPT, DATA, QUIT.
  #session(rcpt, message) {
    return new Promise((resolve, reject) => {
      const implicit = !this.plain && this.port === 465;
      let sock = implicit ? tls.connect({ host: this.host, port: this.port, servername: this.host }) : net.connect({ host: this.host, port: this.port });
      let buf = '';
      let waiter = null;
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          sock.destroy();
        } catch {}
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => finish(new Error('The mail server did not answer in time')), this.timeout);
      const onData = (d) => {
        buf += d.toString('utf8');
        // A reply ends with a line "NNN text" (a space after the code, not a dash).
        const lines = buf.split('\r\n');
        for (let i = 0; i < lines.length - 1; i++) {
          if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
            const reply = lines.slice(0, i + 1).join('\n');
            buf = lines.slice(i + 1).join('\r\n');
            const w = waiter;
            waiter = null;
            w?.(reply);
            return;
          }
        }
      };
      const attach = (s) => {
        s.on('data', onData);
        s.on('error', (e) => finish(new Error('Mail server: ' + e.message)));
        s.on('close', () => finish(new Error('The mail server closed the connection')));
      };
      attach(sock);
      const read = () => new Promise((r) => (waiter = r));
      const cmd = async (line, want) => {
        if (line !== null) sock.write(line + '\r\n');
        const reply = await read();
        const code = Number(reply.slice(0, 3));
        if (!want.includes(code)) throw new Error(`Mail server refused (${reply.split('\n').pop().slice(0, 200)})`);
        return reply;
      };
      const helo = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'crosstalk';
      (async () => {
        await cmd(null, [220]);
        let ehlo = await cmd(`EHLO ${helo}`, [250]);
        if (!implicit && !this.plain) {
          if (!/STARTTLS/i.test(ehlo)) throw new Error('The mail server does not offer STARTTLS; use port 465');
          await cmd('STARTTLS', [220]);
          sock.removeAllListeners('data');
          sock.removeAllListeners('error');
          sock.removeAllListeners('close');
          sock = tls.connect({ socket: sock, servername: this.host });
          attach(sock);
          await new Promise((r, j) => {
            sock.once('secureConnect', r);
            sock.once('error', j);
          });
          ehlo = await cmd(`EHLO ${helo}`, [250]);
        }
        if (this.user) {
          if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo)) await cmd('AUTH PLAIN ' + Buffer.from(`\0${this.user}\0${this.pass}`).toString('base64'), [235]);
          else {
            await cmd('AUTH LOGIN', [334]);
            await cmd(Buffer.from(this.user).toString('base64'), [334]);
            await cmd(Buffer.from(this.pass).toString('base64'), [235]);
          }
        }
        await cmd(`MAIL FROM:<${this.fromAddress}>`, [250]);
        await cmd(`RCPT TO:<${rcpt}>`, [250, 251]);
        await cmd('DATA', [354]);
        // Dot-stuffing: a line starting with "." gets another ".".
        await cmd(message.replace(/(^|\r\n)\./g, '$1..') + '\r\n.', [250]);
        sock.write('QUIT\r\n');
        finish();
      })().catch(finish);
    });
  }
}
