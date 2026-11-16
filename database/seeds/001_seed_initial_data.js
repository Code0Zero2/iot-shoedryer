/**
 * Database Seed: 001_seed_initial_data.js
 * Description: Idempotent seed script to initialize admin user, default device, and device system account.
 * Usage: node database/seeds/001_seed_initial_data.js
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const mysql = require("mysql2/promise");

async function runSeed() {
    const adminEmail = process.env.ADMIN_EMAIL;
    const adminPassword = process.env.ADMIN_PASSWORD;
    const adminName = process.env.ADMIN_NAME || "Administrator";

    if (!adminEmail || !adminPassword) {
        throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD environment variables are required for seeding.");
    }

    const host = process.env.DB_HOST || "localhost";
    const port = Number(process.env.DB_PORT || 3306);
    const user = process.env.DB_USER || process.env.MARIADB_USER;
    const password = process.env.DB_PASSWORD || process.env.MARIADB_PASSWORD;
    const database = process.env.DB_DATABASE || process.env.MARIADB_DATABASE;

    console.log(`Connecting to database ${database} at ${host}:${port}...`);

    const connection = await mysql.createConnection({
        host,
        port,
        user,
        password,
        database
    });

    try {
        console.log("Starting idempotent seed...");

        // 1. Seed Admin Account
        const [adminRows] = await connection.query(
            "SELECT id, email, role FROM users WHERE email = ? LIMIT 1",
            [adminEmail.trim().toLowerCase()]
        );

        if (adminRows.length === 0) {
            const adminHash = await bcrypt.hash(adminPassword, 10);
            await connection.query(
                "INSERT INTO users (email, password_hash, nama, role) VALUES (?, ?, ?, 'admin')",
                [adminEmail.trim().toLowerCase(), adminHash, adminName]
            );
            console.log(`[SEED] Admin account '${adminEmail}' created successfully.`);
        } else {
            console.log(`[SEED] Admin account '${adminEmail}' already exists. Skipping.`);
        }

        // 2. Seed Default Device
        const defaultDeviceId = "shoe-dryer-01";
        const defaultDeviceName = "Smart Shoe Dryer #01";
        const [deviceRows] = await connection.query(
            "SELECT id FROM devices WHERE id = ? LIMIT 1",
            [defaultDeviceId]
        );

        if (deviceRows.length === 0) {
            await connection.query(
                "INSERT INTO devices (id, nama) VALUES (?, ?)",
                [defaultDeviceId, defaultDeviceName]
            );
            console.log(`[SEED] Device '${defaultDeviceId}' created successfully.`);
        } else {
            console.log(`[SEED] Device '${defaultDeviceId}' already exists. Skipping.`);
        }

        // 3. Seed Device System User (device_system role)
        const systemEmail = "device-system@shoedryer.id";
        const systemName = "Device System Service";
        const [systemRows] = await connection.query(
            "SELECT id FROM users WHERE email = ? LIMIT 1",
            [systemEmail]
        );

        if (systemRows.length === 0) {
            // Generate strong random password for system user
            const randomPassword = crypto.randomBytes(32).toString("hex");
            const systemHash = await bcrypt.hash(randomPassword, 10);
            await connection.query(
                "INSERT INTO users (email, password_hash, nama, role) VALUES (?, ?, ?, 'device_system')",
                [systemEmail, systemHash, systemName]
            );
            console.log(`[SEED] Device system user '${systemEmail}' created successfully.`);
        } else {
            console.log(`[SEED] Device system user '${systemEmail}' already exists. Skipping.`);
        }

        console.log("Seeding completed successfully.");
    } finally {
        await connection.end();
    }
}

if (require.main === module) {
    runSeed()
        .then(() => {
            console.log("Seed script finished execution.");
            process.exit(0);
        })
        .catch((err) => {
            console.error("Seed script failed:", err.message);
            process.exit(1);
        });
}

module.exports = { runSeed };
