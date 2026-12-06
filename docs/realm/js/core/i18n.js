/**
 * Internationalisation: message catalogues with fallback to English, and
 * Intl-based number/currency/date formatting. The engineering stays
 * jurisdiction-specific (see domain/jurisdictions.js); the chrome is global.
 */
export const MESSAGES = {
    en: {
        'app.title': 'SolarFlow Realm Workstation', 'app.tagline': 'Design, verify and hand over compliant solar + storage systems',
        'nav.dashboard': 'Dashboard', 'nav.character': 'Character', 'nav.crew': 'Crew', 'nav.quests': 'Quests', 'nav.inventory': 'Product vault', 'nav.spellbook': 'Calculators', 'nav.map': 'Map',
        'nav.journal': 'Journal', 'nav.codex': 'Codex', 'nav.achievements': 'Achievements', 'nav.jobs': 'Jobs', 'nav.settings': 'Settings', 'nav.help': 'Help', 'nav.chat': 'Crew chat', 'nav.market': 'Market',
        'nav.reports': 'Reports', 'nav.checklists': 'Checklists', 'nav.commissioning': 'Commissioning', 'nav.labels': 'Labels', 'nav.loads': 'Loads', 'nav.selftest': 'System check',
        'clock.paused': 'Paused', 'clock.day': 'Day {day}', 'credits': 'Credits', 'level': 'Level', 'xp': 'XP',
        'action.save': 'Save', 'action.cancel': 'Cancel', 'action.close': 'Close', 'action.run': 'Run', 'action.export': 'Export', 'action.import': 'Import', 'action.reset': 'Reset', 'action.new': 'New', 'action.delete': 'Delete', 'action.search': 'Search',
        'status.pass': 'Pass', 'status.fail': 'Fail', 'status.pending': 'Pending', 'status.na': 'N/A',
        'toast.saved': 'Saved', 'toast.welcome': 'Welcome back, {name}', 'toast.achievement': 'Achievement unlocked: {title}',
        'window.closeHint': 'Close (Esc)', 'window.minimizeHint': 'Minimise', 'window.maximizeHint': 'Maximise',
        'onboarding.title': 'Welcome to the Realm', 'onboarding.body': 'Press the hotkeys or the hotbar to open windows. Your crew works the jobs you create; every calculation cites the clause it comes from.'
    },
    de: { 'app.title': 'SolarFlow Realm Arbeitsplatz', 'nav.dashboard': 'Übersicht', 'nav.character': 'Charakter', 'nav.crew': 'Team', 'nav.quests': 'Aufgaben', 'nav.inventory': 'Produkttresor', 'nav.spellbook': 'Rechner', 'nav.map': 'Karte', 'nav.journal': 'Journal', 'nav.codex': 'Kodex', 'nav.achievements': 'Erfolge', 'nav.jobs': 'Projekte', 'nav.settings': 'Einstellungen', 'nav.help': 'Hilfe', 'nav.chat': 'Team-Chat', 'nav.market': 'Markt', 'nav.reports': 'Berichte', 'nav.checklists': 'Checklisten', 'nav.commissioning': 'Inbetriebnahme', 'nav.labels': 'Etiketten', 'nav.loads': 'Lasten', 'nav.selftest': 'Systemprüfung', 'clock.paused': 'Pausiert', 'clock.day': 'Tag {day}', 'credits': 'Guthaben', 'level': 'Stufe', 'action.save': 'Speichern', 'action.cancel': 'Abbrechen', 'action.close': 'Schließen', 'action.run': 'Ausführen', 'action.export': 'Exportieren', 'action.import': 'Importieren', 'action.reset': 'Zurücksetzen', 'action.new': 'Neu', 'action.delete': 'Löschen', 'action.search': 'Suchen', 'status.pass': 'Bestanden', 'status.fail': 'Nicht bestanden', 'toast.saved': 'Gespeichert', 'toast.welcome': 'Willkommen zurück, {name}' },
    es: { 'app.title': 'Estación SolarFlow Realm', 'nav.dashboard': 'Panel', 'nav.character': 'Personaje', 'nav.crew': 'Equipo', 'nav.quests': 'Misiones', 'nav.inventory': 'Bóveda de productos', 'nav.spellbook': 'Calculadoras', 'nav.map': 'Mapa', 'nav.journal': 'Diario', 'nav.codex': 'Códice', 'nav.achievements': 'Logros', 'nav.jobs': 'Trabajos', 'nav.settings': 'Ajustes', 'nav.help': 'Ayuda', 'nav.chat': 'Chat del equipo', 'nav.market': 'Mercado', 'nav.reports': 'Informes', 'nav.checklists': 'Listas', 'nav.commissioning': 'Puesta en marcha', 'nav.labels': 'Etiquetas', 'nav.loads': 'Cargas', 'nav.selftest': 'Comprobación', 'clock.paused': 'Pausado', 'clock.day': 'Día {day}', 'credits': 'Créditos', 'level': 'Nivel', 'action.save': 'Guardar', 'action.cancel': 'Cancelar', 'action.close': 'Cerrar', 'action.run': 'Ejecutar', 'action.export': 'Exportar', 'action.import': 'Importar', 'action.reset': 'Restablecer', 'action.new': 'Nuevo', 'action.delete': 'Eliminar', 'action.search': 'Buscar', 'status.pass': 'Aprobado', 'status.fail': 'Fallido', 'toast.saved': 'Guardado', 'toast.welcome': 'Bienvenido de nuevo, {name}' },
    fr: { 'app.title': 'Poste SolarFlow Realm', 'nav.dashboard': 'Tableau de bord', 'nav.character': 'Personnage', 'nav.crew': 'Équipe', 'nav.quests': 'Quêtes', 'nav.inventory': 'Coffre produits', 'nav.spellbook': 'Calculateurs', 'nav.map': 'Carte', 'nav.journal': 'Journal', 'nav.codex': 'Codex', 'nav.achievements': 'Succès', 'nav.jobs': 'Chantiers', 'nav.settings': 'Réglages', 'nav.help': 'Aide', 'nav.chat': 'Chat équipe', 'nav.market': 'Marché', 'nav.reports': 'Rapports', 'nav.checklists': 'Listes', 'nav.commissioning': 'Mise en service', 'nav.labels': 'Étiquettes', 'nav.loads': 'Charges', 'nav.selftest': 'Vérification', 'clock.paused': 'En pause', 'clock.day': 'Jour {day}', 'credits': 'Crédits', 'level': 'Niveau', 'action.save': 'Enregistrer', 'action.cancel': 'Annuler', 'action.close': 'Fermer', 'action.run': 'Lancer', 'action.export': 'Exporter', 'action.import': 'Importer', 'action.reset': 'Réinitialiser', 'action.new': 'Nouveau', 'action.delete': 'Supprimer', 'action.search': 'Rechercher', 'status.pass': 'Conforme', 'status.fail': 'Non conforme', 'toast.saved': 'Enregistré', 'toast.welcome': 'Bon retour, {name}' },
    ja: { 'app.title': 'SolarFlow Realm ワークステーション', 'nav.dashboard': 'ダッシュボード', 'nav.character': 'キャラクター', 'nav.crew': 'クルー', 'nav.quests': 'クエスト', 'nav.inventory': '製品保管庫', 'nav.spellbook': '計算ツール', 'nav.map': 'マップ', 'nav.journal': '日誌', 'nav.codex': '規格集', 'nav.achievements': '実績', 'nav.jobs': '案件', 'nav.settings': '設定', 'nav.help': 'ヘルプ', 'nav.chat': 'クルーチャット', 'nav.market': 'マーケット', 'nav.reports': 'レポート', 'nav.checklists': 'チェックリスト', 'nav.commissioning': '試運転', 'nav.labels': 'ラベル', 'nav.loads': '負荷', 'nav.selftest': 'システム確認', 'clock.paused': '一時停止', 'clock.day': '{day}日目', 'credits': 'クレジット', 'level': 'レベル', 'action.save': '保存', 'action.cancel': 'キャンセル', 'action.close': '閉じる', 'action.run': '実行', 'action.export': '書き出し', 'action.import': '読み込み', 'action.reset': 'リセット', 'action.new': '新規', 'action.delete': '削除', 'action.search': '検索', 'status.pass': '合格', 'status.fail': '不合格', 'toast.saved': '保存しました', 'toast.welcome': 'おかえりなさい、{name}' },
    zh: { 'app.title': 'SolarFlow Realm 工作站', 'nav.dashboard': '仪表板', 'nav.character': '角色', 'nav.crew': '团队', 'nav.quests': '任务', 'nav.inventory': '产品库', 'nav.spellbook': '计算器', 'nav.map': '地图', 'nav.journal': '日志', 'nav.codex': '标准库', 'nav.achievements': '成就', 'nav.jobs': '项目', 'nav.settings': '设置', 'nav.help': '帮助', 'nav.chat': '团队聊天', 'nav.market': '市场', 'nav.reports': '报告', 'nav.checklists': '检查表', 'nav.commissioning': '调试', 'nav.labels': '标签', 'nav.loads': '负荷', 'nav.selftest': '系统检查', 'clock.paused': '已暂停', 'clock.day': '第 {day} 天', 'credits': '积分', 'level': '等级', 'action.save': '保存', 'action.cancel': '取消', 'action.close': '关闭', 'action.run': '运行', 'action.export': '导出', 'action.import': '导入', 'action.reset': '重置', 'action.new': '新建', 'action.delete': '删除', 'action.search': '搜索', 'status.pass': '通过', 'status.fail': '未通过', 'toast.saved': '已保存', 'toast.welcome': '欢迎回来，{name}' }
};

export const LOCALES = [
    { id: 'en', label: 'English', currency: 'AUD' }, { id: 'de', label: 'Deutsch', currency: 'EUR' }, { id: 'es', label: 'Español', currency: 'EUR' },
    { id: 'fr', label: 'Français', currency: 'EUR' }, { id: 'ja', label: '日本語', currency: 'JPY' }, { id: 'zh', label: '中文', currency: 'CNY' }
];

let current = 'en';
const listeners = new Set();

export function locale() { return current; }
export function setLocale(id) {
    if (!MESSAGES[id]) return false;
    current = id;
    for (const fn of listeners) { try { fn(id); } catch (e) { /* ignore */ } }
    return true;
}
export function onLocaleChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function interpolate(template, vars = {}) {
    return String(template).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
}

/* Missing-key tracking (programme item 796): every lookup that fell back to English or to the key itself is counted per locale. */
const missing = new Map(); // `${locale}\u0001${key}` → { locale, key, count, fallback }
export function t(key, vars = {}, loc = current) {
    const own = MESSAGES[loc] && MESSAGES[loc][key];
    const template = own ?? MESSAGES.en[key] ?? key;
    if (own === undefined) { const id = `${loc}\u0001${key}`; const rec = missing.get(id) || { locale: loc, key, count: 0, fallback: MESSAGES.en[key] !== undefined ? 'en' : 'key' }; rec.count++; missing.set(id, rec); }
    return interpolate(template, vars);
}

export function coverage(loc) {
    const base = Object.keys(MESSAGES.en).length;
    const have = Object.keys(MESSAGES[loc] || {}).filter((k) => k in MESSAGES.en).length;
    return Math.round((have / base) * 100);
}

const intlLocale = (loc) => ({ en: 'en-AU', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ja: 'ja-JP', zh: 'zh-CN' }[loc] || 'en-AU');
export function formatNumber(value, { decimals = 0, loc = current } = {}) {
    if (!Number.isFinite(Number(value))) return '–';
    return new Intl.NumberFormat(intlLocale(loc), { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(Number(value));
}
export function formatCurrency(value, { currency = 'AUD', loc = current, decimals = 0 } = {}) {
    if (!Number.isFinite(Number(value))) return '–';
    return new Intl.NumberFormat(intlLocale(loc), { style: 'currency', currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(Number(value));
}
export function formatDate(value, { loc = current, withTime = false } = {}) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '–';
    return new Intl.DateTimeFormat(intlLocale(loc), withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }).format(d);
}
export function relativeTime(fromMs, toMs = Date.now()) {
    const diff = Math.round((fromMs - toMs) / 1000);
    const abs = Math.abs(diff);
    const unit = abs < 60 ? 'second' : abs < 3600 ? 'minute' : abs < 86400 ? 'hour' : 'day';
    const div = { second: 1, minute: 60, hour: 3600, day: 86400 }[unit];
    return new Intl.RelativeTimeFormat(intlLocale(current), { numeric: 'auto' }).format(Math.round(diff / div), unit);
}

/* ---------- string management, regions, measurements and direction (796–799) ---------- */
/** Missing-key report: which keys each locale lacks, how often they were asked for, and what they fell back to. */
export function missingKeys({ locale: loc = null, clear = false } = {}) { const rows = [...missing.values()].filter((r) => !loc || r.locale === loc).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)); if (clear) missing.clear(); return rows; }
export function missingReport() { const byLocale = {}; for (const r of missing.values()) { const b = byLocale[r.locale] = byLocale[r.locale] || { locale: r.locale, keys: 0, lookups: 0, untranslated: 0, unknown: 0 }; b.keys++; b.lookups += r.count; if (r.fallback === 'en') b.untranslated++; else b.unknown++; } return { locales: Object.values(byLocale).sort((a, b) => b.keys - a.keys), total: missing.size, generatedAt: new Date().toISOString() }; }
/** Add or override strings at runtime (a translator's catalogue, an organisation's wording). Returns how many keys changed. */
export function addMessages(loc, map) { if (!loc || !map || typeof map !== 'object') return 0; MESSAGES[loc] = MESSAGES[loc] || {}; let n = 0; for (const [k, v] of Object.entries(map)) { if (typeof v !== 'string') continue; if (MESSAGES[loc][k] !== v) n++; MESSAGES[loc][k] = v; for (const id of [...missing.keys()]) if (id === `${loc}\u0001${k}`) missing.delete(id); } return n; }
/** Register a whole locale (strings plus direction and currency). Added locales are listed by allLocales(); LOCALES keeps the shipped six. */
export const EXTRA_LOCALES = [];
export const RTL_LOCALES = ['ar', 'he', 'fa', 'ur', 'ps', 'yi'];
export function addLocale(id, { label = id, currency = 'AUD', messages = {}, rtl = RTL_LOCALES.includes(id), intl = id } = {}) { if (!id) return null; addMessages(id, messages); const rec = { id, label, currency, rtl, intl }; const i = EXTRA_LOCALES.findIndex((l) => l.id === id); if (i >= 0) EXTRA_LOCALES[i] = rec; else EXTRA_LOCALES.push(rec); return rec; }
export function allLocales() { return [...LOCALES, ...EXTRA_LOCALES]; }
/** Export a locale's catalogue as the English keys with that locale's values (blank where missing) – the file a translator works on. */
export function exportCatalogue(loc) { return JSON.stringify({ locale: loc, coverage: coverage(loc), strings: Object.fromEntries(Object.keys(MESSAGES.en).map((k) => [k, (MESSAGES[loc] || {})[k] ?? ''])) }, null, 2); }
export function importCatalogue(json) { const d = typeof json === 'string' ? JSON.parse(json) : json; if (!d || !d.locale || !d.strings) throw new Error('not a catalogue'); const filled = Object.fromEntries(Object.entries(d.strings).filter(([, v]) => typeof v === 'string' && v.trim() !== '')); return { locale: d.locale, added: addMessages(d.locale, filled), coverage: coverage(d.locale) }; }
/** Text direction for a locale and the attributes a document needs (dir on <html>, data-dir on body for CSS hooks). */
export function direction(loc = current) { return RTL_LOCALES.includes(String(loc).split('-')[0]) || EXTRA_LOCALES.some((l) => l.id === loc && l.rtl) ? 'rtl' : 'ltr'; }
export function applyDirection(doc, loc = current) { const dir = direction(loc); if (doc && doc.documentElement) { doc.documentElement.setAttribute('dir', dir); doc.documentElement.setAttribute('lang', loc); if (doc.body) doc.body.dataset.dir = dir; } return dir; }
/** Regional number formatting (797): the organisation's `profile.numberFormat` region wins over the UI locale. */
export const NUMBER_REGIONS = ['en-AU', 'en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'ja-JP', 'zh-CN', 'en-IN'];
export function formatNumberRegion(value, { region = 'en-AU', decimals = 0, style = 'decimal', currency = 'AUD', unit = null } = {}) { if (!Number.isFinite(Number(value))) return '–'; const opts = { minimumFractionDigits: decimals, maximumFractionDigits: decimals }; if (style === 'currency') Object.assign(opts, { style, currency }); else if (style === 'percent') Object.assign(opts, { style }); else if (style === 'unit' && unit) Object.assign(opts, { style, unit, unitDisplay: 'short' }); try { return new Intl.NumberFormat(region, opts).format(Number(value)); } catch { return new Intl.NumberFormat('en-AU', opts).format(Number(value)); } }
/** Measurement preferences (798): engineering stays metric; the display converts. Returns { value, unit, text }. */
export const MEASURES = { m: { imperial: ['ft', 3.28084], metric: ['m', 1] }, mm: { imperial: ['in', 1 / 25.4], metric: ['mm', 1] }, m2: { imperial: ['ft²', 10.7639], metric: ['m²', 1] }, kg: { imperial: ['lb', 2.20462], metric: ['kg', 1] }, c: { imperial: ['°F', null], metric: ['°C', 1] }, kmh: { imperial: ['mph', 0.621371], metric: ['km/h', 1] }, l: { imperial: ['gal', 0.264172], metric: ['L', 1] } };
export function formatMeasure(value, unit, { system = 'metric', region = 'en-AU', decimals = null } = {}) { const def = MEASURES[unit]; if (!def || !Number.isFinite(Number(value))) return { value: Number(value), unit, text: `${value} ${unit}` }; const [label, factor] = def[system === 'imperial' ? 'imperial' : 'metric']; const v = unit === 'c' && system === 'imperial' ? Number(value) * 9 / 5 + 32 : Number(value) * factor; const d = decimals ?? (Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2); return { value: Math.round(v * 10 ** d) / 10 ** d, unit: label, text: `${formatNumberRegion(v, { region, decimals: d })} ${label}`, system }; }

export const FEATURES = [
    { id: 'core.i18n.translate', title: 'Message lookup with interpolation', test: () => t('clock.day', { day: 3 }) === 'Day 3' && t('missing.key') === 'missing.key' },
    { id: 'core.i18n.missingKeys', title: 'Missing-key report counts fallbacks per locale and clears when a translation is added', test: () => { const prev = locale(); missingKeys({ clear: true }); setLocale('fr'); t('onboarding.title'); t('onboarding.title'); t('nope.key'); setLocale(prev); const rows = missingKeys({ locale: 'fr' }); const rep = missingReport(); const n = addMessages('fr', { 'onboarding.title': 'Bienvenue dans le Royaume' }); const after = missingKeys({ locale: 'fr' }); const fixed = t('onboarding.title', {}, 'fr'); return rows.length === 2 && rows[0].key === 'onboarding.title' && rows[0].count === 2 && rows[0].fallback === 'en' && rows[1].fallback === 'key' && rep.locales.find((l) => l.locale === 'fr').untranslated === 1 && n === 1 && after.length === 1 && fixed === 'Bienvenue dans le Royaume'; } },
    { id: 'core.i18n.catalogue', title: 'Catalogues export with blanks for a translator and import back, raising coverage; runtime locales register with direction', test: () => { const cat = JSON.parse(exportCatalogue('es')); const before = coverage('es'); const r = importCatalogue({ locale: 'es', strings: { 'window.closeHint': 'Cerrar (Esc)', 'window.minimizeHint': '' } }); const ar = addLocale('ar', { label: 'العربية', messages: { 'nav.jobs': 'الوظائف' } }); const ok = setLocale('ar'); const dir = direction(); const txt = t('nav.jobs'); const fb = t('nav.crew'); setLocale('en'); return cat.strings['nav.crew'] === 'Equipo' && cat.strings['window.closeHint'] === '' && r.added === 1 && coverage('es') > before && ar.rtl && ok && dir === 'rtl' && txt === 'الوظائف' && fb === 'Crew' && allLocales().length === LOCALES.length + 1 && direction('en') === 'ltr'; } },
    { id: 'core.i18n.regionNumbers', title: 'Regional number formatting follows the organisation region, with currency, percent and unit styles', test: () => { const au = formatNumberRegion(1234567.891, { region: 'en-AU', decimals: 1 }); const de = formatNumberRegion(1234567.891, { region: 'de-DE', decimals: 1 }); const usd = formatNumberRegion(99.5, { region: 'en-US', style: 'currency', currency: 'USD', decimals: 2 }); const pct = formatNumberRegion(0.256, { region: 'en-GB', style: 'percent', decimals: 1 }); return au === '1,234,567.9' && de === '1.234.567,9' && usd === '$99.50' && pct === '25.6%' && formatNumberRegion('x') === '–' && NUMBER_REGIONS.includes('en-IN'); } },
    { id: 'core.i18n.measures', title: 'Measurements convert for display (metres, mm, m², kg, °C) by the units policy while the stored value stays metric', test: () => { const m = formatMeasure(3.5, 'm', { system: 'imperial' }); const c = formatMeasure(25, 'c', { system: 'imperial' }); const k = formatMeasure(2.5, 'kg'); const a = formatMeasure(40, 'm2', { system: 'imperial' }); const mm = formatMeasure(25.4, 'mm', { system: 'imperial' }); return m.unit === 'ft' && m.value === 11.5 && m.text === '11.5 ft' && c.value === 77 && c.unit === '°F' && k.text === '2.50 kg' && a.value === 431 && mm.value === 1 && formatMeasure(1, 'zz').text === '1 zz'; } },
    { id: 'core.i18n.locales', title: 'Six locales with English fallback', test: () => { const prev = locale(); setLocale('de'); const ok = t('nav.crew') === 'Team' && t('onboarding.title') === 'Welcome to the Realm'; setLocale(prev); return ok && LOCALES.length === 6 && !setLocale('xx'); } },
    { id: 'core.i18n.coverage', title: 'Translation coverage metric', test: () => coverage('en') === 100 && coverage('fr') > 40 && coverage('fr') < 100 },
    { id: 'core.i18n.number', title: 'Locale-aware number formatting', test: () => formatNumber(1234567.891, { decimals: 1 }) === '1,234,567.9' && formatNumber(1234.5, { loc: 'de' }).includes('1.23') },
    { id: 'core.i18n.currency', title: 'Currency formatting', test: () => formatCurrency(1500).startsWith('$') && formatCurrency(1500, { currency: 'EUR', loc: 'de' }).includes('€') },
    { id: 'core.i18n.date', title: 'Date formatting', test: () => /2026/.test(formatDate('2026-03-01')) && formatDate('bad') === '–' },
    { id: 'core.i18n.relative', title: 'Relative time ("in 2 hours")', test: () => /hour|2/.test(relativeTime(Date.now() + 7200000)) },
    { id: 'core.i18n.listeners', title: 'Locale change notifications', test: () => { let n = 0; const off = onLocaleChange(() => n++); const prev = locale(); setLocale('es'); setLocale(prev); off(); return n === 2; } }
];
