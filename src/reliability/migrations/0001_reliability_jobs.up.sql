-- Persistent background job queue (items 915-917) when PostgreSQL is in use.
CREATE TABLE IF NOT EXISTS reliability_jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | leased | done | dead
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    lease_owner TEXT,
    lease_expires_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS reliability_jobs_due_idx ON reliability_jobs (status, run_at);
CREATE INDEX IF NOT EXISTS reliability_jobs_lease_idx ON reliability_jobs (lease_expires_at) WHERE status = 'leased';
