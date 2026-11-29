-- ==============================================================================
-- Migration: 004_add_session_lifecycle_metadata.sql
-- Description: Add alasan_akhir to drying_sessions and create persistent table
--              pending_session_starts for user attribution and restart recovery.
-- Target Engine: MariaDB 11.4+ (InnoDB, utf8mb4)
-- ==============================================================================

-- 1. Add alasan_akhir column to drying_sessions
ALTER TABLE drying_sessions
    ADD COLUMN alasan_akhir ENUM(
        'selesai_normal',
        'stop_manual',
        'sensor_fault',
        'overheat',
        'mqtt_disconnect',
        'backend_restart',
        'unknown'
    ) NULL DEFAULT NULL AFTER status_akhir;

-- 2. Create pending_session_starts table to persist pending session attribution
CREATE TABLE IF NOT EXISTS pending_session_starts (
    session_uuid VARCHAR(36) PRIMARY KEY,
    device_id VARCHAR(64) NOT NULL,
    id_pengguna INT NOT NULL,
    suhu_target INT NOT NULL,
    source ENUM('web', 'physical_button') NOT NULL,
    requested_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    CONSTRAINT fk_pending_starts_device FOREIGN KEY (device_id)
        REFERENCES devices(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT fk_pending_starts_user FOREIGN KEY (id_pengguna)
        REFERENCES users(id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    INDEX idx_pending_starts_device_expires (device_id, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
