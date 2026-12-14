/**
 * Small XML toolkit for SAML: a namespace-aware parser for well-formed
 * documents (elements, attributes, text, CDATA, entities; comments and
 * processing instructions are dropped) and Canonical XML serialisation in
 * Exclusive (xml-exc-c14n) and Inclusive (REC-xml-c14n) modes, which XML
 * Signature verification needs byte-for-byte.
 */
'use strict';

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text) {
    return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, ref) => {
        if (ref[0] === '#') return String.fromCodePoint(ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10));
        if (ref in ENTITIES) return ENTITIES[ref];
        throw new Error(`Unknown entity &${ref};`);
    });
}

function splitName(name) {
    const idx = name.indexOf(':');
    return idx === -1 ? { prefix: '', local: name } : { prefix: name.slice(0, idx), local: name.slice(idx + 1) };
}

class XmlElement {
    constructor(name, parent) {
        Object.assign(this, splitName(name));
        this.type = 'element';
        this.name = name;
        this.parent = parent || null;
        this.attrs = [];
        this.children = [];
        this.nsDecls = {};
    }

    /** Resolves a prefix to its namespace URI by walking the ancestors. */
    lookupNamespace(prefix) {
        if (prefix === 'xml') return XML_NS;
        for (let node = this; node; node = node.parent) if (prefix in node.nsDecls) return node.nsDecls[prefix];
        return prefix === '' ? '' : null;
    }

    get namespace() { return this.lookupNamespace(this.prefix); }
    get elements() { return this.children.filter((c) => c.type === 'element'); }
    get text() { return this.children.map((c) => (c.type === 'text' ? c.value : c.text)).join(''); }

    attr(local, namespace = null) {
        const found = this.attrs.find((a) => a.local === local && (namespace === null ? a.prefix === '' : this.lookupNamespace(a.prefix) === namespace));
        return found ? found.value : null;
    }

    /** Direct children matching a local name and (optionally) namespace. */
    find(local, namespace = null) {
        return this.elements.filter((e) => e.local === local && (namespace === null || e.namespace === namespace));
    }

    first(local, namespace = null) { return this.find(local, namespace)[0] || null; }

    /** Depth-first search of all descendants. */
    all(local, namespace = null) {
        const out = [];
        const walk = (node) => { for (const el of node.elements) { if (el.local === local && (namespace === null || el.namespace === namespace)) out.push(el); walk(el); } };
        walk(this);
        return out;
    }

    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
    }
}

function parse(source) {
    const xml = String(source);
    const root = new XmlElement('#document', null);
    const stack = [root];
    let node = root; let pos = 0;
    const fail = (msg) => { throw new Error(`XML parse error at ${pos}: ${msg}`); };
    while (pos < xml.length) {
        if (xml[pos] !== '<') {
            const end = xml.indexOf('<', pos); const text = xml.slice(pos, end === -1 ? xml.length : end);
            if (node !== root) node.children.push({ type: 'text', value: decodeEntities(text) });
            else if (text.trim()) fail('text outside the root element');
            pos = end === -1 ? xml.length : end;
            continue;
        }
        if (xml.startsWith('<!--', pos)) { const end = xml.indexOf('-->', pos); if (end === -1) fail('unterminated comment'); pos = end + 3; continue; }
        if (xml.startsWith('<![CDATA[', pos)) {
            const end = xml.indexOf(']]>', pos); if (end === -1) fail('unterminated CDATA');
            if (node === root) fail('CDATA outside the root element');
            node.children.push({ type: 'text', value: xml.slice(pos + 9, end) }); pos = end + 3; continue;
        }
        if (xml.startsWith('<?', pos)) { const end = xml.indexOf('?>', pos); if (end === -1) fail('unterminated processing instruction'); pos = end + 2; continue; }
        if (xml.startsWith('<!', pos)) fail('DOCTYPE and declarations are not allowed');
        if (xml.startsWith('</', pos)) {
            const end = xml.indexOf('>', pos); if (end === -1) fail('unterminated end tag');
            const name = xml.slice(pos + 2, end).trim();
            if (node === root || node.name !== name) fail(`mismatched end tag </${name}>`);
            stack.pop(); node = stack[stack.length - 1]; pos = end + 1; continue;
        }
        // Start tag: name, attributes, optional self-close.
        const nameMatch = /^<([A-Za-z_][\w.:-]*)/.exec(xml.slice(pos, pos + 300));
        if (!nameMatch) fail('malformed start tag');
        const el = new XmlElement(nameMatch[1], node === root ? null : node);
        if (node === root && root.children.some((c) => c.type === 'element')) fail('multiple root elements');
        pos += nameMatch[0].length;
        for (;;) {
            const ws = /^\s*/.exec(xml.slice(pos))[0]; pos += ws.length;
            if (xml[pos] === '>') { pos++; break; }
            if (xml.startsWith('/>', pos)) { pos += 2; el.selfClosed = true; break; }
            const attr = /^([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(xml.slice(pos));
            if (!attr) fail('malformed attribute');
            pos += attr[0].length;
            const value = decodeEntities(attr[2] !== undefined ? attr[2] : attr[3]);
            if (attr[1] === 'xmlns') el.nsDecls[''] = value;
            else if (attr[1].startsWith('xmlns:')) el.nsDecls[attr[1].slice(6)] = value;
            else {
                if (el.attrs.some((a) => a.name === attr[1])) fail(`duplicate attribute ${attr[1]}`);
                el.attrs.push({ name: attr[1], ...splitName(attr[1]), value });
            }
        }
        node.children.push(el);
        if (!el.selfClosed) { stack.push(el); node = el; }
    }
    if (node !== root) fail(`unclosed element <${node.name}>`);
    const rootEl = root.children.find((c) => c.type === 'element');
    if (!rootEl) fail('no root element');
    return rootEl;
}

const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escapeAttr = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');

/**
 * Canonicalises `element` and its subtree. `exclusive` selects xml-exc-c14n
 * (only visibly used namespaces are emitted) versus inclusive c14n (every
 * in-scope namespace is emitted at the apex). `inclusivePrefixes` is the
 * exclusive-mode InclusiveNamespaces PrefixList. `exclude` is a node to skip
 * (the enveloped Signature). Comments are never output.
 */
function canonicalize(element, { exclusive = true, inclusivePrefixes = [], exclude = null, withComments: _wc = false } = {}) {
    const out = [];
    const walk = (el, rendered) => {
        if (el === exclude) return;
        const scope = {};
        for (let node = el; node; node = node.parent) for (const [p, uri] of Object.entries(node.nsDecls)) if (!(p in scope)) scope[p] = uri;
        let wanted;
        if (exclusive) {
            wanted = new Set([el.prefix, ...el.attrs.map((a) => a.prefix).filter((p) => p && p !== 'xml'), ...inclusivePrefixes.map((p) => (p === '#default' ? '' : p))]);
        } else {
            wanted = new Set(Object.keys(scope));
        }
        const nsOut = []; const nowRendered = { ...rendered };
        for (const prefix of [...wanted].sort()) {
            const uri = prefix in scope ? scope[prefix] : (prefix === '' ? '' : null);
            if (uri === null) continue;
            const already = prefix in rendered ? rendered[prefix] : '';
            if (uri === already) continue; // same value already rendered by an output ancestor (or empty default)
            nsOut.push(prefix === '' ? ` xmlns="${escapeAttr(uri)}"` : ` xmlns:${prefix}="${escapeAttr(uri)}"`);
            nowRendered[prefix] = uri;
        }
        const attrs = el.attrs.map((a) => ({ ...a, uri: a.prefix ? (a.prefix === 'xml' ? XML_NS : scope[a.prefix] || '') : '' }))
            .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.local < b.local ? -1 : a.local > b.local ? 1 : 0))
            .map((a) => ` ${a.name}="${escapeAttr(a.value)}"`);
        out.push(`<${el.name}${nsOut.join('')}${attrs.join('')}>`);
        for (const child of el.children) {
            if (child.type === 'text') out.push(escapeText(child.value));
            else walk(child, nowRendered);
        }
        out.push(`</${el.name}>`);
    };
    walk(element, {});
    return out.join('');
}

/** Serialises an element verbatim-ish (used to embed generated XML); not canonical. */
function serialize(el) { return canonicalize(el, { exclusive: false }); }

module.exports = { parse, canonicalize, serialize, escapeText, escapeAttr, XmlElement, XML_NS };
