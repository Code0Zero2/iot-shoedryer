/**
 * Database Seed: 002_seed_simulator_device.js
 * Description: Idempotent seed script to register Virtual ESP32 Shoe Dryer Simulator (shoe-dryer-sim-01).
 * Usage: node database/seeds/002_seed_simulator_device.js
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });
const mysql = require("mysql2/promise");

async function runSeed() {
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
        console.log("Starting simulator device seed...");

        const simulatorDeviceId = "shoe-dryer-sim-01";
        const simulatorDeviceName = "Simulator ESP32 (Virtual)";

        const [existing] = await connection.query(
            "SELECT id, nama FROM devices WHERE id = ? LIMIT 1",
            [simulatorDeviceId]
        );

        if (existing.length === 0) {
            await connection.query(
                "INSERT INTO devices (id, nama) VALUES (?, ?)",
                [simulatorDeviceId, simulatorDeviceName]
            );
            console.log(`[SEED] Simulator device '${simulatorDeviceId}' ('${simulatorDeviceName}') created successfully.`);
        } else {
            // Pastikan nama perangkat terbarui secara konsisten
            await connection.query(
                "UPDATE devices SET nama = ? WHERE id = ?",
                [simulatorDeviceName, simulatorDeviceId]
            );
            console.log(`[SEED] Simulator device '${simulatorDeviceId}' already exists. Name verified.`);
        }

        console.log("Simulator device seed completed successfully.");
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
