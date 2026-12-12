-- ============================================================================
-- MIGRATION 002: Security Audit Logging, Rate Limiting, Pending Confirmations,
--                and WhatsApp Webhook Deduplication (PURELY ADDITIVE)
--
-- Does NOT drop or alter any existing PantryPulse tables, views, or functions.
-- Run manually against Neon PostgreSQL after reviewing.
-- ============================================================================

-- 1. Immutable security & mutation audit log
CREATE TABLE IF NOT EXISTS public.security_audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor_type VARCHAR(30) NOT NULL CHECK (actor_type IN ('web_session', 'whatsapp', 'chatgpt', 'system')),
    actor_id VARCHAR(120) NOT NULL,
    action VARCHAR(80) NOT NULL,
    target_type VARCHAR(50),
    target_id VARCHAR(120),
    status VARCHAR(20) NOT NULL CHECK (status IN ('success', 'denied', 'failed', 'pending')),
    details_json JSONB NOT NULL DEFAULT '{}'::JSONB,
    ip_address VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_audit_occurred_at
    ON public.security_audit_log (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_status
    ON public.security_audit_log (action, status, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor
    ON public.security_audit_log (actor_type, actor_id, occurred_at DESC);

-- 2. Short-lived server-side confirmation tokens for consequential write/void actions
CREATE TABLE IF NOT EXISTS public.pending_confirmations (
    token VARCHAR(64) PRIMARY KEY,
    channel VARCHAR(20) NOT NULL CHECK (channel IN ('whatsapp', 'chatgpt', 'web')),
    actor_id VARCHAR(120) NOT NULL,
    action_type VARCHAR(50) NOT NULL CHECK (
        action_type IN ('set_product_utilization', 'create_refill_receipt', 'request_receipt_void')
    ),
    summary TEXT NOT NULL,
    payload_json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pending_conf_actor_active
    ON public.pending_confirmations (channel, actor_id, expires_at DESC)
    WHERE confirmed_at IS NULL AND cancelled_at IS NULL;

-- 3. WhatsApp webhook message deduplication (prevents duplicate execution on Meta retries)
CREATE TABLE IF NOT EXISTS public.whatsapp_processed_messages (
    message_id VARCHAR(160) PRIMARY KEY,
    sender_phone VARCHAR(32) NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(30) NOT NULL DEFAULT 'processing'
);

CREATE INDEX IF NOT EXISTS idx_wa_processed_received_at
    ON public.whatsapp_processed_messages (received_at DESC);

-- 4. Stateless serverless rate-limiting buckets
CREATE TABLE IF NOT EXISTS public.api_rate_limits (
    bucket_key VARCHAR(160) PRIMARY KEY,
    window_start TIMESTAMPTZ NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 1 CHECK (request_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
    ON public.api_rate_limits (window_start);
