/**
 * Organisations: memberships, built-in and custom roles, project-specific
 * grants, field-level rules and the permission matrix evaluator; delegated
 * administration, ownership transfer with acceptance, verified domains,
 * branding and the team directory. Every permission change is journaled.
 */
'use strict';

const { HttpError, newId, randomToken, sha256, timingEqual } = require('./store');

const BUILTIN_ROLES = {
    owner: { permissions: ['*'], fields: {} },
    admin: { permissions: ['*', '!org:delete', '!org:transfer'], fields: {} },
    manager: { permissions: ['jobs:*', 'customers:*', 'documents:*', 'members:read', 'reports:read', 'billing:read'], fields: {} },
    member: { permissions: ['jobs:read', 'jobs:write', 'customers:read', 'documents:read', 'documents:write'], fields: { 'jobs.margin': 'hidden', 'customers.notes': 'read' } },
    installer: { permissions: ['jobs:read', 'jobs:complete', 'documents:read', 'documents:upload'], fields: { 'jobs.price': 'hidden', 'jobs.margin': 'hidden', 'customers.phone': 'read' } },
    viewer: { permissions: ['jobs:read', 'customers:read', 'documents:read'], fields: { 'jobs.price': 'hidden', 'jobs.margin': 'hidden' } },
    auditor: { permissions: ['*:read', 'audit:read', '!*:write', '!*:delete'], fields: {} },
    guest: { permissions: ['jobs:read', 'documents:read'], fields: { 'jobs.price': 'read', 'jobs.margin': 'hidden', 'customers.*': 'hidden' } }
};
const FIELD_LEVELS = { hidden: 0, read: 1, write: 2 };
const ADMIN_SCOPES = ['members', 'roles', 'invitations', 'branding', 'policies', 'billing'];
const PERMISSION_RE = /^!?[a-z*][a-z0-9_*-]*(:[a-z*][a-z0-9_*-]*)?$/;
const FIELD_RE = /^[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*|\*)$/;

/** Glob match on `a:b` permission strings where `*` matches a whole segment. */
function matches(pattern, action) {
    const [pr, pa = '*'] = pattern.split(':');
    const [ar, aa = ''] = action.split(':');
    return (pr === '*' || pr === ar) && (pa === '*' || pa === aa);
}

class OrgService {
    constructor(store, users) {
        this.store = store;
        this.users = users;
        this.orgs = store.collection('orgs');
        this.memberships = store.collection('memberships');
        this.roles = store.collection('roles');
        this.transfers = store.collection('transfers');
        this.domains = store.collection('domains');
        this.history = store.collection('permission_history');
    }

    static get BUILTIN_ROLES() { return BUILTIN_ROLES; }
    static get ADMIN_SCOPES() { return ADMIN_SCOPES; }

    require(orgId) {
        const org = this.orgs.get(orgId);
        if (!org) throw new HttpError(404, 'Organisation not found');
        return org;
    }

    async create({ name, ownerId, slug }) {
        if (!name || !String(name).trim()) throw new HttpError(400, 'Organisation name is required');
        this.users.require(ownerId);
        const cleanSlug = (slug || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
        if (this.orgs.findOne((o) => o.slug === cleanSlug)) throw new HttpError(409, 'Slug already in use');
        const org = { id: newId('org'), name: String(name).trim(), slug: cleanSlug, ownerId, createdAt: this.store.iso(), branding: null, settings: {} };
        await this.orgs.put(org);
        await this.addMember(org.id, ownerId, 'owner', { actorId: ownerId });
        return org;
    }

    membership(orgId, userId) {
        return this.memberships.findOne((m) => m.orgId === orgId && m.userId === userId);
    }

    members(orgId) { return this.memberships.find((m) => m.orgId === orgId); }
    orgsFor(userId) { return this.memberships.find((m) => m.userId === userId).map((m) => ({ ...this.orgs.get(m.orgId), role: m.role })); }

    async journal(entry) {
        const record = { id: newId('ph'), at: this.store.iso(), seq: this.history.count() + 1, ...entry };
        await this.history.put(record);
        return record;
    }

    async addMember(orgId, userId, role = 'member', { actorId = null, projectGrants = [] } = {}) {
        this.require(orgId);
        this.users.require(userId);
        this.resolveRole(orgId, role);
        if (this.membership(orgId, userId)) throw new HttpError(409, 'Already a member');
        const membership = { id: newId('mem'), orgId, userId, role, projectGrants, delegated: null, joinedAt: this.store.iso() };
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'member.added', before: null, after: { role } });
        return membership;
    }

    async setRole(orgId, userId, role, actorId = null) {
        const membership = this.membership(orgId, userId);
        if (!membership) throw new HttpError(404, 'Not a member');
        if (membership.role === 'owner') throw new HttpError(409, 'Use ownership transfer to change the owner');
        if (role === 'owner') throw new HttpError(409, 'Owner is assigned through ownership transfer');
        this.resolveRole(orgId, role);
        const before = membership.role;
        membership.role = role;
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'member.role', before: { role: before }, after: { role } });
        return membership;
    }

    async removeMember(orgId, userId, actorId = null) {
        const membership = this.membership(orgId, userId);
        if (!membership) throw new HttpError(404, 'Not a member');
        if (membership.role === 'owner') throw new HttpError(409, 'Transfer ownership before removing the owner');
        await this.memberships.remove(membership.id);
        await this.journal({ orgId, userId, actorId, change: 'member.removed', before: { role: membership.role }, after: null });
        return true;
    }

    // -------------------------------------------------------------- roles

    validatePermissions(list) {
        if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'permissions must be a non-empty array');
        for (const p of list) if (typeof p !== 'string' || !PERMISSION_RE.test(p)) throw new HttpError(400, `Invalid permission ${p}`);
        return [...new Set(list)];
    }

    validateFields(fields = {}) {
        const out = {};
        for (const [field, level] of Object.entries(fields)) {
            if (!FIELD_RE.test(field)) throw new HttpError(400, `Invalid field rule ${field}`);
            if (!(level in FIELD_LEVELS)) throw new HttpError(400, `Field level must be hidden, read or write (${field})`);
            out[field] = level;
        }
        return out;
    }

    /** Item 11: custom roles are org-scoped and may be based on a built-in role. */
    async createRole(orgId, { name, permissions, fields = {}, basedOn = null, actorId = null }) {
        this.require(orgId);
        const key = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (!key || BUILTIN_ROLES[key]) throw new HttpError(400, 'Role name is missing or reserved');
        if (this.roles.findOne((r) => r.orgId === orgId && r.key === key)) throw new HttpError(409, 'Role already exists');
        const base = basedOn ? this.resolveRole(orgId, basedOn) : { permissions: [], fields: {} };
        const role = {
            id: newId('role'), orgId, key, name: String(name).trim(), basedOn,
            permissions: this.validatePermissions([...base.permissions, ...(permissions || [])]),
            fields: { ...base.fields, ...this.validateFields(fields) }, createdAt: this.store.iso()
        };
        await this.roles.put(role);
        await this.journal({ orgId, actorId, change: 'role.created', before: null, after: { role: key, permissions: role.permissions, fields: role.fields } });
        return role;
    }

    async updateRole(orgId, key, { permissions, fields, actorId = null }) {
        const role = this.roles.findOne((r) => r.orgId === orgId && r.key === key);
        if (!role) throw new HttpError(404, 'Custom role not found');
        const before = { permissions: role.permissions, fields: role.fields };
        if (permissions) role.permissions = this.validatePermissions(permissions);
        if (fields) role.fields = this.validateFields(fields);
        await this.roles.put(role);
        await this.journal({ orgId, actorId, change: 'role.updated', before, after: { permissions: role.permissions, fields: role.fields }, role: key });
        return role;
    }

    async deleteRole(orgId, key, actorId = null) {
        const role = this.roles.findOne((r) => r.orgId === orgId && r.key === key);
        if (!role) throw new HttpError(404, 'Custom role not found');
        if (this.memberships.findOne((m) => m.orgId === orgId && (m.role === key || (m.projectGrants || []).some((g) => g.role === key)))) throw new HttpError(409, 'Role is still assigned');
        await this.roles.remove(role.id);
        await this.journal({ orgId, actorId, change: 'role.deleted', before: { role: key }, after: null });
    }

    listRoles(orgId) {
        return [
            ...Object.entries(BUILTIN_ROLES).map(([key, r]) => ({ key, name: key, builtin: true, ...r })),
            ...this.roles.find((r) => r.orgId === orgId).map((r) => ({ ...r, builtin: false }))
        ];
    }

    resolveRole(orgId, key) {
        if (BUILTIN_ROLES[key]) return BUILTIN_ROLES[key];
        const custom = this.roles.findOne((r) => r.orgId === orgId && r.key === key);
        if (!custom) throw new HttpError(400, `Unknown role ${key}`);
        return custom;
    }

    /** Item 12: project-specific grants give a role on one project only. */
    async grantProject(orgId, userId, projectId, role, actorId = null) {
        const membership = this.membership(orgId, userId);
        if (!membership) throw new HttpError(404, 'Not a member');
        if (!projectId) throw new HttpError(400, 'projectId required');
        this.resolveRole(orgId, role);
        membership.projectGrants = (membership.projectGrants || []).filter((g) => g.projectId !== projectId);
        membership.projectGrants.push({ projectId, role, grantedAt: this.store.iso(), grantedBy: actorId });
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'project.granted', before: null, after: { projectId, role } });
        return membership;
    }

    async revokeProject(orgId, userId, projectId, actorId = null) {
        const membership = this.membership(orgId, userId);
        if (!membership) throw new HttpError(404, 'Not a member');
        const grant = (membership.projectGrants || []).find((g) => g.projectId === projectId);
        if (!grant) throw new HttpError(404, 'No grant for that project');
        membership.projectGrants = membership.projectGrants.filter((g) => g.projectId !== projectId);
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'project.revoked', before: { projectId, role: grant.role }, after: null });
        return membership;
    }

    /**
     * The permission matrix evaluator (items 11-13). Effective roles are the
     * org role plus, when a project is named, the grant for that project. A
     * grant is additive for allows; explicit denies (`!perm`) in any effective
     * role win. Field rules take the most permissive level across roles, but
     * a hidden rule on the exact field in the project grant wins over `*`.
     */
    effectiveRoles(orgId, userId, projectId = null) {
        const membership = this.membership(orgId, userId);
        if (!membership) return [];
        const roles = [{ key: membership.role, ...this.resolveRole(orgId, membership.role) }];
        if (projectId) {
            const grant = (membership.projectGrants || []).find((g) => g.projectId === projectId);
            if (grant) roles.push({ key: grant.role, project: true, ...this.resolveRole(orgId, grant.role) });
        }
        return roles;
    }

    can(orgId, userId, action, { projectId = null } = {}) {
        const user = this.users.get(userId);
        if (!user || !this.users.usability(user).ok) return { allowed: false, reason: 'account unavailable' };
        if (user.readOnly && !/:read$/.test(action) && !/^[a-z-]+:(list|view)$/.test(action)) return { allowed: false, reason: 'read-only account' };
        const roles = this.effectiveRoles(orgId, userId, projectId);
        if (!roles.length) return { allowed: false, reason: 'not a member' };
        let allowed = false; let via = null;
        for (const role of roles) {
            for (const p of role.permissions) if (!p.startsWith('!') && matches(p, action)) { allowed = true; via = via || role.key; }
        }
        for (const role of roles) {
            for (const p of role.permissions) if (p.startsWith('!') && matches(p.slice(1), action)) return { allowed: false, reason: `denied by ${role.key}`, via: role.key };
        }
        return allowed ? { allowed: true, via } : { allowed: false, reason: 'no matching permission' };
    }

    fieldAccess(orgId, userId, resource, field, { projectId = null } = {}) {
        const roles = this.effectiveRoles(orgId, userId, projectId);
        if (!roles.length) return 'hidden';
        const exact = `${resource}.${field}`; const wild = `${resource}.*`;
        let level = null;
        for (const role of roles) {
            const rule = role.fields[exact] !== undefined ? role.fields[exact] : role.fields[wild];
            const value = rule === undefined ? (this.can(orgId, userId, `${resource}:write`, { projectId }).allowed ? 2 : 1) : FIELD_LEVELS[rule];
            level = level === null ? value : Math.max(level, value);
            if (role.project && role.fields[exact] === 'hidden') return 'hidden';
        }
        return Object.keys(FIELD_LEVELS)[level];
    }

    /** Strips hidden fields from a record and reports which fields are writable. */
    redact(orgId, userId, resource, record, options = {}) {
        const out = {}; const writable = [];
        for (const [field, value] of Object.entries(record)) {
            const level = this.fieldAccess(orgId, userId, resource, field, options);
            if (level === 'hidden') continue;
            out[field] = value;
            if (level === 'write') writable.push(field);
        }
        return { record: out, writable };
    }

    matrix(orgId, userId, actions, options = {}) {
        const out = {};
        for (const action of actions) out[action] = this.can(orgId, userId, action, options).allowed;
        return out;
    }

    // --------------------------------------------- delegated administration

    isOwner(orgId, userId) { const m = this.membership(orgId, userId); return Boolean(m && m.role === 'owner'); }

    /** Item 30: the owner (or a full admin) delegates specific admin scopes, optionally until a date. */
    async delegateAdmin(orgId, userId, { scopes, expiresAt = null, actorId }) {
        if (!this.canAdminister(orgId, actorId, 'members', true)) throw new HttpError(403, 'Only the owner or an admin can delegate');
        const membership = this.membership(orgId, userId);
        if (!membership) throw new HttpError(404, 'Not a member');
        const clean = [...new Set((scopes || []).filter((s) => ADMIN_SCOPES.includes(s)))];
        if (!clean.length) throw new HttpError(400, `scopes must be from ${ADMIN_SCOPES.join(', ')}`);
        if (expiresAt && !(Date.parse(expiresAt) > this.store.now())) throw new HttpError(400, 'expiresAt must be in the future');
        const before = membership.delegated;
        membership.delegated = { scopes: clean, expiresAt: expiresAt ? new Date(Date.parse(expiresAt)).toISOString() : null, grantedBy: actorId, grantedAt: this.store.iso() };
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'admin.delegated', before, after: membership.delegated });
        return membership;
    }

    async revokeDelegation(orgId, userId, actorId) {
        const membership = this.membership(orgId, userId);
        if (!membership || !membership.delegated) throw new HttpError(404, 'No delegation');
        const before = membership.delegated;
        membership.delegated = null;
        await this.memberships.put(membership);
        await this.journal({ orgId, userId, actorId, change: 'admin.delegationRevoked', before, after: null });
    }

    canAdminister(orgId, userId, scope, fullOnly = false) {
        const membership = this.membership(orgId, userId);
        if (!membership) return false;
        if (membership.role === 'owner' || membership.role === 'admin') return true;
        if (fullOnly || !membership.delegated) return false;
        const d = membership.delegated;
        if (d.expiresAt && Date.parse(d.expiresAt) <= this.store.now()) return false;
        return d.scopes.includes(scope);
    }

    // -------------------------------------------------- ownership transfer

    /** Item 39: the owner proposes; the new owner must accept with the token before it expires. */
    async initiateTransfer(orgId, fromUserId, toUserId, { ttlDays = 7 } = {}) {
        const org = this.require(orgId);
        if (org.ownerId !== fromUserId) throw new HttpError(403, 'Only the owner can transfer the organisation');
        if (!this.membership(orgId, toUserId)) throw new HttpError(400, 'New owner must already be a member');
        for (const t of this.transfers.find((t) => t.orgId === orgId && t.status === 'pending')) { t.status = 'superseded'; await this.transfers.put(t); }
        const token = randomToken(24);
        const transfer = { id: newId('xfer'), orgId, fromUserId, toUserId, tokenHash: sha256(token), status: 'pending', createdAt: this.store.iso(), expiresAt: this.store.iso(this.store.now() + ttlDays * 86400000) };
        await this.transfers.put(transfer);
        await this.store.audit({ type: 'org.transferInitiated', orgId, actorId: fromUserId, toUserId });
        return { transfer, token };
    }

    async acceptTransfer(transferId, userId, token) {
        const transfer = this.transfers.get(transferId);
        if (!transfer || transfer.status !== 'pending') throw new HttpError(404, 'No pending transfer');
        if (transfer.toUserId !== userId) throw new HttpError(403, 'Transfer is addressed to another user');
        if (!timingEqual(sha256(String(token || '')), transfer.tokenHash)) throw new HttpError(403, 'Invalid transfer token');
        if (Date.parse(transfer.expiresAt) <= this.store.now()) { transfer.status = 'expired'; await this.transfers.put(transfer); throw new HttpError(410, 'Transfer expired'); }
        const org = this.require(transfer.orgId);
        const oldOwner = this.membership(org.id, transfer.fromUserId);
        const newOwner = this.membership(org.id, userId);
        if (!newOwner) throw new HttpError(400, 'New owner is no longer a member');
        const previousRole = newOwner.role;
        newOwner.role = 'owner'; await this.memberships.put(newOwner);
        if (oldOwner) { oldOwner.role = 'admin'; await this.memberships.put(oldOwner); }
        org.ownerId = userId; await this.orgs.put(org);
        transfer.status = 'accepted'; transfer.acceptedAt = this.store.iso(); await this.transfers.put(transfer);
        await this.journal({ orgId: org.id, userId, actorId: transfer.fromUserId, change: 'owner.transferred', before: { owner: transfer.fromUserId, role: previousRole }, after: { owner: userId, role: 'owner' } });
        return org;
    }

    async cancelTransfer(transferId, userId) {
        const transfer = this.transfers.get(transferId);
        if (!transfer || transfer.status !== 'pending') throw new HttpError(404, 'No pending transfer');
        if (transfer.fromUserId !== userId && transfer.toUserId !== userId) throw new HttpError(403, 'Not a party to this transfer');
        transfer.status = 'cancelled'; await this.transfers.put(transfer);
        return transfer;
    }

    // ---------------------------------------------------- verified domains

    /** Item 31: a domain is claimed, then proven by a DNS TXT record `solarflow-verify=<token>`. */
    async addDomain(orgId, domain, actorId) {
        this.require(orgId);
        const clean = String(domain || '').trim().toLowerCase();
        if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(clean)) throw new HttpError(400, 'Invalid domain');
        const existing = this.domains.findOne((d) => d.domain === clean);
        if (existing && existing.orgId !== orgId && existing.verified) throw new HttpError(409, 'Domain verified by another organisation');
        const record = existing && existing.orgId === orgId ? existing : { id: newId('dom'), orgId, domain: clean, verified: false, createdAt: this.store.iso(), createdBy: actorId };
        record.token = record.token || `solarflow-verify=${randomToken(16)}`;
        await this.domains.put(record);
        return record;
    }

    /** `resolveTxt(domain)` → array of TXT strings; injectable so tests need no DNS. */
    async verifyDomain(orgId, domain, resolveTxt) {
        const record = this.domains.findOne((d) => d.orgId === orgId && d.domain === domain);
        if (!record) throw new HttpError(404, 'Domain not claimed');
        let txt = [];
        try { txt = (await resolveTxt(domain)).flat().map((v) => String(v).trim()); } catch (error) { record.lastError = error.message; }
        record.verified = txt.includes(record.token);
        record.checkedAt = this.store.iso();
        if (record.verified) record.verifiedAt = this.store.iso();
        await this.domains.put(record);
        return record;
    }

    verifiedDomains(orgId) { return this.domains.find((d) => d.orgId === orgId && d.verified).map((d) => d.domain); }

    /** Item 32: when the policy is on, invitations must go to a verified domain. */
    assertInvitableEmail(orgId, email, domainsOnly) {
        if (!domainsOnly) return true;
        const domain = String(email).split('@')[1];
        if (!this.verifiedDomains(orgId).includes(domain)) throw new HttpError(403, `Invitations are restricted to verified domains (${domain} is not verified)`);
        return true;
    }

    // ------------------------------------------------------------ branding

    /** Item 48: logo (small data URI), colours and display text used on documents and the portal. */
    async setBranding(orgId, patch, actorId) {
        const org = this.require(orgId);
        const branding = { ...(org.branding || {}) };
        const hex = /^#[0-9a-fA-F]{6}$/;
        for (const key of ['primaryColour', 'secondaryColour', 'accentColour']) {
            if (patch[key] === undefined) continue;
            if (patch[key] !== null && !hex.test(patch[key])) throw new HttpError(400, `${key} must be a #rrggbb colour`);
            branding[key] = patch[key];
        }
        if (patch.logo !== undefined) {
            if (patch.logo === null) branding.logo = null;
            else {
                const m = /^data:(image\/(?:png|svg\+xml|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(patch.logo);
                if (!m) throw new HttpError(400, 'logo must be an image data URI');
                if (Buffer.from(m[2], 'base64').length > 128 * 1024) throw new HttpError(413, 'logo must be at most 128 KB');
                branding.logo = patch.logo;
            }
        }
        for (const key of ['displayName', 'tagline', 'emailFooter', 'website']) if (patch[key] !== undefined) branding[key] = patch[key] === null ? null : String(patch[key]).slice(0, 300);
        branding.updatedAt = this.store.iso();
        org.branding = branding;
        await this.orgs.put(org);
        await this.store.audit({ type: 'org.brandingUpdated', orgId, actorId });
        return branding;
    }

    // ------------------------------------------------------------ directory

    /** Item 49: the member directory, with profile fields, filters and sorting. */
    directory(orgId, { q = '', role = null, includeExpired = false } = {}) {
        const needle = String(q).toLowerCase();
        return this.members(orgId).map((m) => {
            const u = this.users.get(m.userId) || {};
            return { userId: m.userId, name: u.name, email: u.email, role: m.role, kind: u.kind, status: u.status, title: u.profile && u.profile.title, phone: u.profile && u.profile.phone, timezone: u.profile && u.profile.timezone, joinedAt: m.joinedAt, expiresAt: u.expiresAt, delegated: m.delegated ? m.delegated.scopes : null, projects: (m.projectGrants || []).map((g) => g.projectId) };
        }).filter((e) => (!role || e.role === role) && (includeExpired || this.users.usability(this.users.get(e.userId)).ok))
            .filter((e) => !needle || [e.name, e.email, e.title].some((v) => v && String(v).toLowerCase().includes(needle)))
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }

    permissionHistory(orgId, { userId = null, limit = 100 } = {}) {
        return this.history.find((h) => h.orgId === orgId && (!userId || h.userId === userId)).sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq).slice(0, limit);
    }
}

module.exports = { OrgService, BUILTIN_ROLES, matches };
