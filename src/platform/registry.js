/**
 * Route registry for the versioned public API (/api/v1).
 *
 * Every route is declared once (method, path, scopes, params, body and
 * response schemas) and that single declaration drives: the Express binding,
 * the generated OpenAPI 3 document (801), the interactive docs page (802),
 * the deprecation/sunset headers (803–805) and the generated SDKs (849, 850).
 */
'use strict';

const { ApiError, asyncRoute } = require('./errors');

const API_VERSION = 'v1';
const BASE_PATH = `/api/${API_VERSION}`;

const ERROR_SCHEMA = {
    type: 'object', required: ['error'],
    properties: { error: { type: 'object', required: ['code', 'message', 'requestId'], properties: { code: { type: 'string' }, message: { type: 'string' }, details: { nullable: true }, requestId: { type: 'string', nullable: true } } } }
};

class RouteRegistry {
    constructor({ title = 'SolarFlow API', version = '1.0.0', basePath = BASE_PATH, description = '' } = {}) {
        this.title = title; this.version = version; this.basePath = basePath; this.description = description;
        this.routes = []; this.schemas = { Error: ERROR_SCHEMA }; this.deprecations = [];
    }

    schema(name, schema) { this.schemas[name] = schema; return { $ref: `#/components/schemas/${name}` }; }

    /** Declare a route. `path` is Express style (`/projects/:id`); `handler(req, res)` may be async. */
    add(route) {
        if (!route.id || !route.method || !route.path || typeof route.handler !== 'function') throw new Error(`Incomplete route declaration: ${JSON.stringify({ id: route.id, method: route.method, path: route.path })}`);
        if (this.routes.some((r) => r.id === route.id)) throw new Error(`Duplicate route id ${route.id}`);
        const r = { tags: ['General'], scopes: [], params: {}, query: {}, body: null, responses: { 200: { description: 'OK' } }, auth: true, version: API_VERSION, ...route, method: route.method.toLowerCase() };
        this.routes.push(r);
        return r;
    }

    get(id) { return this.routes.find((r) => r.id === id) || null; }

    /** Deprecation table entry: `sunsetAt` defaults to deprecatedAt + the notice-period policy. */
    deprecate({ routeId, deprecatedAt, sunsetAt = null, successor = null, reason = '' }) {
        if (!this.get(routeId)) throw new Error(`Cannot deprecate unknown route ${routeId}`);
        this.deprecations = this.deprecations.filter((d) => d.routeId !== routeId);
        this.deprecations.push({ routeId, deprecatedAt: new Date(deprecatedAt).toISOString(), sunsetAt: sunsetAt ? new Date(sunsetAt).toISOString() : null, successor, reason });
    }

    deprecationFor(routeId, noticeDays = 180) {
        const d = this.deprecations.find((x) => x.routeId === routeId);
        if (!d) return null;
        const sunsetAt = d.sunsetAt || new Date(new Date(d.deprecatedAt).getTime() + noticeDays * 86400000).toISOString();
        const successorRoute = d.successor && this.get(d.successor);
        return { ...d, sunsetAt, noticeDays, successorPath: successorRoute ? this.basePath + successorRoute.path : d.successor };
    }

    /** Express path (`/a/:id`) → OpenAPI path (`/a/{id}`). */
    static openapiPath(p) { return p.replace(/:([A-Za-z0-9_]+)/g, '{$1}'); }

    fullPath(route) { return this.basePath + route.path; }

    /** Bind every registered route onto an Express router, wrapping handlers with the given middleware factory. */
    bind(router, { middlewareFor = () => [], policy = () => ({ deprecationNoticeDays: 180 }) } = {}) {
        for (const route of this.routes) {
            const stack = [...middlewareFor(route)];
            stack.push((req, res, next) => {
                const dep = this.deprecationFor(route.id, policy().deprecationNoticeDays);
                if (!dep) return next();
                res.setHeader('Deprecation', `@${Math.floor(new Date(dep.deprecatedAt).getTime() / 1000)}`);
                res.setHeader('Sunset', new Date(dep.sunsetAt).toUTCString());
                if (dep.successorPath) res.setHeader('Link', `<${dep.successorPath}>; rel="successor-version"`);
                if (Date.now() >= new Date(dep.sunsetAt).getTime()) return next(new ApiError(410, 'sunset', `${route.method.toUpperCase()} ${this.fullPath(route)} was retired on ${dep.sunsetAt}`, { successor: dep.successorPath, reason: dep.reason }));
                next();
            });
            stack.push(asyncRoute(route.handler));
            router[route.method](route.path, ...stack);
        }
    }

    toOpenApi({ serverUrl = this.basePath, noticeDays = 180 } = {}) {
        const paths = {};
        for (const r of this.routes) {
            const p = RouteRegistry.openapiPath(r.path);
            paths[p] = paths[p] || {};
            const parameters = [
                ...Object.entries(r.params).map(([name, s]) => ({ name, in: 'path', required: true, schema: schemaOf(s), description: s.description })),
                ...Object.entries(r.query).map(([name, s]) => ({ name, in: 'query', required: Boolean(s.required), schema: schemaOf(s), description: s.description }))
            ];
            const dep = this.deprecationFor(r.id, noticeDays);
            const op = { operationId: r.id, summary: r.summary || r.id, description: r.description, tags: r.tags, parameters, responses: {} };
            if (r.body) op.requestBody = { required: true, content: { 'application/json': { schema: r.body } } };
            for (const [code, spec] of Object.entries(r.responses)) op.responses[code] = { description: spec.description || 'Response', content: spec.schema ? { 'application/json': { schema: spec.schema } } : undefined, headers: spec.headers };
            for (const code of [400, 401, 403, 404, 429]) if (!op.responses[code]) op.responses[code] = { description: ({ 400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 429: 'Rate limited' })[code], content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
            if (r.auth) { op.security = [{ bearerAuth: r.scopes }]; op['x-scopes'] = r.scopes; }
            if (dep) { op.deprecated = true; op['x-sunset'] = dep.sunsetAt; op['x-successor'] = dep.successorPath; }
            if (r.idempotent) op['x-idempotency-key'] = true;
            paths[p][r.method] = op;
        }
        const scopes = {}; for (const r of this.routes) for (const s of r.scopes) scopes[s] = scopes[s] || `Access to ${s.split(':')[0]} (${s.split(':')[1] || 'all'})`;
        return {
            openapi: '3.0.3',
            info: { title: this.title, version: this.version, description: this.description || 'Versioned public API. Errors use one envelope: { error: { code, message, details, requestId } }.' },
            servers: [{ url: serverUrl }],
            tags: [...new Set(this.routes.flatMap((r) => r.tags))].map((name) => ({ name })),
            paths,
            components: { schemas: this.schemas, securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: `Integration token (sf_…) or user JWT. Scopes: ${Object.keys(scopes).join(', ')}` } } },
            'x-deprecations': this.deprecations.map((d) => this.deprecationFor(d.routeId, noticeDays))
        };
    }
}

function schemaOf(s) { const { description, required, ...rest } = s || {}; void description; void required; return Object.keys(rest).length ? rest : { type: 'string' }; }

/** Self-contained interactive docs page: reads the OpenAPI document and lets the viewer try requests with a bearer token. */
function docsHtml({ specUrl, title }) {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} docs</title>
<style>
:root{--bg:#0f1419;--fg:#e6edf3;--muted:#8b949e;--card:#161b22;--line:#30363d;--get:#2ea043;--post:#1f6feb;--patch:#9e6a03;--put:#8957e5;--delete:#da3633;--accent:#58a6ff}
@media(prefers-color-scheme:light){:root{--bg:#ffffff;--fg:#1f2328;--muted:#656d76;--card:#f6f8fa;--line:#d0d7de}}
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}header{padding:16px;border-bottom:1px solid var(--line);display:flex;gap:16px;align-items:center;flex-wrap:wrap}
main{max-width:1100px;margin:0 auto;padding:16px}h1{font-size:20px;margin:0}h2{font-size:16px;margin:24px 0 8px}.op{border:1px solid var(--line);border-radius:6px;margin:8px 0;background:var(--card)}
.op summary{cursor:pointer;padding:8px 12px;display:flex;gap:10px;align-items:center;list-style:none}.m{font-weight:700;color:#fff;padding:2px 8px;border-radius:4px;min-width:52px;text-align:center;font-size:12px}
.m.get{background:var(--get)}.m.post{background:var(--post)}.m.patch{background:var(--patch)}.m.put{background:var(--put)}.m.delete{background:var(--delete)}
.path{font-family:ui-monospace,monospace}.dep{color:var(--delete);font-size:12px}.body{padding:8px 12px;border-top:1px solid var(--line)}code,pre{font-family:ui-monospace,monospace;font-size:12px}
pre{background:var(--bg);border:1px solid var(--line);padding:8px;border-radius:4px;overflow:auto;max-height:320px}input,textarea{width:100%;box-sizing:border-box;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:4px;padding:6px;font:inherit}
button{background:var(--accent);color:#fff;border:0;border-radius:4px;padding:6px 12px;cursor:pointer}.muted{color:var(--muted)}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:4px 6px;border-bottom:1px solid var(--line);vertical-align:top}
</style></head><body>
<header><h1 id="title">${escapeHtml(title)}</h1><span class="muted" id="version"></span><label style="flex:1;min-width:240px">Bearer token <input id="token" placeholder="sf_… or JWT (kept in this tab only)"></label><a href="${escapeHtml(specUrl)}" class="muted">openapi.json</a></header>
<main id="main"><p class="muted">Loading ${escapeHtml(specUrl)}…</p></main>
<script>
(async function(){
  const specUrl=${JSON.stringify(specUrl)};
  const res=await fetch(specUrl);const spec=await res.json();
  const main=document.getElementById('main');document.getElementById('version').textContent='v'+spec.info.version+' · '+Object.keys(spec.paths).length+' paths';
  const esc=(s)=>String(s==null?'':s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const byTag={};for(const [p,ops] of Object.entries(spec.paths))for(const [m,op] of Object.entries(ops))for(const t of (op.tags||['General'])){(byTag[t]=byTag[t]||[]).push({p,m,op});}
  const server=(spec.servers&&spec.servers[0]&&spec.servers[0].url)||'';
  let html='<p>'+esc(spec.info.description||'')+'</p>';
  if((spec['x-deprecations']||[]).length){html+='<h2>Deprecations</h2><table><tr><th>Route</th><th>Deprecated</th><th>Sunset</th><th>Successor</th></tr>'+spec['x-deprecations'].map((d)=>'<tr><td>'+esc(d.routeId)+'</td><td>'+esc(d.deprecatedAt.slice(0,10))+'</td><td>'+esc(d.sunsetAt.slice(0,10))+'</td><td><code>'+esc(d.successorPath||'')+'</code></td></tr>').join('')+'</table>';}
  for(const [tag,ops] of Object.entries(byTag)){html+='<h2>'+esc(tag)+'</h2>';for(const {p,m,op} of ops){
    const params=(op.parameters||[]);const body=op.requestBody&&op.requestBody.content&&op.requestBody.content['application/json'];
    html+='<details class="op" data-m="'+m+'" data-p="'+esc(p)+'"><summary><span class="m '+m+'">'+m.toUpperCase()+'</span><span class="path">'+esc(server+p)+'</span><span class="muted">'+esc(op.summary||'')+'</span>'+(op.deprecated?'<span class="dep">deprecated · sunset '+esc((op['x-sunset']||'').slice(0,10))+'</span>':'')+'</summary><div class="body">';
    if(op.description)html+='<p>'+esc(op.description)+'</p>';
    if((op['x-scopes']||[]).length)html+='<p class="muted">Scopes: <code>'+op['x-scopes'].map(esc).join('</code> <code>')+'</code></p>';
    if(op['x-idempotency-key'])html+='<p class="muted">Supports <code>Idempotency-Key</code>.</p>';
    if(params.length){html+='<table>'+params.map((x)=>'<tr><td><code>'+esc(x.name)+'</code> <span class="muted">'+esc(x.in)+(x.required?' · required':'')+'</span></td><td>'+esc(x.description||'')+'</td><td><input data-param="'+esc(x.name)+'" data-in="'+esc(x.in)+'"></td></tr>').join('')+'</table>';}
    if(body)html+='<p class="muted">Body</p><textarea data-body rows="5">'+esc(JSON.stringify(example(body.schema,spec),null,2))+'</textarea>';
    html+='<p><button data-try>Send request</button></p><pre data-out class="muted">Responses: '+esc(Object.keys(op.responses).join(', '))+'</pre></div></details>';}}
  main.innerHTML=html;
  function example(s,spec,depth){depth=depth||0;if(!s||depth>4)return null;if(s.$ref){const n=s.$ref.split('/').pop();return example(spec.components.schemas[n],spec,depth+1);}if(s.example!==undefined)return s.example;
    if(s.type==='object'||s.properties){const o={};for(const [k,v] of Object.entries(s.properties||{}))o[k]=example(v,spec,depth+1);return o;}if(s.type==='array')return [example(s.items,spec,depth+1)];if(s.enum)return s.enum[0];
    return s.type==='integer'||s.type==='number'?0:s.type==='boolean'?false:'string';}
  main.addEventListener('click',async(ev)=>{const b=ev.target.closest('[data-try]');if(!b)return;const op=b.closest('.op');let path=op.dataset.p;const q=new URLSearchParams();
    for(const inp of op.querySelectorAll('[data-param]')){if(!inp.value)continue;if(inp.dataset.in==='path')path=path.replace('{'+inp.dataset.param+'}',encodeURIComponent(inp.value));else q.set(inp.dataset.param,inp.value);}
    const headers={'accept':'application/json'};const tok=document.getElementById('token').value.trim();if(tok)headers.authorization='Bearer '+tok;const ta=op.querySelector('[data-body]');let bodyText;if(ta){headers['content-type']='application/json';bodyText=ta.value;}
    const out=op.querySelector('[data-out]');out.textContent='…';try{const r=await fetch(server+path+(q.toString()?'?'+q:''),{method:op.dataset.m.toUpperCase(),headers,body:bodyText});const text=await r.text();const hdr=['x-request-id','deprecation','sunset','link','etag','x-ratelimit-remaining'].filter((h)=>r.headers.get(h)).map((h)=>h+': '+r.headers.get(h)).join('\\n');
      let pretty=text;try{pretty=JSON.stringify(JSON.parse(text),null,2);}catch(e){}out.textContent='HTTP '+r.status+'\\n'+hdr+'\\n\\n'+pretty;}catch(e){out.textContent='Request failed: '+e.message;}});
})();
</script></body></html>`;
}

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

module.exports = { RouteRegistry, docsHtml, API_VERSION, BASE_PATH, ERROR_SCHEMA };
