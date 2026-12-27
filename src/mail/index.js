/**
 * Outgoing mail for the server: turns the messages the accounts area hands
 * over (a template name plus its fields) into plain-text mail and sends them
 * through the SMTP server named in the environment.
 *
 *   SMTP_HOST      mail server (nothing is sent without it)
 *   SMTP_PORT      587 by default, 465 with SMTP_SECURE=true
 *   SMTP_SECURE    "true" for TLS from the first byte
 *   SMTP_USER / SMTP_PASS
 *   MAIL_FROM      sender address (required)
 *   MAIL_FROM_NAME shown beside it, "SolarFlow" by default
 *
 * No address, password or key lives in the repository.
 *
 * A message carries its code in the text. The person pastes it into the
 * Account window; there is no link to click, so a mail scanner that opens
 * links cannot use the code up.
 */
'use strict';

const smtp = require('./smtp');

const when = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : null; };
const codeBlock = (m, what) => [`Your ${what} code:`, '', `    ${m.token}`, '', 'Open the Account window (Ctrl+K, then "Account"), choose "I have a code" and paste it.', m.expiresAt ? `The code stops working at ${when(m.expiresAt)}.` : null, 'If you did not ask for this, ignore this message; nothing changes.'];

const TEMPLATES = {
    'password-reset': (m) => ['Someone asked to reset the password for this account.', '', ...codeBlock(m, 'password reset')],
    'email-verify': (m) => ['Please confirm this email address.', '', ...codeBlock(m, 'verification')],
    'account-recovery': (m) => ['Someone asked to recover this account.', '', ...codeBlock(m, 'recovery')],
    invitation: (m) => [`${String(m.subject || 'You have been invited to an organisation').replace(/\.$/, '')}${m.role ? `, as ${m.role}` : ''}.`, m.message ? `\n"${String(m.message).slice(0, 1000)}"\n` : null, ...codeBlock(m, 'invitation')],
    'ownership-transfer': (m) => ['You have been offered ownership of an organisation.', '', ...codeBlock(m, 'acceptance'), 'Nothing changes until you accept while signed in.'],
    'password-changed': () => ['The password for this account was changed.', 'If that was not you, reset it now and tell your administrator.'],
    'account-recovered': () => ['This account was recovered and its other sessions were signed out.', 'If that was not you, tell your administrator.'],
    'suspicious-login': (m) => ['There was a new sign-in to this account.', m.at ? `When: ${when(m.at)}` : null, m.ip ? `From: ${m.ip}` : null, m.userAgent ? `Device: ${String(m.userAgent).slice(0, 120)}` : null, 'If that was not you, change your password and sign out your other sessions.'],
    'break-glass-used': (m) => ['The emergency administrator key was used.', m.at ? `When: ${when(m.at)}` : null, m.ip ? `From: ${m.ip}` : null, m.reason ? `Reason given: ${String(m.reason).slice(0, 500)}` : null, 'The key is now spent. An administrator must issue a new one.'],
    'deletion-requested': (m) => ['This account is scheduled for deletion.', m.scheduledFor ? `It will be deleted at ${when(m.scheduledFor)}.` : null, 'To keep the account, sign in before then and cancel the request in the Account window.'],
    'accreditation-expiring': (m) => [`${m.subject}.`, 'Renew it and add the new dates in the Account window so you can keep being assigned work.'],
    'accreditation-expired': (m) => [`${m.subject}.`, 'You cannot be assigned installation work until a current one is on record.'],
    test: () => ['This is a test message from your SolarFlow server.', 'If you can read it, outgoing mail works.']
};

/** Plain-text subject and body for a message. An unknown template sends its subject only; its fields are never dumped. */
function render(message, { appName = 'SolarFlow' } = {}) {
    const build = TEMPLATES[message.template];
    const lines = build ? build(message) : ['This is an automatic message.'];
    return { subject: String(message.subject || `${appName} notification`), text: [...lines.filter((l) => l !== null && l !== undefined), '', `– ${appName}`].join('\n') };
}

function settings(env = process.env) {
    if (!env.SMTP_HOST || !env.MAIL_FROM) return null;
    const secure = String(env.SMTP_SECURE || '').toLowerCase() === 'true';
    return { host: env.SMTP_HOST, port: Number(env.SMTP_PORT) || (secure ? 465 : 587), secure, user: env.SMTP_USER || null, pass: env.SMTP_PASS || null, from: env.MAIL_FROM, fromName: env.MAIL_FROM_NAME || 'SolarFlow' };
}

/**
 * A mailer for the accounts area, or null when no mail server is configured.
 * `transport` is replaceable so tests can watch what would be sent.
 */
function create(config, { transport = smtp.send, appName = 'SolarFlow' } = {}) {
    if (!config || !config.host || !config.from) return null;
    const mailer = async (message) => {
        if (!message || !message.to) throw new smtp.SmtpError('The message has no recipient', { stage: 'validate' });
        const { subject, text } = render(message, { appName });
        const out = await transport({ ...config, to: message.to, subject, text });
        mailer.sent += 1;
        return { sent: true, encrypted: Boolean(out && out.encrypted) };
    };
    mailer.sent = 0;
    mailer.describe = () => ({ host: config.host, port: config.port, secure: Boolean(config.secure), from: config.from, signsIn: Boolean(config.user) });
    return mailer;
}

const fromEnv = (env = process.env, options = {}) => create(settings(env), options);

module.exports = { create, fromEnv, settings, render, TEMPLATES };
