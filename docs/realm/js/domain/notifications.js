/**
 * Notification centre: an inbox with read receipts, per-channel delivery
 * histories with retries and back-off, de-duplication windows, quiet hours,
 * digest batching, project rules, severity routing, acknowledgement tracking
 * with escalation to the on-call person and their backup, suppression and
 * maintenance windows, and `{{placeholder}}` templates localised through
 * core/i18n.js with preview rendering. Everything is deterministic: time
 * comes from `now()` and delivery retries, digests and escalations advance
 * only when `tick(at)` is called. Items 651–672.
 */
import { formatDate, formatNumber, formatCurrency, LOCALES, t as i18nT } from '../core/i18n.js';

export const CHANNELS = ['in-app', 'email', 'sms', 'push'];
export const SEVERITIES = ['info', 'warning', 'critical'];
export const TEMPLATE_LOCALES = ['en', 'es', 'de', 'fr'];
export const DIGEST_WINDOWS = { hourly: 3600000, daily: 86400000, weekly: 7 * 86400000 };
const MIN = 60000;
const DEFAULTS = { 'notify.quietFrom': 21, 'notify.quietTo': 7, 'notify.digest': 'daily', 'notify.channels': 'in-app,email', 'notify.retryMax': 3, 'notify.dedupeMinutes': 60, 'notify.escalateAfterMinutes': 30, 'automation.retryBackoffS': 30 };

/** Severity routing: the channels a severity may use, whether it may wait for a digest, and whether it needs acknowledging. */
export const ROUTING = {
    info: { channels: ['in-app'], digest: true, ack: false },
    warning: { channels: ['in-app', 'email'], digest: true, ack: false },
    critical: { channels: ['in-app', 'email', 'sms', 'push'], digest: false, ack: true }
};

/** Built-in templates; organisations add their own rows to the notification_templates register. */
export const BUILTIN_TEMPLATES = [
    { name: 'appointment_reminder', locale: 'en', subject: 'Reminder: {{title}} on {{date:starts}}', text: 'Hi {{customer}}, a reminder that {{title}} is booked for {{date:starts}} at {{address}}. Reply to reschedule.' },
    { name: 'appointment_reminder', locale: 'es', subject: 'Recordatorio: {{title}} el {{date:starts}}', text: 'Hola {{customer}}, le recordamos que {{title}} está reservado para el {{date:starts}} en {{address}}. Responda para reprogramar.' },
    { name: 'appointment_reminder', locale: 'de', subject: 'Erinnerung: {{title}} am {{date:starts}}', text: 'Hallo {{customer}}, zur Erinnerung: {{title}} ist für den {{date:starts}} in {{address}} gebucht. Antworten Sie, um umzubuchen.' },
    { name: 'appointment_reminder', locale: 'fr', subject: 'Rappel : {{title}} le {{date:starts}}', text: 'Bonjour {{customer}}, nous vous rappelons que {{title}} est prévu le {{date:starts}} à {{address}}. Répondez pour reprogrammer.' },
    { name: 'alert', locale: 'en', subject: '[{{severity}}] {{title}}', text: '{{title}} on {{project}}: {{detail}}. Generated {{number:kwh:1}} kWh today.' },
    { name: 'alert', locale: 'es', subject: '[{{severity}}] {{title}}', text: '{{title}} en {{project}}: {{detail}}. Hoy se generaron {{number:kwh:1}} kWh.' },
    { name: 'alert', locale: 'de', subject: '[{{severity}}] {{title}}', text: '{{title}} bei {{project}}: {{detail}}. Heute wurden {{number:kwh:1}} kWh erzeugt.' },
    { name: 'alert', locale: 'fr', subject: '[{{severity}}] {{title}}', text: '{{title}} sur {{project}} : {{detail}}. {{number:kwh:1}} kWh produits aujourd’hui.' },
    { name: 'digest', locale: 'en', subject: 'Digest – {{count}} notifications', text: 'Digest: {{count}} notifications since {{date:since}} ({{t:status.pending}}).' },
    { name: 'invoice_due', locale: 'en', subject: 'Invoice {{invoice}} due', text: 'Invoice {{invoice}} for {{currency:amount}} is due on {{date:due}}.' }
];
const GSM7 = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\fÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;

/** Render `{{key}}`, `{{date:key}}`, `{{number:key[:decimals]}}`, `{{currency:key[:CUR]}}` and `{{t:i18nKey}}` placeholders for a locale. */
export function renderTemplate(text, vars = {}, locale = 'en') {
    const missing = []; const used = [];
    const out = String(text ?? '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, body) => {
        const [a, b, c] = body.split(':').map((s) => s.trim());
        const kind = b === undefined ? 'text' : a; const key = b === undefined ? a : b; used.push(key);
        if (kind === 't') return i18nT(key, {}, locale);
        const v = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), vars);
        if (v === undefined || v === null || v === '') { missing.push(key); return m; }
        if (kind === 'date') return formatDate(v, { loc: locale });
        if (kind === 'number') return formatNumber(v, { loc: locale, decimals: c !== undefined ? Number(c) : 0 });
        if (kind === 'currency') return formatCurrency(v, { loc: locale, currency: c || (LOCALES.find((l) => l.id === locale) || LOCALES[0]).currency, decimals: 2 });
        return String(v);
    });
    return { text: out, missing: [...new Set(missing)], placeholders: [...new Set(used)] };
}
/** SMS segmentation: GSM-7 packs 160 (153 when concatenated), anything else 70 (67). */
export function smsSegments(text) { const s = String(text || ''); const gsm = GSM7.test(s); const n = s.length; if (!n) return { segments: 0, encoding: gsm ? 'GSM-7' : 'UCS-2', chars: 0 }; const single = gsm ? 160 : 70; const multi = gsm ? 153 : 67; return { segments: n <= single ? 1 : Math.ceil(n / multi), encoding: gsm ? 'GSM-7' : 'UCS-2', chars: n }; }

/** True when `hour` falls inside quiet hours that may wrap past midnight. */
export function inQuietHours(hour, from, to) { if (from === to) return false; return from < to ? hour >= from && hour < to : hour >= from || hour < to; }
/** End of the digest window that contains `at` (UTC hour, UTC midnight, or Monday 00:00 UTC). */
export function digestWindowEnd(at, schedule) { if (schedule === 'hourly') return Math.ceil((at + 1) / DIGEST_WINDOWS.hourly) * DIGEST_WINDOWS.hourly; if (schedule === 'weekly') { const d = new Date(at); const dow = (d.getUTCDay() + 6) % 7; const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow); return monday + DIGEST_WINDOWS.weekly; } return Math.ceil((at + 1) / DIGEST_WINDOWS.daily) * DIGEST_WINDOWS.daily; }
const eventMatches = (pattern, event) => { if (!pattern || pattern === '*') return true; if (pattern.endsWith('*')) return event.startsWith(pattern.slice(0, -1)); return pattern === event; };
const parseWhen = (v) => { if (v === undefined || v === null || v === '') return null; const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) ? n : null; };

export class NotificationCentre {
    /** `registers` supplies rules, on-call, suppression windows and templates; `policies` the notify.* values; `hourOf` maps a timestamp to the local hour. */
    constructor({ store, now = () => Date.now(), policies = null, registers = null, user = 'you', transports = {}, hourOf = null } = {}) {
        this.store = store; this.now = now; this.policies = policies; this.registers = registers; this.user = user;
        this.transports = { 'in-app': () => ({ ok: true }), ...transports };
        this.hourOf = hourOf || ((ms) => new Date(ms).getHours());
    }
    policy(id) { if (this.policies) { try { return this.policies.get(id); } catch (e) { /* unknown policy */ } } return DEFAULTS[id]; }
    state() { return this.store.get('notify.centre') || { seq: 0, items: [], deliveries: [], digest: [], escalations: [] }; }
    save(s) { this.store.set('notify.centre', s); return s; }
    registerRows(id, fallbackKey) { if (this.registers) { try { return this.registers.list(id); } catch (e) { /* unknown register */ } } return this.store.get(fallbackKey, []); }
    addRegisterRow(id, fallbackKey, row) { if (this.registers) { const r = this.registers.add(id, row); return r.ok ? r.row : null; } const rows = [...this.store.get(fallbackKey, []), { id: `${id}-${rows_len(this.store, fallbackKey)}`, ...row }]; this.store.set(fallbackKey, rows); return rows[rows.length - 1]; }
    channelsEnabled() { return String(this.policy('notify.channels') || 'in-app').split(',').map((s) => s.trim()).filter((c) => CHANNELS.includes(c)); }
    backoffSeconds(attempt) { if (this.policies) return this.policies.backoff(attempt); return Math.min(3600, DEFAULTS['automation.retryBackoffS'] * 2 ** Math.max(0, attempt - 1)); }
    quiet(at) { return inQuietHours(this.hourOf(at), Number(this.policy('notify.quietFrom')), Number(this.policy('notify.quietTo'))); }
    /** The next moment quiet hours end after `at`. */
    quietEndsAt(at) { const to = Number(this.policy('notify.quietTo')); let ms = at - (at % 3600000); for (let i = 0; i < 48; i++) { ms += 3600000; if (this.hourOf(ms) === to) return ms; } return at; }

    // --- rules, suppression, routing ---
    rules() { return this.registerRows('notification_rules', 'notify.rules'); }
    addRule(rule) { return this.addRegisterRow('notification_rules', 'notify.rules', rule); }
    suppressionWindows() { return this.registerRows('suppression_windows', 'notify.suppression'); }
    addSuppression(win) { return this.addRegisterRow('suppression_windows', 'notify.suppression', win); }
    /** The suppression window (or planned maintenance) covering `at` for this notification, if any. */
    suppressedBy(n, at) {
        for (const w of this.suppressionWindows()) {
            const from = parseWhen(w.from); const to = parseWhen(w.to); if (from === null || to === null || at < from || at > to) continue;
            if (w.scope && w.scope !== '*' && w.scope !== n.projectId) continue;
            const maintenance = /maint/i.test(String(w.reason || '')) || w.maintenance === true;
            if (n.severity === 'critical' && !maintenance && w.includeCritical !== true) continue; // only planned maintenance silences critical alerts
            return { window: w, kind: maintenance ? 'maintenance' : 'suppression', reason: w.reason || '' };
        }
        return null;
    }
    /** Channels for a notification: severity routing ∩ enabled channels, plus any matching rules (project rules apply only to project notifications). */
    route(n) {
        const enabled = this.channelsEnabled(); const base = ROUTING[n.severity].channels.filter((c) => enabled.includes(c));
        const set = new Set(base); const applied = []; let muted = false;
        for (const r of this.rules()) {
            if (!eventMatches(r.event, n.event)) continue;
            if (r.severity && SEVERITIES.indexOf(n.severity) < SEVERITIES.indexOf(r.severity)) continue;
            if (r.project_only && !n.projectId) continue;
            if (r.project && r.project !== n.projectId) continue;
            applied.push(r); if (r.mute) muted = true; else if (r.channel && enabled.includes(r.channel)) set.add(r.channel);
        }
        return { channels: muted ? [] : [...set], rules: applied, muted };
    }

    // --- publishing and delivery ---
    /** Publish a notification: suppression → de-duplication → routing → quiet hours / digest deferral → delivery attempts. */
    publish({ event = 'event', severity = 'info', title = '', text = '', projectId = null, dedupeKey = null, at = null, by = null, data = {} } = {}) {
        if (!SEVERITIES.includes(severity)) severity = 'info';
        const s = this.state(); const when = at ?? this.now(); const key = dedupeKey || `${event}|${projectId || ''}|${title}|${text}`;
        const windowMs = Number(this.policy('notify.dedupeMinutes')) * MIN;
        const dup = s.items.find((i) => i.dedupeKey === key && when - i.at < windowMs && when >= i.at);
        if (dup) { dup.count = (dup.count || 1) + 1; dup.lastAt = when; this.save(s); return { ok: true, deduped: true, item: dup }; }
        const n = { id: `N${++s.seq}`, event, severity, title, text, projectId, at: when, by: by || this.user, data, dedupeKey: key, count: 1, readBy: {}, acks: [], channels: [], status: 'new', escalation: null, requiresAck: ROUTING[severity].ack };
        const sup = this.suppressedBy(n, when);
        if (sup) { n.status = 'suppressed'; n.suppressed = { kind: sup.kind, reason: sup.reason, windowId: sup.window.id || null }; s.items.push(n); this.save(s); return { ok: true, suppressed: true, item: n }; }
        const r = this.route(n); n.channels = r.channels; n.rules = r.rules.map((x) => x.id || x.event);
        if (r.muted) { n.status = 'muted'; s.items.push(n); this.save(s); return { ok: true, muted: true, item: n }; }
        const digest = this.policy('notify.digest'); const quiet = severity !== 'critical' && this.quiet(when);
        n.quietDeferred = quiet;
        for (const channel of n.channels) {
            if (channel !== 'in-app' && ROUTING[severity].digest && digest && digest !== 'off') { s.digest.push({ notificationId: n.id, channel, schedule: digest, windowEnd: digestWindowEnd(when, digest), queuedAt: when }); continue; }
            if (channel !== 'in-app' && quiet) { s.deliveries.push({ id: `D${s.deliveries.length + 1}`, notificationId: n.id, channel, attempt: 0, at: when, status: 'deferred', dueAt: this.quietEndsAt(when), reason: 'quiet hours' }); continue; }
            this.attempt(s, n, channel, when);
        }
        n.status = 'delivered'; s.items.push(n); this.save(s);
        return { ok: true, item: n };
    }
    attempt(s, n, channel, at, previous = null) {
        const attempt = (previous ? previous.attempt : 0) + 1; const max = Number(this.policy('notify.retryMax'));
        const rec = { id: `D${s.deliveries.length + 1}`, notificationId: n.id, channel, attempt, at, status: 'sent', error: null, nextAt: null };
        try { const fn = this.transports[channel]; const res = fn ? fn({ ...n, channel }) : { ok: false, error: 'no transport' }; if (!res || res.ok === false) throw new Error((res && res.error) || 'transport failed'); rec.receipt = res.receipt || null; } catch (e) {
            rec.error = e.message; if (attempt <= max) { rec.status = 'retrying'; rec.nextAt = at + this.backoffSeconds(attempt) * 1000; } else rec.status = 'failed';
        }
        if (previous) previous.status = previous.status === 'retrying' ? 'retried' : previous.status;
        s.deliveries.push(rec); return rec;
    }
    /** Advance time: run due retries and deferred deliveries, flush due digests, escalate unacknowledged alerts. */
    tick(at = this.now()) {
        const s = this.state(); const out = { retried: 0, deferred: 0, digests: [], escalated: [] };
        for (const d of [...s.deliveries]) {
            const n = s.items.find((i) => i.id === d.notificationId); if (!n) continue;
            if (d.status === 'retrying' && d.nextAt <= at) { this.attempt(s, n, d.channel, at, d); out.retried++; }
            else if (d.status === 'deferred' && d.dueAt <= at) { d.status = 'released'; this.attempt(s, n, d.channel, at); out.deferred++; }
        }
        const due = s.digest.filter((q) => q.windowEnd <= at); s.digest = s.digest.filter((q) => q.windowEnd > at);
        const groups = new Map(); for (const q of due) { const k = `${q.channel}|${q.windowEnd}|${q.schedule}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(q); }
        for (const [k, qs] of groups) {
            const [channel, , schedule] = k.split('|'); const items = qs.map((q) => s.items.find((i) => i.id === q.notificationId)).filter(Boolean);
            const d = { id: `N${++s.seq}`, event: 'digest', severity: 'info', title: `${schedule[0].toUpperCase()}${schedule.slice(1)} digest – ${items.length} notification${items.length === 1 ? '' : 's'}`, text: items.map((i) => `• [${i.severity}] ${i.title}${i.count > 1 ? ` (×${i.count})` : ''}`).join('\n'), projectId: null, at, by: 'digest', data: { schedule, items: items.map((i) => i.id) }, dedupeKey: `digest|${k}`, count: 1, readBy: {}, acks: [], channels: [channel], status: 'delivered', escalation: null, requiresAck: false, digest: true };
            this.attempt(s, d, channel, at); s.items.push(d); out.digests.push(d);
        }
        const after = Number(this.policy('notify.escalateAfterMinutes')) * MIN;
        for (const n of s.items) {
            if (!n.requiresAck || n.acks.length || n.status !== 'delivered') continue;
            const level = n.escalation ? n.escalation.level : 0; const since = n.escalation ? n.escalation.at : n.at;
            if (level >= 2 || at - since < after) continue;
            const oc = this.onCall(at); const to = level === 0 ? oc.person : oc.backup;
            n.escalation = { level: level + 1, to: to || null, at, unreachable: !to };
            const rec = { notificationId: n.id, level: level + 1, to: to || null, at, role: level === 0 ? 'on-call' : 'backup' }; s.escalations.push(rec); out.escalated.push(rec);
            if (to) { const e = { id: `N${++s.seq}`, event: 'escalation', severity: 'critical', title: `Escalation ${level + 1}: ${n.title}`, text: `${to}: unacknowledged for ${Math.round((at - n.at) / MIN)} min`, projectId: n.projectId, at, by: 'escalation', data: { of: n.id, to }, dedupeKey: `esc|${n.id}|${level + 1}`, count: 1, readBy: {}, acks: [], channels: ['in-app', ...['sms', 'push'].filter((c) => this.channelsEnabled().includes(c))], status: 'delivered', escalation: null, requiresAck: false }; for (const c of e.channels) this.attempt(s, e, c, at); s.items.push(e); }
        }
        this.save(s); return out;
    }

    // --- inbox, receipts, acknowledgement ---
    inbox({ includeSuppressed = false, severity = null, projectId = null, unreadFor = null } = {}) { return this.state().items.filter((i) => (includeSuppressed || (i.status !== 'suppressed' && i.status !== 'muted')) && (!severity || i.severity === severity) && (!projectId || i.projectId === projectId) && (!unreadFor || !i.readBy[unreadFor])).slice().reverse(); }
    item(id) { return this.state().items.find((i) => i.id === id) || null; }
    markRead(id, { by = this.user, at = null } = {}) { const s = this.state(); const n = s.items.find((i) => i.id === id); if (!n) return false; if (!n.readBy[by]) n.readBy[by] = at ?? this.now(); this.save(s); return true; }
    markAllRead({ by = this.user, at = null } = {}) { const s = this.state(); let n = 0; for (const i of s.items) if (!i.readBy[by] && i.status !== 'suppressed') { i.readBy[by] = at ?? this.now(); n++; } this.save(s); return n; }
    receipts(id) { const n = this.item(id); return n ? Object.entries(n.readBy).map(([by, at]) => ({ by, at })).sort((a, b) => a.at - b.at) : []; }
    unreadCount(by = this.user) { return this.inbox({ unreadFor: by }).length; }
    acknowledge(id, { by = this.user, at = null, note = '' } = {}) { const s = this.state(); const n = s.items.find((i) => i.id === id); if (!n) return { ok: false, error: 'not found' }; if (n.acks.some((a) => a.by === by)) return { ok: true, already: true }; const when = at ?? this.now(); n.acks.push({ by, at: when, note }); n.ackedAt = n.ackedAt || when; n.ackMinutes = Math.round((n.ackedAt - n.at) / MIN); if (!n.readBy[by]) n.readBy[by] = when; this.save(s); return { ok: true, minutes: n.ackMinutes }; }
    pendingAcks(at = this.now()) { return this.state().items.filter((i) => i.requiresAck && !i.acks.length && i.status === 'delivered').map((i) => ({ ...i, waitingMinutes: Math.round((at - i.at) / MIN) })); }
    escalations() { return this.state().escalations; }
    /** Who is on call at `at`: the oncall register row covering it (person + backup), else the default contacts. */
    onCall(at = this.now()) {
        const rows = this.registerRows('oncall', 'notify.oncall');
        const row = rows.find((r) => { const f = parseWhen(r.from); const to = parseWhen(r.to); return (f === null || f <= at) && (to === null || at <= to); });
        if (row) return { person: row.person || null, backup: row.backup || null, row };
        const d = this.store.get('notify.oncallDefault') || {}; return { person: d.person || null, backup: d.backup || null, row: null };
    }
    setOnCall({ person, backup = null, from = null, to = null }) { if (from || to) return this.addRegisterRow('oncall', 'notify.oncall', { person, backup, from, to }); this.store.set('notify.oncallDefault', { person, backup }); return { person, backup }; }

    // --- histories ---
    deliveries({ notificationId = null, channel = null, status = null } = {}) { return this.state().deliveries.filter((d) => (!notificationId || d.notificationId === notificationId) && (!channel || d.channel === channel) && (!status || d.status === status)); }
    channelHistory() { const out = {}; for (const c of CHANNELS) { const ds = this.deliveries({ channel: c }); out[c] = { attempts: ds.length, sent: ds.filter((d) => d.status === 'sent').length, retrying: ds.filter((d) => d.status === 'retrying').length, failed: ds.filter((d) => d.status === 'failed').length, deferred: ds.filter((d) => d.status === 'deferred').length, last: ds.length ? ds[ds.length - 1].at : null }; } return out; }
    digestQueue() { return this.state().digest; }
    summary() { const s = this.state(); return { items: s.items.length, unread: this.unreadCount(), pendingAcks: this.pendingAcks().length, deliveries: s.deliveries.length, failed: s.deliveries.filter((d) => d.status === 'failed').length, retrying: s.deliveries.filter((d) => d.status === 'retrying').length, digestQueued: s.digest.length, escalations: s.escalations.length, suppressed: s.items.filter((i) => i.status === 'suppressed').length }; }

    // --- templates ---
    templates() { const rows = this.registerRows('notification_templates', 'notify.templates'); return [...BUILTIN_TEMPLATES.map((b) => ({ ...b, builtin: true })), ...rows]; }
    setTemplate({ name, locale = 'en', text, subject = '' }) { if (!name || !text) return { ok: false, error: 'name and text are required' }; if (!TEMPLATE_LOCALES.includes(locale)) return { ok: false, error: `locale must be one of ${TEMPLATE_LOCALES.join(', ')}` }; const row = this.addRegisterRow('notification_templates', 'notify.templates', { name, locale, text, subject }); return row ? { ok: true, row } : { ok: false, error: 'rejected' }; }
    /** Find the template for a locale, falling back to English, then to any locale. User rows win over built-ins. */
    template(name, locale = 'en') { const all = this.templates().filter((x) => x.name === name); const pick = (loc) => all.slice().reverse().find((x) => x.locale === loc); const exact = pick(locale); if (exact) return { ...exact, fallback: false }; const en = pick('en') || all[0]; return en ? { ...en, fallback: true } : null; }
    render(name, vars = {}, { locale = 'en' } = {}) {
        const tpl = this.template(name, locale); if (!tpl) return { ok: false, error: `no template ${name}` };
        const body = renderTemplate(tpl.text, vars, tpl.locale); const subj = renderTemplate(tpl.subject || '', vars, tpl.locale);
        return { ok: true, name, locale: tpl.locale, requested: locale, fallback: tpl.fallback, subject: subj.text, text: body.text, missing: [...new Set([...body.missing, ...subj.missing])], placeholders: [...new Set([...body.placeholders, ...subj.placeholders])] };
    }
    /** Preview a template for a channel: rendered text plus length, SMS segments and warnings. */
    preview(name, vars = {}, { locale = 'en', channel = 'email' } = {}) {
        const r = this.render(name, vars, { locale }); if (!r.ok) return r;
        const sms = smsSegments(r.text); const warnings = [];
        if (r.missing.length) warnings.push(`unfilled placeholders: ${r.missing.join(', ')}`);
        if (r.fallback) warnings.push(`no ${locale} version – showing ${r.locale}`);
        if (channel === 'sms' && sms.segments > 3) warnings.push(`${sms.segments} SMS segments`);
        if (channel === 'push' && r.text.length > 180) warnings.push('push bodies over 180 characters are truncated on most devices');
        if (channel === 'email' && !r.subject) warnings.push('no subject');
        return { ...r, channel, chars: r.text.length, lines: r.text.split('\n').length, sms, warnings, ok: warnings.length === 0 || !r.missing.length };
    }
    publishTemplate(name, vars, { locale = 'en', ...rest } = {}) { const r = this.render(name, vars, { locale }); if (!r.ok) return r; return this.publish({ ...rest, title: r.subject || r.text.slice(0, 60), text: r.text, data: { ...(rest.data || {}), template: name, locale: r.locale, vars } }); }
}
const rows_len = (store, key) => (store.get(key, []).length + 1).toString(36);

const mem = () => { const data = {}; return { get(p, f) { return data[p] === undefined ? f : data[p]; }, set(p, v) { data[p] = v; return v; } }; };
const T0 = Date.UTC(2026, 2, 10, 10, 0, 0); // Tue 10 Mar 2026 10:00 UTC
const utcHour = (ms) => new Date(ms).getUTCHours();
const make = (opts = {}) => { let now = opts.now ?? T0; const c = new NotificationCentre({ store: mem(), now: () => now, hourOf: utcHour, ...opts }); c.setNow = (v) => { now = v; }; return c; };

export const FEATURES = [
    { id: 'notify.inbox', title: 'Published notifications land in the inbox newest first with severity, project and unread state', test: () => { const c = make(); c.publish({ event: 'job.created', title: 'New job', severity: 'info', projectId: 'J1' }); c.publish({ event: 'fault', title: 'Inverter fault', severity: 'warning', projectId: 'J2' }); const inb = c.inbox(); return inb.length === 2 && inb[0].title === 'Inverter fault' && c.unreadCount() === 2 && c.inbox({ projectId: 'J1' }).length === 1 && c.inbox({ severity: 'warning' })[0].id === inb[0].id; } },
    { id: 'notify.readReceipts', title: 'Read receipts record who read a notification and when; unread counts are per person', test: () => { const c = make(); const n = c.publish({ title: 'Hello' }).item; c.markRead(n.id, { by: 'ava', at: T0 + 1000 }); c.markRead(n.id, { by: 'ben', at: T0 + 2000 }); c.markRead(n.id, { by: 'ava', at: T0 + 9000 }); const r = c.receipts(n.id); return r.length === 2 && r[0].by === 'ava' && r[0].at === T0 + 1000 && c.unreadCount('ava') === 0 && c.unreadCount('cy') === 1 && c.markAllRead({ by: 'cy' }) === 1 && c.unreadCount('cy') === 0; } },
    { id: 'notify.channels', title: 'Enabled channels come from the notify.channels policy and each channel has its own transport', test: () => { const sent = []; const c = make({ transports: { email: (n) => { sent.push(n.channel); return { ok: true, receipt: 'smtp-1' }; }, sms: () => { sent.push('sms'); return { ok: true }; } } }); c.store.set('notify.centre', undefined); const r = c.publish({ title: 'Critical', severity: 'critical' }); return r.item.channels.join() === 'in-app,email' && sent.join() === 'email' && c.deliveries({ channel: 'email' })[0].receipt === 'smtp-1' && c.channelsEnabled().length === 2; } },
    { id: 'notify.deliveryHistory', title: 'Every attempt is journaled per channel with status, attempt number and error', test: () => { let fail = true; const c = make({ transports: { email: () => (fail ? { ok: false, error: 'ECONNREFUSED' } : { ok: true }) } }); const n = c.publish({ title: 'Alert', severity: 'critical' }).item; const h = c.deliveries({ notificationId: n.id }); const ch = c.channelHistory(); return h.length === 2 && h[1].channel === 'email' && h[1].status === 'retrying' && h[1].error === 'ECONNREFUSED' && h[1].attempt === 1 && ch.email.retrying === 1 && ch['in-app'].sent === 1; } },
    { id: 'notify.retryBackoff', title: 'Failed deliveries retry on tick with exponential back-off up to notify.retryMax, then fail', test: () => { let calls = 0; const c = make({ transports: { email: () => { calls++; return { ok: false, error: 'down' }; } } }); const n = c.publish({ title: 'A', severity: 'critical' }).item; const d1 = c.deliveries({ notificationId: n.id, channel: 'email' })[0]; const gap1 = d1.nextAt - d1.at; c.tick(T0 + 10000); const notYet = calls === 1; c.setNow(T0 + 30000); c.tick(T0 + 30000); const d2 = c.deliveries({ notificationId: n.id, channel: 'email', status: 'retrying' })[0]; const gap2 = d2.nextAt - d2.at; c.tick(T0 + 90000); c.tick(T0 + 210000); c.tick(T0 + 1000000); const ds = c.deliveries({ notificationId: n.id, channel: 'email' }); return notYet && gap1 === 30000 && gap2 === 60000 && calls === 4 && ds[ds.length - 1].status === 'failed' && ds.filter((d) => d.status === 'retried').length === 3; } },
    { id: 'notify.dedupe', title: 'Duplicates inside the dedupe window collapse into one notification with a count; outside it they are new', test: () => { const c = make(); const a = c.publish({ event: 'fault', title: 'Overvoltage', projectId: 'J1', at: T0 }); const b = c.publish({ event: 'fault', title: 'Overvoltage', projectId: 'J1', at: T0 + 20 * MIN }); const other = c.publish({ event: 'fault', title: 'Overvoltage', projectId: 'J2', at: T0 + 20 * MIN }); const later = c.publish({ event: 'fault', title: 'Overvoltage', projectId: 'J1', at: T0 + 61 * MIN }); return b.deduped === true && b.item.id === a.item.id && a.item.count === 2 && !other.deduped && !later.deduped && c.inbox().length === 3; } },
    { id: 'notify.quietHours', title: 'Quiet hours defer non-critical channel deliveries until they end; critical alerts go straight through', test: () => { const sent = []; const c = make({ transports: { sms: (n) => { sent.push(n.title); return { ok: true }; } } }); c.store.set('notify.centre', undefined); const night = Date.UTC(2026, 2, 10, 22, 30); const quiet = c.quiet(night) && !c.quiet(T0); c.addRule({ event: 'fault', severity: 'warning', channel: 'sms' }); c.policies = { get: (id) => ({ 'notify.channels': 'in-app,sms', 'notify.digest': 'off' }[id] ?? DEFAULTS[id]), backoff: (a) => 30 * 2 ** (a - 1) }; const w = c.publish({ event: 'fault', title: 'Warn', severity: 'warning', at: night }).item; const cr = c.publish({ event: 'fault', title: 'Crit', severity: 'critical', at: night }).item; c.acknowledge(cr.id, { by: 'x', at: night }); const deferredStatus = c.deliveries({ notificationId: w.id, channel: 'sms' })[0].status; const ends = c.quietEndsAt(night); c.tick(ends - 1000); const still = sent.join() === 'Crit'; c.tick(ends); return quiet && w.quietDeferred && !cr.quietDeferred && deferredStatus === 'deferred' && new Date(ends).getUTCHours() === 7 && still && sent.join() === 'Crit,Warn'; } },
    { id: 'notify.digest', title: 'Hourly, daily and weekly digests batch channel deliveries and flush one digest per window on tick', test: () => { const mails = []; const c = make({ transports: { email: (n) => { mails.push(n); return { ok: true }; } } }); c.store.set('notify.centre', undefined); for (const sched of ['hourly', 'daily', 'weekly']) { c.policies = { get: (id) => ({ 'notify.digest': sched, 'notify.channels': 'in-app,email' }[id] ?? DEFAULTS[id]), backoff: () => 30 }; c.publish({ event: 'x', title: `${sched} one`, severity: 'warning', at: T0 }); c.publish({ event: 'y', title: `${sched} two`, severity: 'warning', at: T0 + MIN }); } const q = c.digestQueue(); const ends = [...new Set(q.map((x) => x.windowEnd))]; const hourly = ends.includes(Date.UTC(2026, 2, 10, 11)); const daily = ends.includes(Date.UTC(2026, 2, 11)); const weekly = ends.includes(Date.UTC(2026, 2, 16)); const before = mails.length === 0; const r1 = c.tick(Date.UTC(2026, 2, 10, 11)); const r2 = c.tick(Date.UTC(2026, 2, 16)); return hourly && daily && weekly && before && r1.digests.length === 1 && /Hourly digest – 2/.test(r1.digests[0].title) && r2.digests.length === 2 && mails.length === 3 && mails[0].text.includes('• [warning] hourly one') && c.digestQueue().length === 0; } },
    { id: 'notify.projectRules', title: 'Project-specific rules add channels only for notifications that belong to a project (or one project), and can mute an event', test: () => { const sms = []; const c = make({ transports: { email: () => ({ ok: true }), sms: (n) => { sms.push(n.projectId); return { ok: true }; } } }); c.store.set('notify.centre', undefined); c.policies = { get: (id) => ({ 'notify.channels': 'in-app,email,sms', 'notify.digest': 'off' }[id] ?? DEFAULTS[id]), backoff: () => 30 }; c.addRule({ event: 'fault.*', severity: 'warning', channel: 'sms', project_only: true }); c.addRule({ event: 'noise', channel: 'email', mute: true }); c.addRule({ event: 'export', channel: 'sms', project: 'J9' }); const a = c.publish({ event: 'fault.grid', severity: 'warning', title: 'A', projectId: 'J1' }).item; const b = c.publish({ event: 'fault.grid', severity: 'warning', title: 'B' }).item; const m = c.publish({ event: 'noise', title: 'N' }); const e1 = c.publish({ event: 'export', severity: 'info', title: 'E', projectId: 'J9' }).item; const e2 = c.publish({ event: 'export', severity: 'info', title: 'E', projectId: 'J8' }).item; return a.channels.includes('sms') && !b.channels.includes('sms') && m.muted && m.item.status === 'muted' && c.inbox().length === 4 && e1.channels.includes('sms') && !e2.channels.includes('sms') && sms.join() === 'J1,J9'; } },
    { id: 'notify.severityRouting', title: 'Severity decides channels: info stays in-app, warning adds email, critical uses every enabled channel and needs acknowledgement', test: () => { const c = make({ transports: { email: () => ({ ok: true }), sms: () => ({ ok: true }), push: () => ({ ok: true }) } }); c.store.set('notify.centre', undefined); c.policies = { get: (id) => ({ 'notify.channels': 'in-app,email,sms,push', 'notify.digest': 'off' }[id] ?? DEFAULTS[id]), backoff: () => 30 }; const i = c.publish({ severity: 'info', title: 'i' }).item; const w = c.publish({ severity: 'warning', title: 'w' }).item; const k = c.publish({ severity: 'critical', title: 'k' }).item; const bad = c.publish({ severity: 'bogus', title: 'b' }).item; return i.channels.join() === 'in-app' && w.channels.join() === 'in-app,email' && k.channels.join() === 'in-app,email,sms,push' && k.requiresAck && !w.requiresAck && bad.severity === 'info'; } },
    { id: 'notify.acknowledge', title: 'Critical alerts track acknowledgement: who, when, minutes to acknowledge; pending list shows the wait', test: () => { const c = make(); const k = c.publish({ severity: 'critical', title: 'Fire alarm', at: T0 }).item; const p = c.pendingAcks(T0 + 12 * MIN); const r = c.acknowledge(k.id, { by: 'ava', at: T0 + 12 * MIN, note: 'on my way' }); const again = c.acknowledge(k.id, { by: 'ava' }); const i = c.item(k.id); return p.length === 1 && p[0].waitingMinutes === 12 && r.ok && r.minutes === 12 && again.already && i.acks[0].note === 'on my way' && i.readBy.ava === T0 + 12 * MIN && c.pendingAcks().length === 0; } },
    { id: 'notify.escalation', title: 'Unacknowledged critical alerts escalate to the on-call person after notify.escalateAfterMinutes and generate an escalation alert', test: () => { const c = make(); c.setOnCall({ person: 'Ava', backup: 'Ben' }); const k = c.publish({ severity: 'critical', title: 'Grid fault', at: T0 }).item; const r0 = c.tick(T0 + 29 * MIN); const r1 = c.tick(T0 + 31 * MIN); const i = c.item(k.id); const esc = c.inbox().find((x) => x.event === 'escalation'); return r0.escalated.length === 0 && r1.escalated.length === 1 && r1.escalated[0].to === 'Ava' && i.escalation.level === 1 && esc && /Escalation 1/.test(esc.title) && esc.data.to === 'Ava' && c.escalations().length === 1; } },
    { id: 'notify.oncallSchedule', title: 'The on-call register (or default contact) names who is on call at a given time, with their backup', test: () => { const c = make(); c.setOnCall({ person: 'Dee', backup: 'Eli' }); c.setOnCall({ person: 'Ava', backup: 'Ben', from: '2026-03-09T00:00:00Z', to: '2026-03-12T00:00:00Z' }); c.setOnCall({ person: 'Cy', backup: 'Dee', from: '2026-03-12T00:00:01Z', to: '2026-03-15T00:00:00Z' }); const a = c.onCall(T0); const b = c.onCall(Date.UTC(2026, 2, 13)); const d = c.onCall(Date.UTC(2026, 2, 20)); return a.person === 'Ava' && a.backup === 'Ben' && b.person === 'Cy' && d.person === 'Dee' && d.row === null; } },
    { id: 'notify.backupEscalation', title: 'A second escalation interval without acknowledgement goes to the backup contact; acknowledging stops the chain', test: () => { const c = make(); c.setOnCall({ person: 'Ava', backup: 'Ben' }); const k = c.publish({ severity: 'critical', title: 'Battery over-temperature', at: T0 }).item; const k2 = c.publish({ severity: 'critical', title: 'Other', at: T0, dedupeKey: 'other' }).item; c.tick(T0 + 31 * MIN); c.acknowledge(k2.id, { by: 'Ava', at: T0 + 32 * MIN }); const r2 = c.tick(T0 + 62 * MIN); const r3 = c.tick(T0 + 95 * MIN); const i = c.item(k.id); const none = make(); none.publish({ severity: 'critical', title: 'Nobody', at: T0 }); const u = none.tick(T0 + 31 * MIN); return r2.escalated.length === 1 && r2.escalated[0].to === 'Ben' && r2.escalated[0].role === 'backup' && r3.escalated.length === 0 && i.escalation.level === 2 && c.item(k2.id).escalation.level === 1 && u.escalated[0].to === null && none.item('N1').escalation.unreachable === true; } },
    { id: 'notify.suppressionWindow', title: 'Alert suppression windows hold notifications (not critical ones) and record why; outside the window they deliver', test: () => { const c = make(); c.addSuppression({ from: '2026-03-10T09:00:00Z', to: '2026-03-10T12:00:00Z', reason: 'Commissioning tests' }); const a = c.publish({ title: 'Noise', severity: 'warning', at: T0 }); const k = c.publish({ title: 'Real', severity: 'critical', at: T0 }); const later = c.publish({ title: 'Noise', severity: 'warning', at: T0 + 3 * 3600000 }); return a.suppressed && a.item.suppressed.kind === 'suppression' && a.item.suppressed.reason === 'Commissioning tests' && !k.suppressed && !later.suppressed && c.inbox().length === 2 && c.inbox({ includeSuppressed: true }).length === 3 && c.summary().suppressed === 1; } },
    { id: 'notify.maintenanceSilence', title: 'Planned maintenance windows silence every severity, scoped to one project when a scope is given', test: () => { const c = make(); c.addSuppression({ from: '2026-03-10T08:00:00Z', to: '2026-03-10T18:00:00Z', reason: 'Planned maintenance – inverter firmware', scope: 'J1' }); const a = c.publish({ title: 'Inverter offline', severity: 'critical', projectId: 'J1', at: T0 }); const b = c.publish({ title: 'Inverter offline', severity: 'critical', projectId: 'J2', at: T0 }); return a.suppressed && a.item.suppressed.kind === 'maintenance' && !b.suppressed && b.item.status === 'delivered'; } },
    { id: 'notify.templates', title: 'Templates render {{placeholders}} with date, number and currency formatting; organisation templates override built-ins; missing values are reported', test: () => { const c = make(); const r = c.render('invoice_due', { invoice: 'INV-7', amount: 1234.5, due: '2026-04-01T00:00:00Z' }); const m = c.render('alert', { title: 'Low yield', severity: 'warning' }); const s = c.setTemplate({ name: 'alert', locale: 'en', text: 'Custom {{title}}', subject: 'S' }); const o = c.render('alert', { title: 'X', severity: 'info', project: 'P', detail: 'd', kwh: 3 }); const bad = c.setTemplate({ name: 'x', locale: 'xx', text: 'y' }); return r.ok && /INV-7/.test(r.text) && /\$1,234\.50/.test(r.text) && /2026/.test(r.text) && m.missing.join() === 'project,detail,kwh' && s.ok && o.text === 'Custom X' && !bad.ok && c.templates().length === BUILTIN_TEMPLATES.length + 1; } },
    { id: 'notify.localisation', title: 'Templates exist in en, es, de and fr; dates and numbers format per locale through core/i18n; a missing locale falls back to English', test: () => { const c = make(); const vars = { customer: 'Ana', title: 'Instalación', starts: '2026-04-01T09:00:00Z', address: '1 Sun St' }; const es = c.render('appointment_reminder', vars, { locale: 'es' }); const de = c.render('alert', { title: 'T', severity: 'info', project: 'P', detail: 'd', kwh: 1234.5 }, { locale: 'de' }); const fr = c.render('alert', { title: 'T', severity: 'info', project: 'P', detail: 'd', kwh: 1234.5 }, { locale: 'fr' }); const ja = c.render('appointment_reminder', vars, { locale: 'ja' }); const all = TEMPLATE_LOCALES.every((l) => LOCALES.some((x) => x.id === l) && c.template('appointment_reminder', l).locale === l); return all && /Hola Ana/.test(es.text) && !es.fallback && /1\.234,5/.test(de.text) && /1\s?234,5/.test(fr.text) && ja.fallback && ja.locale === 'en' && c.render('digest', { count: 2, since: T0 }, { locale: 'de' }).text.includes(i18nT('status.pending', {}, 'en')) && c.render('digest', { count: 2, since: T0 }, { locale: 'de' }).fallback; } },
    { id: 'notify.preview', title: 'Preview renders a template for a channel with character count, SMS segments and warnings, and can publish the result', test: () => { const c = make(); const p = c.preview('appointment_reminder', { customer: 'Sam', title: 'Site survey', starts: '2026-04-01T09:00:00Z', address: '12 Long Road, Penrith NSW 2750' }, { locale: 'en', channel: 'sms' }); const long = c.preview('appointment_reminder', { customer: 'S'.repeat(400), title: 't', starts: T0, address: 'a' }, { channel: 'sms' }); const miss = c.preview('alert', { title: 'A' }, { channel: 'email' }); const pub = c.publishTemplate('alert', { title: 'A', severity: 'warning', project: 'P', detail: 'd', kwh: 2 }, { event: 'yield', severity: 'warning' }); return p.ok && p.sms.segments === 1 && p.sms.encoding === 'GSM-7' && p.chars === p.text.length && long.sms.segments >= 3 && long.warnings.some((w) => /segments/.test(w)) && !miss.ok && miss.warnings[0].startsWith('unfilled') && pub.ok && pub.item.title === '[warning] A' && pub.item.data.template === 'alert'; } },
    { id: 'notify.summary', title: 'The summary counts items, unread, pending acknowledgements, deliveries, retries, digests and escalations', test: () => { const c = make({ transports: { email: () => ({ ok: false, error: 'x' }) } }); c.store.set('notify.centre', undefined); c.publish({ severity: 'critical', title: 'k' }); c.publish({ severity: 'warning', title: 'w' }); const s = c.summary(); return s.items === 2 && s.unread === 2 && s.pendingAcks === 1 && s.retrying === 1 && s.digestQueued === 1 && s.escalations === 0; } }
];
