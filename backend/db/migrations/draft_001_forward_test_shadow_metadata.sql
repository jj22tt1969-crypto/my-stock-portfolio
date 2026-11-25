-- ============================================================================
-- STEP 4B-3A MANUAL MIGRATION DRAFT (DO NOT AUTO-EXECUTE)
-- Table: forward_test_shadow_metadata (Additive Only — No changes to forward_test_signals)
-- Schema Version: d0_shadow_meta_v2
-- Pre-requisite before running in STEP 4B-3B / Production:
--   1. Explicit user approval
--   2. SQLite Online Backup API backup (dev) / pg_dump or Supabase snapshot (prod)
--   3. Feature flag ENABLE_FORWARD_TEST_SHADOW_METADATA remains False until verified
-- ============================================================================

-- ----------------------------------------------------------------------------
-- [SECTION A] SQLite Draft DDL (Development: backend/data/portfolio.db)
-- Note: Enable `PRAGMA foreign_keys = ON;` on connections enforcing FK.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS forward_test_shadow_metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL,
    ticker TEXT NOT NULL,
    asset_type TEXT NOT NULL,
    signal_date TEXT NOT NULL,
    engine_version TEXT NOT NULL,
    git_sha TEXT,
    schema_version TEXT NOT NULL DEFAULT 'd0_shadow_meta_v2',
    provenance_type TEXT NOT NULL,
    independent_live_eligible INTEGER NOT NULL DEFAULT 0,
    reproducibility_level TEXT NOT NULL,
    d0_evaluated_at TEXT NOT NULL,
    data_collected_at TEXT,
    price_data_as_of TEXT,
    flow_data_as_of TEXT,
    tradability_fetched_at TEXT,
    legacy_action TEXT NOT NULL,
    trend_filter_status TEXT,
    return_rate REAL,
    has_position INTEGER,
    shadow_p1_action TEXT,
    shadow_p2_action TEXT,
    shadow_v2_stock_action TEXT,
    shadow_v2_etf_policy_b TEXT,
    shadow_v2_etf_policy_c TEXT,
    risk_level TEXT,
    rule_applicability TEXT,
    evaluation_status TEXT NOT NULL,
    etf_category TEXT,
    investment_purpose TEXT NOT NULL DEFAULT 'UNKNOWN',
    purpose_inferred INTEGER NOT NULL DEFAULT 0,
    tradability_status TEXT,
    execution_feasibility TEXT,
    tradability_status_source TEXT,
    tradability_status_as_of TEXT,
    tradability_cache_used INTEGER,
    tradability_is_stale INTEGER,
    reason_codes_json TEXT,
    indicators_evidence_json TEXT,
    tradability_detail_json TEXT,
    ohlc_20d_compact_json TEXT,
    legacy_ref_json TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(signal_id, engine_version),
    FOREIGN KEY (signal_id) REFERENCES forward_test_signals(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ft_shadow_signal_id
    ON forward_test_shadow_metadata(signal_id);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_ticker_date
    ON forward_test_shadow_metadata(ticker, signal_date);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_engine_ver
    ON forward_test_shadow_metadata(engine_version);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_provenance
    ON forward_test_shadow_metadata(provenance_type, independent_live_eligible);

-- ----------------------------------------------------------------------------
-- [SECTION B] PostgreSQL Draft DDL (Production: Supabase — DO NOT RUN HERE)
-- ----------------------------------------------------------------------------
/*
CREATE TABLE IF NOT EXISTS forward_test_shadow_metadata (
    id SERIAL PRIMARY KEY,
    signal_id INTEGER NOT NULL REFERENCES forward_test_signals(id) ON DELETE CASCADE,
    ticker VARCHAR(50) NOT NULL,
    asset_type VARCHAR(20) NOT NULL,
    signal_date VARCHAR(20) NOT NULL,
    engine_version VARCHAR(64) NOT NULL,
    git_sha VARCHAR(40),
    schema_version VARCHAR(40) NOT NULL DEFAULT 'd0_shadow_meta_v2',
    provenance_type VARCHAR(30) NOT NULL,
    independent_live_eligible INTEGER NOT NULL DEFAULT 0,
    reproducibility_level VARCHAR(30) NOT NULL,
    d0_evaluated_at VARCHAR(40) NOT NULL,
    data_collected_at VARCHAR(40),
    price_data_as_of VARCHAR(40),
    flow_data_as_of VARCHAR(40),
    tradability_fetched_at VARCHAR(40),
    legacy_action VARCHAR(30) NOT NULL,
    trend_filter_status VARCHAR(40),
    return_rate DOUBLE PRECISION,
    has_position INTEGER,
    shadow_p1_action VARCHAR(40),
    shadow_p2_action VARCHAR(40),
    shadow_v2_stock_action VARCHAR(40),
    shadow_v2_etf_policy_b VARCHAR(40),
    shadow_v2_etf_policy_c VARCHAR(40),
    risk_level VARCHAR(40),
    rule_applicability VARCHAR(40),
    evaluation_status VARCHAR(40) NOT NULL,
    etf_category VARCHAR(50),
    investment_purpose VARCHAR(30) NOT NULL DEFAULT 'UNKNOWN',
    purpose_inferred INTEGER NOT NULL DEFAULT 0,
    tradability_status VARCHAR(40),
    execution_feasibility VARCHAR(40),
    tradability_status_source VARCHAR(120),
    tradability_status_as_of VARCHAR(50),
    tradability_cache_used INTEGER,
    tradability_is_stale INTEGER,
    reason_codes_json TEXT,
    indicators_evidence_json TEXT,
    tradability_detail_json TEXT,
    ohlc_20d_compact_json TEXT,
    legacy_ref_json TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(signal_id, engine_version)
);

CREATE INDEX IF NOT EXISTS idx_ft_shadow_signal_id
    ON forward_test_shadow_metadata(signal_id);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_ticker_date
    ON forward_test_shadow_metadata(ticker, signal_date);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_engine_ver
    ON forward_test_shadow_metadata(engine_version);
CREATE INDEX IF NOT EXISTS idx_ft_shadow_provenance
    ON forward_test_shadow_metadata(provenance_type, independent_live_eligible);
*/
