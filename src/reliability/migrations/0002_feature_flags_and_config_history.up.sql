-- Server-side feature flags (943, 944) and configuration change history (945).
CREATE TABLE IF NOT EXISTS reliability_feature_flags (
    name TEXT PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    rules JSONB NOT NULL DEFAULT '{}'::jsonb,
    owner TEXT,
    description TEXT,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reliability_config_history (
    id BIGSERIAL PRIMARY KEY,
    key TEXT NOT NULL,
    before JSONB,
    after JSONB,
    actor TEXT,
    reason TEXT,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS reliability_config_history_key_idx ON reliability_config_history (key, changed_at DESC);
