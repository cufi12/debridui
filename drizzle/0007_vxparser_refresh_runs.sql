CREATE TABLE IF NOT EXISTS vxparser_refresh_runs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('started', 'succeeded', 'failed')),
    source text NOT NULL CHECK (source IN ('admin', 'github_actions')),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    item_count integer CHECK (item_count IS NULL OR item_count >= 0),
    error_code text CHECK (error_code IS NULL OR length(error_code) <= 80),
    created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS vxparser_refresh_runs_created_idx
    ON vxparser_refresh_runs (created_at DESC);
--> statement-breakpoint
COMMENT ON TABLE vxparser_refresh_runs IS
    'VXParser operational refresh metadata only; no playlist contents, credentials, stream URLs, or user data.';
