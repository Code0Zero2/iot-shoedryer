-- ==============================================================================
-- Migration: 001_initial_schema.sql
-- Description: Initial schema for IoT Shoe Dryer database
-- Target Engine: MariaDB 11.4+ (InnoDB, utf8mb4)
-- ==============================================================================

-- 1. Table: users
CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(191) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    nama VARCHAR(100) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Table: devices
CREATE TABLE IF NOT EXISTS devices (
    id VARCHAR(64) PRIMARY KEY,
    nama VARCHAR(100) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Table: drying_sessions
CREATE TABLE IF NOT EXISTS drying_sessions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    id_pengguna INT NOT NULL,
    device_id VARCHAR(64) NOT NULL,
    session_uuid VARCHAR(36) NOT NULL UNIQUE,
    suhu_target INT NOT NULL,
    status_akhir ENUM('berjalan', 'selesai', 'dibatalkan') NOT NULL DEFAULT 'berjalan',
    mulai DATETIME NOT NULL,
    selesai DATETIME NULL,
    kelembapan_awal DECIMAL(5,2) NULL,
    kelembapan_akhir DECIMAL(5,2) NULL,
    sempat_terputus TINYINT(1) NOT NULL DEFAULT 0,
    durasi_detik INT NOT NULL DEFAULT 0,
    CONSTRAINT fk_drying_sessions_user FOREIGN KEY (id_pengguna)
        REFERENCES users(id)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT fk_drying_sessions_device FOREIGN KEY (device_id)
        REFERENCES devices(id)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Table: telemetry_logs
CREATE TABLE IF NOT EXISTS telemetry_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id VARCHAR(64) NOT NULL,
    session_id INT NULL,
    waktu DATETIME NOT NULL,
    suhu_ruang DECIMAL(5,2) NULL,
    kelembapan DECIMAL(5,2) NULL,
    suhu_pemanas DECIMAL(5,2) NULL,
    CONSTRAINT fk_telemetry_logs_device FOREIGN KEY (device_id)
        REFERENCES devices(id)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT fk_telemetry_logs_session FOREIGN KEY (session_id)
        REFERENCES drying_sessions(id)
        ON DELETE SET NULL
        ON UPDATE CASCADE,
    INDEX idx_telemetry_logs_device_time (device_id, waktu),
    INDEX idx_telemetry_logs_session_time (session_id, waktu)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
