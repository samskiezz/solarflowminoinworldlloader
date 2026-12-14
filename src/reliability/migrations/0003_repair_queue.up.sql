-- Data repair review queue (914): findings from consistency checks waiting for a human decision.
CREATE TABLE IF NOT EXISTS reliability_repair_queue (
    id TEXT PRIMARY KEY,
    check_id TEXT NOT NULL,
    table_name TEXT,
    description TEXT NOT NULL,
    rows JSONB NOT NULL DEFAULT '[]'::jsonb,
    proposed_fix TEXT,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | applied
    reviewer TEXT,
    review_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at TIMESTAMPTZ,
    applied_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS reliability_repair_queue_status_idx ON reliability_repair_queue (status, created_at);
