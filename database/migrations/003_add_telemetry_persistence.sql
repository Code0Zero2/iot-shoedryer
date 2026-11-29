-- ==============================================================================
-- Migration: 003_add_telemetry_persistence.sql
-- Description: Add message_id and session_uuid to telemetry_logs, unique constraint
--              for QoS 1 deduplication, and indexes for query optimization.
-- Target Engine: MariaDB 11.4+ (InnoDB, utf8mb4)
-- ==============================================================================

-- 1. Add message_id and session_uuid columns to telemetry_logs
ALTER TABLE telemetry_logs
    ADD COLUMN message_id VARCHAR(64) NULL AFTER device_id,
    ADD COLUMN session_uuid VARCHAR(36) NULL AFTER session_id;

-- 2. Add unique constraint on (device_id, message_id) to prevent duplicate QoS 1 deliveries
ALTER TABLE telemetry_logs
    ADD CONSTRAINT uq_telemetry_logs_device_message UNIQUE (device_id, message_id);

-- 3. Add index on (session_uuid, waktu) for efficient querying of telemetry by session UUID
ALTER TABLE telemetry_logs
    ADD INDEX idx_telemetry_logs_session_uuid_time (session_uuid, waktu);

-- 4. Add composite index on drying_sessions (device_id, mulai DESC) for efficient history pagination
ALTER TABLE drying_sessions
    ADD INDEX idx_drying_sessions_device_mulai (device_id, mulai DESC);
