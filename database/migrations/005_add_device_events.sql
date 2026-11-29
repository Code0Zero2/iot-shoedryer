-- ==============================================================================
-- Migration: 005_add_device_events.sql
-- Description: Create persistent device_events table for storing device and
--              session lifecycle activity events with deduplication support.
-- Target Engine: MariaDB 11.4+ (InnoDB, utf8mb4)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS device_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id VARCHAR(64) NOT NULL,
    event_key VARCHAR(128) NOT NULL,
    session_uuid VARCHAR(36) NULL DEFAULT NULL,
    jenis VARCHAR(32) NOT NULL,
    teks VARCHAR(255) NOT NULL,
    waktu DATETIME NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_device_events_device FOREIGN KEY (device_id)
        REFERENCES devices(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT uq_device_events_device_event_key UNIQUE (device_id, event_key),
    INDEX idx_device_events_device_waktu (device_id, waktu DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
