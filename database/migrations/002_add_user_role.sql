-- ==============================================================================
-- Migration: 002_add_user_role.sql
-- Description: Add role column to users table for RBAC (admin vs device_system)
-- Target Engine: MariaDB 11.4+ (InnoDB, utf8mb4)
-- ==============================================================================

ALTER TABLE users
ADD COLUMN role ENUM('admin', 'device_system') NOT NULL DEFAULT 'admin' AFTER nama;
