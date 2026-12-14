/**
 * Central authorization policy engine (852–854).
 *
 * Policies are plain JSON so they can live in the governance register and be
 * reviewed like any other document:
 *
 *   { id: 'jobs-owner-write', effect: 'allow', actions: ['job:write'],
 *     resources: ['job'], subjects: { role: ['user', 'admin'] },
 *     conditions: [{ attr: 'resource.ownerId', op: 'eq', value: '${subject.id}' }] }
 *
 * `authorize()` evaluates subject / action / resource / environment
 * attributes (ABAC), with an explicit deny beating any allow and a default
 * deny when nothing matches. `middleware()` turns a decision into a 403 and
 * the object-level `load` hook lets a route fetch the concrete record before
 * the decision is taken (the "IDOR" check).
 */
'use strict';

const OPS = {
    eq: (a, b) => a === b,
    neq: (a, b) => a !== b,
    in: (a, b) => Array.isArray(b) && b.includes(a),
    nin: (a, b) => Array.isArray(b) && !b.includes(a),
    gt: (a, b) => Number(a) > Number(b),
    gte: (a, b) => Number(a) >= Number(b),
    lt: (a, b) => Number(a) < Number(b),
    lte: (a, b) => Number(a) <= Number(b),
    contains: (a, b) => (Array.isArray(a) || typeof a === 'string') && a.includes(b),
    startsWith: (a, b) => typeof a === 'string' && a.startsWith(String(b)),
    exists: (a, b) => (a !== undefined && a !== null) === (b !== false),
    regex: (a, b) => typeof a === 'string' && new RegExp(String(b)).test(a)
};

function getPath(obj, dotted) {
    return String(dotted).split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

/** Resolves `${subject.id}`-style references against the evaluation context. */
function resolveValue(value, ctx) {
    if (typeof value === 'string') {
        const whole = /^\$\{([a-zA-Z0-9_.]+)\}$/.exec(value);
        if (whole) return getPath(ctx, whole[1]);
        return value.replace(/\$\{([a-zA-Z0-9_.]+)\}/g, (_, p) => String(getPath(ctx, p) ?? ''));
    }
    if (Array.isArray(value)) return value.map((v) => resolveValue(v, ctx));
    return value;
}

function matchPattern(pattern, value) {
    if (pattern === '*' || pattern === value) return true;
    if (typeof pattern !== 'string' || typeof value !== 'string') return false;
    if (pattern.endsWith('*')) return value.startsWith(pattern.slice(0, -1));
    return false;
}

function matchList(list, value) {
    if (list === undefined || list === null) return true;
    const items = Array.isArray(list) ? list : [list];
    return items.some((p) => matchPattern(p, value));
}

/** Subject selector: every listed attribute must match one of its allowed values. */
function matchSubject(selector, subject) {
    if (!selector) return true;
    return Object.entries(selector).every(([attr, allowed]) => {
        const actual = getPath(subject, attr);
        const values = Array.isArray(allowed) ? allowed : [allowed];
        return values.some((v) => v === '*' || v === actual || (Array.isArray(actual) && actual.includes(v)));
    });
}

function evaluateCondition(cond, ctx) {
    const op = OPS[cond.op || 'eq'];
    if (!op) throw new Error(`Unknown condition operator: ${cond.op}`);
    const left = getPath(ctx, cond.attr);
    const right = resolveValue(cond.value, ctx);
    let result;
    try { result = Boolean(op(left, right)); } catch { result = false; }
    return cond.negate ? !result : result;
}

function validatePolicy(policy) {
    const errors = [];
    if (!policy || typeof policy !== 'object') return ['policy must be an object'];
    if (!policy.id || typeof policy.id !== 'string') errors.push('id is required');
    if (!['allow', 'deny'].includes(policy.effect)) errors.push('effect must be allow or deny');
    if (policy.actions !== undefined && !Array.isArray(policy.actions)) errors.push('actions must be an array');
    if (policy.resources !== undefined && !Array.isArray(policy.resources)) errors.push('resources must be an array');
    if (policy.subjects !== undefined && (typeof policy.subjects !== 'object' || Array.isArray(policy.subjects))) errors.push('subjects must be an object');
    for (const c of policy.conditions || []) {
        if (!c.attr) errors.push('condition attr is required');
        if (c.op && !OPS[c.op]) errors.push(`unknown op ${c.op}`);
    }
    return errors;
}

class PolicyEngine {
    constructor(policies = [], options = {}) {
        this.policies = [];
        this.defaultEffect = options.defaultEffect === 'allow' ? 'allow' : 'deny';
        for (const p of policies) this.add(p);
    }

    add(policy) {
        const errors = validatePolicy(policy);
        if (errors.length) { const e = new Error(`Invalid policy: ${errors.join(', ')}`); e.status = 400; e.errors = errors; throw e; }
        this.policies = this.policies.filter((p) => p.id !== policy.id).concat([{ priority: 0, ...policy }]);
        this.policies.sort((a, b) => (b.priority || 0) - (a.priority || 0));
        return policy;
    }

    remove(id) {
        const before = this.policies.length;
        this.policies = this.policies.filter((p) => p.id !== id);
        return this.policies.length < before;
    }

    list() { return this.policies.map((p) => ({ ...p })); }

    /**
     * @param {{subject:object, action:string, resource?:object, env?:object}} input
     * @returns {{effect:'allow'|'deny', rule:object|null, reason:string, evaluated:number}}
     */
    authorize(input) {
        const subject = input.subject || {};
        const action = String(input.action || '');
        const resource = input.resource || {};
        const ctx = { subject, action, resource, env: { now: new Date().toISOString(), ...(input.env || {}) } };
        const resourceType = resource.type || resource.kind || action.split(':')[0];
        let allow = null;
        let evaluated = 0;
        for (const p of this.policies) {
            if (p.disabled) continue;
            if (!matchList(p.actions, action)) continue;
            if (!matchList(p.resources, resourceType)) continue;
            if (!matchSubject(p.subjects, subject)) continue;
            evaluated += 1;
            if (!(p.conditions || []).every((c) => evaluateCondition(c, ctx))) continue;
            if (p.effect === 'deny') return { effect: 'deny', rule: p, reason: `denied by ${p.id}`, evaluated };
            if (!allow) allow = p;
        }
        if (allow) return { effect: 'allow', rule: allow, reason: `allowed by ${allow.id}`, evaluated };
        return { effect: this.defaultEffect, rule: null, reason: `no matching rule (default ${this.defaultEffect})`, evaluated };
    }

    /**
     * Express middleware. `options.load(req)` fetches the concrete object so
     * ownership and attribute conditions are checked against the real record
     * (object-level authorization); it may return null for "not found".
     */
    middleware(action, options = {}) {
        const engine = this;
        return async (req, res, next) => {
            try {
                const act = typeof action === 'function' ? action(req) : action;
                let resource = { ...(options.resource || {}) };
                if (typeof options.load === 'function') {
                    const loaded = await options.load(req);
                    if (loaded === null || loaded === undefined) return res.status(404).json({ error: 'Not found' });
                    resource = { ...resource, ...loaded };
                }
                if (options.resourceType && !resource.type) resource.type = options.resourceType;
                const decision = engine.authorize({ subject: req.user || {}, action: act, resource, env: { ip: req.ip, method: req.method, path: req.path } });
                req.authorization = decision;
                req.resource = resource;
                if (decision.effect !== 'allow') {
                    if (typeof options.onDeny === 'function') options.onDeny(req, decision);
                    return res.status(403).json({ error: 'Forbidden', rule: decision.rule ? decision.rule.id : null, reason: decision.reason });
                }
                return next();
            } catch (error) { return next(error); }
        };
    }
}

module.exports = { PolicyEngine, validatePolicy, evaluateCondition, resolveValue, matchPattern, OPS };
