/**
 * Automated provisioning (items 33-34): SCIM 2.0 `/Users` subset (create,
 * read, list with `filter`, replace, patch, delete) bound to one
 * organisation, plus just-in-time provisioning from SAML/OIDC identities.
 * Deprovisioning suspends the account, removes the membership and revokes
 * every session. Everything is gated by the `org.autoProvision` policy.
 */
'use strict';

const { HttpError, newId } = require('./store');

const SCIM_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCIM_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SCIM_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

class ScimError extends HttpError {
    constructor(status, detail, scimType = null) {
        super(status, detail);
        this.scim = { schemas: [SCIM_ERROR], status: String(status), detail, ...(scimType ? { scimType } : {}) };
    }
}

/** Parses the SCIM filter subset: `attr eq "value"` (userName, externalId, emails.value, active). */
function parseFilter(filter) {
    if (!filter) return null;
    const m = /^\s*(userName|externalId|emails\.value|active|id)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter) || /^\s*(active)\s+eq\s+(true|false)\s*$/i.exec(filter);
    if (!m) throw new ScimError(400, 'Only "<attribute> eq <value>" filters on userName, externalId, emails.value, active and id are supported', 'invalidFilter');
    return { attribute: m[1].toLowerCase(), value: m[2].replace(/\\"/g, '"') };
}

class ProvisioningService {
    constructor(store, { users, orgs, policies, sessions, baseUrl = 'https://app.solarflow.local' }) {
        this.store = store;
        this.users = users;
        this.orgs = orgs;
        this.policies = policies;
        this.sessions = sessions;
        this.baseUrl = baseUrl;
        this.links = store.collection('provisioning');
    }

    assertEnabled(orgId) {
        if (!this.policies.get('org.autoProvision', orgId)) throw new ScimError(403, 'Automated provisioning is disabled for this organisation (policy org.autoProvision)');
    }

    link(orgId, userId) { return this.links.findOne((l) => l.orgId === orgId && l.userId === userId); }

    toScim(orgId, user) {
        const link = this.link(orgId, user.id) || {};
        const membership = this.orgs.membership(orgId, user.id);
        return {
            schemas: [SCIM_USER], id: user.id, externalId: link.externalId || null, userName: user.email,
            name: { formatted: user.name, givenName: link.givenName || null, familyName: link.familyName || null },
            displayName: user.name, emails: [{ value: user.email, primary: true, type: 'work' }],
            active: user.status === 'active' && Boolean(membership), roles: membership ? [{ value: membership.role, primary: true }] : [],
            groups: link.groups || [], timezone: user.profile.timezone, locale: user.profile.language,
            meta: { resourceType: 'User', created: user.createdAt, lastModified: link.updatedAt || user.createdAt, location: `${this.baseUrl}/api/v1/accounts/scim/v2/Users/${user.id}` }
        };
    }

    roleFor(orgId, groups = []) {
        const map = (this.orgs.orgs.get(orgId).settings || {}).groupRoles || {};
        for (const g of groups) if (map[g]) return map[g];
        return 'member';
    }

    // --------------------------------------------------------------- JIT

    /** Creates or updates the account and membership for a federated identity (SAML/OIDC). */
    async provisionFromIdentity(orgId, identity, { source, actorId = null }) {
        if (!identity.email) throw new HttpError(400, 'Identity provider did not release an email address');
        const allowedDomains = this.orgs.verifiedDomains(orgId);
        const domain = identity.email.split('@')[1];
        if (allowedDomains.length && !allowedDomains.includes(domain) && !this.users.byEmail(identity.email)) throw new HttpError(403, `${domain} is not a verified domain for this organisation`);
        let user = this.users.byEmail(identity.email);
        let created = false;
        if (!user) {
            this.assertEnabled(orgId);
            user = await this.users.create({ email: identity.email, name: identity.name || identity.email, emailVerified: true, createdBy: actorId });
            created = true;
        } else if (user.status === 'suspended' && user.suspended && user.suspended.reason === 'deprovisioned') {
            this.assertEnabled(orgId);
            await this.users.reactivate(user.id, actorId);
        }
        if (!this.orgs.membership(orgId, user.id)) {
            this.assertEnabled(orgId);
            await this.orgs.addMember(orgId, user.id, this.roleFor(orgId, identity.groups || []), { actorId });
        }
        await this.links.put({ id: `${orgId}:${user.id}`, orgId, userId: user.id, source, externalId: identity.subject || identity.nameId || null, groups: identity.groups || [], updatedAt: this.store.iso() });
        await this.store.audit({ type: created ? 'provision.created' : 'provision.linked', orgId, userId: user.id, source });
        return { user: this.users.get(user.id), created };
    }

    /** Item 34: deprovision = suspend, drop membership, revoke sessions and trusted devices. */
    async deprovision(orgId, userId, { actorId = null, reason = 'deprovisioned' } = {}) {
        const user = this.users.require(userId);
        if (this.orgs.membership(orgId, userId)) {
            const membership = this.orgs.membership(orgId, userId);
            if (membership.role === 'owner') throw new ScimError(409, 'The organisation owner cannot be deprovisioned; transfer ownership first', 'mutability');
            await this.orgs.removeMember(orgId, userId, actorId);
        }
        // A user who belongs to no other organisation is suspended outright.
        if (!this.orgs.orgsFor(userId).length && user.status === 'active') await this.users.suspend(userId, reason, actorId);
        if (this.sessions) {
            await this.sessions.revokeAll(userId, { reason, actorId });
            for (const d of this.sessions.listDevices(userId)) await this.sessions.revokeDevice(userId, d.id, actorId);
        }
        const link = this.link(orgId, userId);
        if (link) { link.deprovisionedAt = this.store.iso(); link.updatedAt = link.deprovisionedAt; await this.links.put(link); }
        await this.store.audit({ type: 'provision.deprovisioned', orgId, userId, actorId, reason });
        return this.users.get(userId);
    }

    // -------------------------------------------------------------- SCIM

    async scimCreate(orgId, body, actorId = null) {
        this.assertEnabled(orgId);
        const email = body && (body.userName || (body.emails || []).find((e) => e.primary) || (body.emails || [])[0] || {}).value;
        const address = typeof email === 'string' ? email : body && body.userName;
        if (!address) throw new ScimError(400, 'userName is required', 'invalidValue');
        if (this.users.byEmail(address) && this.orgs.membership(orgId, this.users.byEmail(address).id)) throw new ScimError(409, 'User already exists', 'uniqueness');
        const name = body.displayName || (body.name && (body.name.formatted || [body.name.givenName, body.name.familyName].filter(Boolean).join(' '))) || null;
        const groups = (body.groups || []).map((g) => (typeof g === 'string' ? g : g.value || g.display)).filter(Boolean);
        const { user } = await this.provisionFromIdentity(orgId, { email: address, name, groups, subject: body.externalId || null }, { source: 'scim', actorId });
        const link = this.link(orgId, user.id);
        Object.assign(link, { givenName: body.name && body.name.givenName || null, familyName: body.name && body.name.familyName || null });
        await this.links.put(link);
        if (body.active === false) await this.deprovision(orgId, user.id, { actorId });
        return this.toScim(orgId, this.users.get(user.id));
    }

    scimGet(orgId, id) {
        const user = this.users.get(id);
        if (!user || !this.link(orgId, id)) throw new ScimError(404, `User ${id} not found`);
        return this.toScim(orgId, user);
    }

    scimList(orgId, { filter = null, startIndex = 1, count = 100 } = {}) {
        const parsed = parseFilter(filter);
        let users = this.links.find((l) => l.orgId === orgId).map((l) => this.users.get(l.userId)).filter(Boolean).map((u) => this.toScim(orgId, u));
        if (parsed) {
            users = users.filter((u) => {
                switch (parsed.attribute) {
                    case 'username': return u.userName.toLowerCase() === parsed.value.toLowerCase();
                    case 'externalid': return u.externalId === parsed.value;
                    case 'emails.value': return u.emails.some((e) => e.value.toLowerCase() === parsed.value.toLowerCase());
                    case 'active': return String(u.active) === parsed.value.toLowerCase();
                    case 'id': return u.id === parsed.value;
                    default: return false;
                }
            });
        }
        const start = Math.max(1, Number(startIndex) || 1); const size = Math.min(500, Math.max(1, Number(count) || 100));
        return { schemas: [SCIM_LIST], totalResults: users.length, startIndex: start, itemsPerPage: size, Resources: users.slice(start - 1, start - 1 + size) };
    }

    async scimReplace(orgId, id, body, actorId = null) {
        const current = this.scimGet(orgId, id);
        const user = this.users.get(id);
        if (body.userName && body.userName.toLowerCase() !== user.email) throw new ScimError(400, 'userName (email) cannot be changed through SCIM', 'mutability');
        const name = body.displayName || (body.name && (body.name.formatted || [body.name.givenName, body.name.familyName].filter(Boolean).join(' ')));
        if (name) await this.users.updateProfile(id, { name });
        const link = this.link(orgId, id);
        if (body.externalId !== undefined) link.externalId = body.externalId;
        if (body.name) { link.givenName = body.name.givenName || link.givenName; link.familyName = body.name.familyName || link.familyName; }
        if (Array.isArray(body.groups)) link.groups = body.groups.map((g) => (typeof g === 'string' ? g : g.value || g.display)).filter(Boolean);
        link.updatedAt = this.store.iso();
        await this.links.put(link);
        if (body.active === false && current.active) await this.deprovision(orgId, id, { actorId });
        if (body.active === true && !current.active) await this.provisionFromIdentity(orgId, { email: user.email, name: user.name, groups: link.groups }, { source: 'scim', actorId });
        return this.toScim(orgId, this.users.get(id));
    }

    /** PatchOp subset: replace/add on `active`, `displayName`, `name.*`, `externalId`; remove on externalId. */
    async scimPatch(orgId, id, body, actorId = null) {
        if (!body || !Array.isArray(body.Operations) || !(body.schemas || []).includes(SCIM_PATCH)) throw new ScimError(400, 'PatchOp body required', 'invalidSyntax');
        const patch = {};
        for (const op of body.Operations) {
            const kind = String(op.op || '').toLowerCase();
            if (kind === 'remove') { if (op.path === 'externalId') patch.externalId = null; continue; }
            if (kind !== 'replace' && kind !== 'add') throw new ScimError(400, `Unsupported op ${op.op}`, 'invalidValue');
            if (op.path) {
                const path = op.path.replace(/^urn:[^:]+:[^:]+:[^:]+:[^:]+:[^:]+:/, '');
                if (path === 'active') patch.active = op.value === true || op.value === 'True' || op.value === 'true';
                else if (path === 'displayName') patch.displayName = op.value;
                else if (path === 'externalId') patch.externalId = op.value;
                else if (path === 'name.givenName') patch.name = { ...(patch.name || {}), givenName: op.value };
                else if (path === 'name.familyName') patch.name = { ...(patch.name || {}), familyName: op.value };
                else throw new ScimError(400, `Unsupported path ${op.path}`, 'invalidPath');
            } else if (op.value && typeof op.value === 'object') Object.assign(patch, op.value);
        }
        return this.scimReplace(orgId, id, patch, actorId);
    }

    async scimDelete(orgId, id, actorId = null) {
        this.scimGet(orgId, id);
        await this.deprovision(orgId, id, { actorId });
        return true;
    }

    serviceProviderConfig() {
        return { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'], patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: 500 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false }, authenticationSchemes: [{ type: 'oauthbearertoken', name: 'API token', description: 'Service-account API token with the scim scope' }] };
    }

    static newId() { return newId('prov'); }
}

module.exports = { ProvisioningService, ScimError, parseFilter, SCIM_USER, SCIM_LIST, SCIM_ERROR, SCIM_PATCH };
