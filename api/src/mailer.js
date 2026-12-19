'use strict';

/**
 * Password-reset email delivery (Endel, 2026-12-19).
 *
 * No extra dependency: Resend over HTTPS (global fetch) or plain
 * SMTP over net/tls. Configure ONE provider in Railway Variables
 * (never in chat / code):
 *
 *   Resend (simplest):
 *     RESEND_API_KEY=re_...
 *     EMAIL_FROM=JESUS <no-reply@jesuschristcanada.com>   (optional;
 *       defaults to Resend's onboarding sender, which can only send
 *       to the Resend account owner's own email until a domain is
 *       verified in Resend)
 *
 *   Or SMTP:
 *     SMTP_HOST=smtp.example.com
 *     SMTP_PORT=587            (587 STARTTLS, 465 implicit TLS)
 *     SMTP_USER=...            (optional if the server allows relay)
 *     SMTP_PASS=...
 *     SMTP_SECURE=1            (optional; implied by port 465)
 *     EMAIL_FROM=JESUS <no-reply@jesuschristcanada.com>   (required)
 *
 * MAIL_FROM is accepted as an alias of EMAIL_FROM.
 * When nothing is configured, isConfigured() is false and the API
 * keeps its honest generic response; no token is ever returned.
 */

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

function fromAddress(env) {
  return String(env.EMAIL_FROM || env.MAIL_FROM || env.SMTP_FROM || '').trim();
}

function config(env = process.env) {
  const from = fromAddress(env);
  if (env.RESEND_API_KEY) {
    return {
      provider: 'resend',
      apiKey: env.RESEND_API_KEY,
      // Resend's onboarding sender works before domain verification
      // but only delivers to the Resend account owner's email.
      from: from || 'JESUS <onboarding@resend.dev>',
    };
  }
  if (env.SMTP_HOST && from) {
    const port = Number.parseInt(env.SMTP_PORT || '587', 10) || 587;
    return {
      provider: 'smtp',
      host: String(env.SMTP_HOST).trim(),
      port,
      secure: env.SMTP_SECURE === '1' || env.SMTP_SECURE === 'true' || port === 465,
      user: env.SMTP_USER || '',
      pass: env.SMTP_PASS || env.SMTP_PASSWORD || '',
      from,
    };
  }
  return null;
}

function isConfigured(env = process.env) {
  return Boolean(config(env));
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const STRINGS = {
  en: {
    subject: 'Reset your JESUS password',
    hello: (name) => `Hello ${name},`,
    body: 'We received a request to reset the password for your JESUS account. Tap the button below to choose a new password.',
    button: 'Reset my password',
    expiry: (mins) => `This link expires in ${mins} minutes and can be used once.`,
    ignore: 'If you did not ask for this, you can ignore this email — your password stays the same.',
    fallback: 'If the button does not work, copy this link into your browser:',
    signoff: 'God bless you,\nJESUS platform — jesuschristcanada.com',
  },
  fr: {
    subject: 'Réinitialisez votre mot de passe JESUS',
    hello: (name) => `Bonjour ${name},`,
    body: 'Nous avons reçu une demande de réinitialisation du mot de passe de votre compte JESUS. Touchez le bouton ci-dessous pour choisir un nouveau mot de passe.',
    button: 'Réinitialiser mon mot de passe',
    expiry: (mins) => `Ce lien expire dans ${mins} minutes et ne peut être utilisé qu'une fois.`,
    ignore: "Si vous n'avez pas fait cette demande, ignorez ce courriel — votre mot de passe reste le même.",
    fallback: 'Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :',
    signoff: 'Que Dieu vous bénisse,\nPlateforme JESUS — jesuschristcanada.com',
  },
  es: {
    subject: 'Restablece tu contraseña de JESUS',
    hello: (name) => `Hola ${name}:`,
    body: 'Recibimos una solicitud para restablecer la contraseña de tu cuenta de JESUS. Toca el botón siguiente para elegir una nueva contraseña.',
    button: 'Restablecer mi contraseña',
    expiry: (mins) => `Este enlace caduca en ${mins} minutos y solo puede usarse una vez.`,
    ignore: 'Si no pediste esto, ignora este correo: tu contraseña no cambia.',
    fallback: 'Si el botón no funciona, copia este enlace en tu navegador:',
    signoff: 'Dios te bendiga,\nPlataforma JESUS — jesuschristcanada.com',
  },
  pt: {
    subject: 'Redefina sua senha do JESUS',
    hello: (name) => `Olá ${name},`,
    body: 'Recebemos um pedido para redefinir a senha da sua conta JESUS. Toque no botão abaixo para escolher uma nova senha.',
    button: 'Redefinir minha senha',
    expiry: (mins) => `Este link expira em ${mins} minutos e só pode ser usado uma vez.`,
    ignore: 'Se você não pediu isso, ignore este e-mail — sua senha continua a mesma.',
    fallback: 'Se o botão não funcionar, copie este link no navegador:',
    signoff: 'Deus abençoe você,\nPlataforma JESUS — jesuschristcanada.com',
  },
};

function buildResetEmail({ displayName, resetUrl, language, expiresMinutes = 60 }) {
  const s = STRINGS[language] || STRINGS.en;
  const name = String(displayName || '').trim() || 'friend';
  const text = [
    s.hello(name),
    '',
    s.body,
    '',
    resetUrl,
    '',
    s.expiry(expiresMinutes),
    s.ignore,
    '',
    s.signoff,
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1c1c1e">',
    '<div style="background:#9E0A1F;color:#fff;font-weight:800;font-size:28px;letter-spacing:.04em;text-align:center;padding:18px;border-radius:14px">JESUS</div>',
    `<p>${escapeHtml(s.hello(name))}</p>`,
    `<p>${escapeHtml(s.body)}</p>`,
    `<p style="text-align:center;margin:28px 0"><a href="${escapeHtml(resetUrl)}" style="background:#9E0A1F;color:#fff;text-decoration:none;font-weight:700;padding:14px 28px;border-radius:999px;display:inline-block">${escapeHtml(s.button)}</a></p>`,
    `<p>${escapeHtml(s.expiry(expiresMinutes))}</p>`,
    `<p>${escapeHtml(s.ignore)}</p>`,
    `<p style="color:#666;font-size:13px">${escapeHtml(s.fallback)}<br><a href="${escapeHtml(resetUrl)}">${escapeHtml(resetUrl)}</a></p>`,
    `<p>${escapeHtml(s.signoff).replace(/\n/g, '<br>')}</p>`,
    '</div>',
  ].join('\n');
  return { subject: s.subject, text, html };
}

async function sendViaResend(cfg, message, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: cfg.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        html: message.html,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
      throw new Error(`Resend rejected the email (HTTP ${res.status}) ${detail}`.trim());
    }
    return { provider: 'resend' };
  } finally {
    clearTimeout(timer);
  }
}

function extractEmail(address) {
  const match = /<([^>]+)>/.exec(String(address || ''));
  return (match ? match[1] : String(address || '')).trim();
}

function encodeHeader(value) {
  // RFC 2047 for non-ASCII subjects/names.
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function buildMimeMessage(cfg, message) {
  const boundary = `jesus-${crypto.randomBytes(12).toString('hex')}`;
  const lines = [
    `From: ${encodeHeader(cfg.from)}`,
    `To: ${message.to}`,
    `Subject: ${encodeHeader(message.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(message.text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(message.html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}--`,
    '',
  ];
  return lines.join('\r\n');
}

// Minimal SMTP client: EHLO, optional STARTTLS, AUTH PLAIN/LOGIN,
// MAIL/RCPT/DATA. Enough for standard providers (587/465).
function sendViaSmtp(cfg, message) {
  return new Promise((resolve, reject) => {
    let socket = cfg.secure
      ? tls.connect(cfg.port, cfg.host, { servername: cfg.host })
      : net.connect(cfg.port, cfg.host);
    let buffer = '';
    let stage = 'greeting';
    let extensions = '';
    let settled = false;
    const timer = setTimeout(() => fail(new Error('SMTP timed out.')), 15000);

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      reject(err);
    }
    function done() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.end('QUIT\r\n'); } catch { /* ignore */ }
      resolve({ provider: 'smtp' });
    }
    function send(line) { socket.write(`${line}\r\n`); }
    function expect(code, nextStage) {
      return (replyCode, text) => {
        if (replyCode !== code) {
          fail(new Error(`SMTP ${stage} failed (${replyCode}): ${text.slice(0, 160)}`));
          return;
        }
        stage = nextStage;
        step();
      };
    }
    let handler = expect(220, 'ehlo');
    function step() {
      if (stage === 'ehlo') { handler = expect(250, 'starttls'); send('EHLO jesuschristcanada.com'); }
      else if (stage === 'starttls') {
        if (!cfg.secure && /STARTTLS/i.test(extensions)) {
          handler = (code, text) => {
            if (code !== 220) return fail(new Error(`SMTP STARTTLS failed (${code}): ${text.slice(0, 160)}`));
            const plain = socket;
            plain.removeAllListeners('data');
            socket = tls.connect({ socket: plain, servername: cfg.host }, () => {
              attach();
              stage = 'ehlo2';
              step();
            });
            socket.on('error', fail);
          };
          send('STARTTLS');
        } else { stage = 'auth'; step(); }
      }
      else if (stage === 'ehlo2') { handler = expect(250, 'auth'); send('EHLO jesuschristcanada.com'); }
      else if (stage === 'auth') {
        if (!cfg.user) { stage = 'mail'; step(); return; }
        if (/AUTH[^\n]*PLAIN/i.test(extensions) || !/AUTH/i.test(extensions)) {
          handler = expect(235, 'mail');
          send(`AUTH PLAIN ${Buffer.from(`\0${cfg.user}\0${cfg.pass}`, 'utf8').toString('base64')}`);
        } else {
          handler = (code, text) => {
            if (code !== 334) return fail(new Error(`SMTP AUTH LOGIN failed (${code}): ${text.slice(0, 160)}`));
            handler = (code2, text2) => {
              if (code2 !== 334) return fail(new Error(`SMTP AUTH LOGIN user failed (${code2}): ${text2.slice(0, 160)}`));
              handler = expect(235, 'mail');
              send(Buffer.from(cfg.pass, 'utf8').toString('base64'));
            };
            send(Buffer.from(cfg.user, 'utf8').toString('base64'));
          };
          send('AUTH LOGIN');
        }
      }
      else if (stage === 'mail') { handler = expect(250, 'rcpt'); send(`MAIL FROM:<${extractEmail(cfg.from)}>`); }
      else if (stage === 'rcpt') { handler = expect(250, 'data'); send(`RCPT TO:<${message.to}>`); }
      else if (stage === 'data') { handler = expect(354, 'body'); send('DATA'); }
      else if (stage === 'body') {
        handler = (code, text) => {
          if (code !== 250) return fail(new Error(`SMTP DATA failed (${code}): ${text.slice(0, 160)}`));
          done();
        };
        socket.write(`${buildMimeMessage(cfg, message).replace(/^\./gm, '..')}\r\n.\r\n`);
      }
    }
    function attach() {
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const match = /^(\d{3})([ -])(.*)$/.exec(line);
          if (!match) continue;
          extensions += `${line}\n`;
          if (match[2] === '-') continue; // multiline reply continues
          const h = handler;
          handler = () => {};
          h(Number(match[1]), line);
        }
      });
    }
    socket.on('error', fail);
    attach();
  });
}

async function sendPasswordResetEmail(
  { to, displayName, resetUrl, language, expiresMinutes },
  options = {}
) {
  const cfg = config(options.env || process.env);
  if (!cfg) {
    const err = new Error('Email sending is not configured.');
    err.code = 'email_not_configured';
    throw err;
  }
  const message = { to, ...buildResetEmail({ displayName, resetUrl, language, expiresMinutes }) };
  if (cfg.provider === 'resend') return sendViaResend(cfg, message, options.fetchImpl);
  return sendViaSmtp(cfg, message);
}

module.exports = {
  config,
  isConfigured,
  buildResetEmail,
  sendPasswordResetEmail,
  // Exposed for tests.
  _buildMimeMessage: buildMimeMessage,
  _extractEmail: extractEmail,
};
