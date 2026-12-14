/**
 * Persistent background job queue with leases (items 915–917).
 *
 * 915 Jobs are persisted through a StateStore-like object (get/set) after
 *     every mutation, so a restart resumes exactly where it stopped; the
 *     reliability_jobs migration provides the equivalent table for PG.
 * 916 A claimed job carries a lease (owner + expiry). Workers heartbeat to
 *     extend it; a finished job releases it.
 * 917 recoverStalled() returns jobs whose lease expired to `pending` (the
 *     worker died or hung), counting the stall; too many stalls dead-letter
 *     the job. Failures retry with exponential backoff up to maxAttempts.
 *
 * `tick()` runs due jobs synchronously (awaited) for tests and for callers
 * who drive the queue themselves; start() runs it on an unref'd interval.
 */
'use strict';

const crypto = require('crypto');

const DEFAULT_RETRY = { maxAttempts: 5, backoffMs: 1000, factor: 2, maxBackoffMs: 5 * 60 * 1000 };

function createJobQueue({ store = null, key = 'reliability-jobs', now = Date.now, leaseMs = 30000, maxStalls = 3, retry = {}, logger = null, maxDone = 500 } = {}) {
    const policy = { ...DEFAULT_RETRY, ...retry };
    const handlers = new Map();
    let jobs = [];
    let loaded = !store;
    let timer = null;
    const events = [];

    function emit(type, job, extra = {}) {
        events.push({ type, jobId: job.id, jobType: job.type, at: now(), ...extra });
        if (events.length > 200) events.shift();
        if (logger && logger.debug) logger.debug(`job ${type}`, { id: job.id, type: job.type, ...extra });
    }

    async function load() {
        if (loaded) return;
        const saved = await store.get(key);
        jobs = Array.isArray(saved) ? saved : [];
        loaded = true;
    }
    async function persist() { if (store) await store.set(key, jobs); }

    function backoffFor(attempts) {
        return Math.min(policy.maxBackoffMs, policy.backoffMs * policy.factor ** Math.max(0, attempts - 1));
    }

    function trimDone() {
        const done = jobs.filter((j) => j.status === 'done');
        if (done.length > maxDone) {
            const drop = new Set(done.sort((a, b) => a.finishedAt - b.finishedAt).slice(0, done.length - maxDone).map((j) => j.id));
            jobs = jobs.filter((j) => !drop.has(j.id));
        }
    }

    const queue = {
        register(type, handler) { handlers.set(type, handler); return queue; },

        async enqueue(type, payload = {}, { runAt = null, maxAttempts = policy.maxAttempts, id = null, dedupeKey = null } = {}) {
            await load();
            if (!type) throw new Error('job type is required');
            if (dedupeKey) {
                const existing = jobs.find((j) => j.dedupeKey === dedupeKey && ['pending', 'leased'].includes(j.status));
                if (existing) return existing;
            }
            const job = { id: id || crypto.randomUUID(), type, payload, status: 'pending', attempts: 0, maxAttempts, stalls: 0, runAt: runAt || now(), createdAt: now(), updatedAt: now(), lease: null, lastError: null, finishedAt: null, result: null, dedupeKey };
            jobs.push(job);
            emit('enqueued', job);
            await persist();
            return job;
        },

        /** Leases the next due pending job for `workerId`; null when nothing is due. */
        async claim(workerId, { types = null } = {}) {
            await load();
            const t = now();
            const due = jobs.filter((j) => j.status === 'pending' && j.runAt <= t && (!types || types.includes(j.type))).sort((a, b) => a.runAt - b.runAt || a.createdAt - b.createdAt);
            const job = due[0];
            if (!job) return null;
            job.status = 'leased';
            job.lease = { owner: workerId, acquiredAt: t, expiresAt: t + leaseMs };
            job.attempts += 1;
            job.updatedAt = t;
            emit('leased', job, { owner: workerId });
            await persist();
            return job;
        },

        /** Extends the lease; refused when the lease is gone or owned by someone else. */
        async heartbeat(jobId, workerId) {
            await load();
            const job = jobs.find((j) => j.id === jobId);
            if (!job || job.status !== 'leased' || !job.lease || job.lease.owner !== workerId) return false;
            job.lease.expiresAt = now() + leaseMs;
            job.updatedAt = now();
            await persist();
            return true;
        },

        async complete(jobId, workerId, result = null) {
            await load();
            const job = jobs.find((j) => j.id === jobId);
            if (!job) throw new Error(`job ${jobId} not found`);
            if (job.status !== 'leased' || job.lease.owner !== workerId) { const e = new Error(`job ${jobId} is not leased by ${workerId}`); e.code = 'LEASE_LOST'; throw e; }
            job.status = 'done'; job.result = result; job.finishedAt = now(); job.updatedAt = now(); job.lease = null;
            emit('done', job);
            trimDone();
            await persist();
            return job;
        },

        async fail(jobId, workerId, error) {
            await load();
            const job = jobs.find((j) => j.id === jobId);
            if (!job) throw new Error(`job ${jobId} not found`);
            if (job.status !== 'leased' || job.lease.owner !== workerId) { const e = new Error(`job ${jobId} is not leased by ${workerId}`); e.code = 'LEASE_LOST'; throw e; }
            job.lastError = error && error.message ? error.message : String(error);
            job.lease = null; job.updatedAt = now();
            if (job.attempts >= job.maxAttempts) { job.status = 'dead'; job.finishedAt = now(); emit('dead', job, { reason: 'max attempts' }); }
            else { job.status = 'pending'; job.runAt = now() + backoffFor(job.attempts); emit('retry', job, { attempt: job.attempts, nextRunAt: job.runAt }); }
            await persist();
            return job;
        },

        /** 917: leased jobs whose lease expired go back to pending (or dead after maxStalls). */
        async recoverStalled() {
            await load();
            const t = now();
            const recovered = [];
            for (const job of jobs) {
                if (job.status !== 'leased' || !job.lease || job.lease.expiresAt > t) continue;
                job.stalls += 1;
                const owner = job.lease.owner;
                job.lease = null; job.updatedAt = t;
                if (job.stalls >= maxStalls) { job.status = 'dead'; job.finishedAt = t; job.lastError = `stalled ${job.stalls} times (last worker ${owner})`; emit('dead', job, { reason: 'stalled' }); }
                else { job.status = 'pending'; job.runAt = t; emit('recovered', job, { owner, stalls: job.stalls }); }
                recovered.push({ id: job.id, type: job.type, owner, stalls: job.stalls, status: job.status });
            }
            if (recovered.length) await persist();
            return recovered;
        },

        /** Runs up to `max` due jobs through their handlers; returns what happened. */
        async tick({ workerId = `worker-${process.pid}`, max = 10 } = {}) {
            await load();
            const recovered = await queue.recoverStalled();
            const ran = [];
            for (let i = 0; i < max; i += 1) {
                const job = await queue.claim(workerId, { types: [...handlers.keys()] });
                if (!job) break;
                const handler = handlers.get(job.type);
                try {
                    const result = await handler(job.payload, { job, heartbeat: () => queue.heartbeat(job.id, workerId) });
                    await queue.complete(job.id, workerId, result === undefined ? null : result);
                    ran.push({ id: job.id, type: job.type, status: 'done' });
                } catch (error) {
                    if (error && error.code === 'LEASE_LOST') { ran.push({ id: job.id, type: job.type, status: 'lease-lost' }); continue; }
                    const after = await queue.fail(job.id, workerId, error);
                    ran.push({ id: job.id, type: job.type, status: after.status, error: after.lastError });
                }
            }
            return { recovered, ran };
        },

        async list({ status = null, type = null } = {}) { await load(); return jobs.filter((j) => (!status || j.status === status) && (!type || j.type === type)).map((j) => ({ ...j })); },
        async get(id) { await load(); return jobs.find((j) => j.id === id) || null; },
        async retryDead(id) {
            await load();
            const job = jobs.find((j) => j.id === id);
            if (!job || job.status !== 'dead') return null;
            job.status = 'pending'; job.attempts = 0; job.stalls = 0; job.runAt = now(); job.finishedAt = null; job.updatedAt = now();
            await persist();
            return job;
        },
        async stats() {
            await load();
            const by = { pending: 0, leased: 0, done: 0, dead: 0 };
            for (const j of jobs) by[j.status] = (by[j.status] || 0) + 1;
            const t = now();
            return { ...by, total: jobs.length, due: jobs.filter((j) => j.status === 'pending' && j.runAt <= t).length, oldestPendingAgeMs: jobs.filter((j) => j.status === 'pending').reduce((m, j) => Math.max(m, t - j.createdAt), 0), handlers: [...handlers.keys()], policy, leaseMs };
        },
        events: () => events.slice(),
        start(intervalMs = 1000, options = {}) {
            if (timer) return queue;
            timer = setInterval(() => { queue.tick(options).catch((error) => { if (logger) logger.error('job tick failed', { message: error.message }); }); }, intervalMs);
            if (timer.unref) timer.unref();
            return queue;
        },
        stop() { clearInterval(timer); timer = null; }
    };
    return queue;
}

module.exports = { createJobQueue, DEFAULT_RETRY };
