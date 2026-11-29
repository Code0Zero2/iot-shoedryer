const defaultDb = require("../database/db");
const { mqttEvents } = require("../mqtt/mqttClient");

let dbPool = defaultDb;

const MAX_QUEUE_SIZE = 100;
const DUPLICATE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 menit

// In-memory per-device queues: deviceId -> { queue: [], isProcessing: false }
const deviceQueues = new Map();

// In-memory per-device last measured timestamp: deviceId -> timestamp_ms
const lastRecordedTimestamps = new Map();

// In-memory message duplicate cache: "deviceId:messageId" -> expiry_timestamp_ms
const recentMessages = new Map();

let isRegistered = false;

/**
 * Format timestamp ISO 8601 ke format MariaDB DATETIME UTC (YYYY-MM-DD HH:MM:SS)
 */
function formatUtcDateTime(dateInput) {
    if (!dateInput) {
        throw new Error("Missing date input for timestamp conversion.");
    }

    const d = new Date(dateInput);
    if (!Number.isFinite(d.getTime())) {
        throw new Error(`Invalid timestamp: ${dateInput}`);
    }

    // Menggunakan toISOString() memastikan konversi selalu ke UTC
    return d.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Validasi nilai sensor: harus finite number atau null
 */
function validateSensorValue(val, fieldName) {
    if (val === null || val === undefined) {
        return null;
    }

    if (typeof val === "number" && Number.isFinite(val)) {
        return val;
    }

    throw new Error(`Invalid numeric value for sensor ${fieldName}: ${val}`);
}

/**
 * Bersihkan cache duplikasi pesan yang sudah expired
 */
function cleanupRecentMessages(now = Date.now()) {
    for (const [key, expiresAt] of recentMessages.entries()) {
        if (now >= expiresAt) {
            recentMessages.delete(key);
        }
    }
}

/**
 * Eksekusi INSERT ke tabel telemetry_logs
 */
async function insertTelemetryRecord(record) {
    const query = `
        INSERT INTO telemetry_logs (
            device_id,
            message_id,
            session_id,
            session_uuid,
            waktu,
            suhu_ruang,
            kelembapan,
            suhu_pemanas
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const params = [
        record.device_id,
        record.message_id,
        record.session_id,      // Saat ini NULL (integer FK belum terisi)
        record.session_uuid,    // UUID string dari MQTT
        record.waktu,           // UTC DATETIME string
        record.suhu_ruang,
        record.kelembapan,
        record.suhu_pemanas
    ];

    return await dbPool.query(query, params);
}

/**
 * Worker asynchronous pemroses antrean penulisan per perangkat
 */
async function processDeviceQueue(deviceId) {
    const qState = deviceQueues.get(deviceId);
    if (!qState || qState.isProcessing) {
        return;
    }

    qState.isProcessing = true;

    try {
        while (qState.queue.length > 0) {
            const item = qState.queue[0];

            try {
                await insertTelemetryRecord(item);

                // Perbarui rekor timestamp terakhir jika lebih besar
                const currentLast = lastRecordedTimestamps.get(deviceId) || 0;
                if (item.measured_at_ms > currentLast) {
                    lastRecordedTimestamps.set(deviceId, item.measured_at_ms);
                }

                if (item.resolve) {
                    item.resolve({ status: "inserted", message_id: item.message_id });
                }
            } catch (err) {
                // Tangani duplikasi secara idempotent (unique constraint violation)
                if (err.code === "ER_DUP_ENTRY" || err.errno === 1062) {
                    console.warn(
                        `[TelemetryLog] Duplicate telemetry ignored by DB constraint for ${deviceId} (message: ${item.message_id})`
                    );
                    if (item.resolve) {
                        item.resolve({ status: "duplicate", message_id: item.message_id });
                    }
                } else {
                    console.error(
                        `[TelemetryLog] Database error inserting telemetry for ${deviceId}:`,
                        err.message
                    );
                    if (item.reject) {
                        item.reject(err);
                    }
                }
            } finally {
                // Selalu keluarkan item yang telah diproses
                qState.queue.shift();
            }
        }
    } finally {
        qState.isProcessing = false;
    }
}

/**
 * Memasukkan data telemetri yang valid ke dalam antrean persistensi
 */
function logTelemetry(telemetry) {
    return new Promise((resolve, reject) => {
        if (!telemetry || typeof telemetry !== "object") {
            return reject(new Error("Invalid telemetry object."));
        }

        const deviceId = telemetry.device_id?.trim();
        if (!deviceId) {
            return reject(new Error("Missing or invalid device_id."));
        }

        const messageId = telemetry.message_id?.trim();
        if (!messageId) {
            return reject(new Error("Missing or invalid message_id."));
        }

        const measuredAtRaw = telemetry.measured_at;
        const measuredAtMs = Date.parse(measuredAtRaw);
        if (!Number.isFinite(measuredAtMs)) {
            return reject(new Error(`Invalid measured_at timestamp: ${measuredAtRaw}`));
        }

        // 1. Cek duplikasi in-memory awal
        const now = Date.now();
        cleanupRecentMessages(now);

        const dedupKey = `${deviceId}:${messageId}`;
        if (recentMessages.has(dedupKey)) {
            console.warn(`[TelemetryLog] Duplicate message_id ignored (in-memory): ${dedupKey}`);
            return resolve({ status: "duplicate", message_id: messageId });
        }
        recentMessages.set(dedupKey, now + DUPLICATE_CACHE_TTL_MS);

        // 2. Proteksi timestamp: tolak telemetry lama yang tiba out-of-order
        const lastRecorded = lastRecordedTimestamps.get(deviceId);
        if (lastRecorded !== undefined && measuredAtMs < lastRecorded) {
            console.warn(
                `[TelemetryLog] Out-of-order telemetry ignored for ${deviceId}: ${measuredAtRaw} is older than last recorded (${new Date(lastRecorded).toISOString()})`
            );
            return resolve({ status: "stale_ignored", message_id: messageId });
        }

        // 3. Validasi nilai sensor
        let suhuRuang, kelembapan, suhuPemanas;
        try {
            suhuRuang = validateSensorValue(telemetry.sensors?.temperature, "temperature");
            kelembapan = validateSensorValue(telemetry.sensors?.humidity, "humidity");
            suhuPemanas = validateSensorValue(telemetry.sensors?.heater_temperature, "heater_temperature");
        } catch (valErr) {
            return reject(valErr);
        }

        // 4. Konversi format waktu ke UTC DATETIME MariaDB
        let formattedWaktu;
        try {
            formattedWaktu = formatUtcDateTime(measuredAtMs);
        } catch (fmtErr) {
            return reject(fmtErr);
        }

        // Cek integer session_id dari activeSession jika sudah terdaftar
        let resolvedSessionId = null;
        if (telemetry.session_id) {
            try {
                const sessionService = require("./sessionService");
                const activeSession = sessionService.getActiveSession(deviceId);
                if (activeSession && activeSession.session_uuid === String(telemetry.session_id).trim()) {
                    resolvedSessionId = activeSession.id;
                }
            } catch (_) {
                // Abaikan jika module belum loaded
            }
        }

        const record = {
            device_id: deviceId,
            message_id: messageId,
            session_id: resolvedSessionId,
            session_uuid: telemetry.session_id ? String(telemetry.session_id).trim() : null,
            waktu: formattedWaktu,
            suhu_ruang: suhuRuang,
            kelembapan: kelembapan,
            suhu_pemanas: suhuPemanas,
            measured_at_ms: measuredAtMs,
            resolve,
            reject
        };

        // 5. Masukkan ke antrean per-device
        if (!deviceQueues.has(deviceId)) {
            deviceQueues.set(deviceId, { queue: [], isProcessing: false });
        }

        const qState = deviceQueues.get(deviceId);

        // Penanganan backpressure: jika antrean melebihi batas, buang telemetry terlama
        if (qState.queue.length >= MAX_QUEUE_SIZE) {
            console.warn(
                `[TelemetryLog] Queue full for ${deviceId} (${qState.queue.length} items). Dropping oldest telemetry.`
            );
            const dropped = qState.queue.shift();
            if (dropped && dropped.resolve) {
                dropped.resolve({ status: "dropped_backpressure", message_id: dropped.message_id });
            }
        }

        qState.queue.push(record);

        // Jalankan pemrosesan secara asynchronous tanpa memblokir pemanggil
        processDeviceQueue(deviceId).catch((err) => {
            console.error(`[TelemetryLog] Unhandled error in queue processor for ${deviceId}:`, err.message);
        });
    });
}

/**
 * Daftarkan handler listener pada event MQTT 'telemetry_processed'
 */
function registerTelemetryLogHandler() {
    if (isRegistered) {
        console.warn("[TelemetryLog] Telemetry log handler is already registered. Skipping.");
        return;
    }

    mqttEvents.on("telemetry_processed", (telemetry) => {
        logTelemetry(telemetry).catch((err) => {
            console.error(
                `[TelemetryLog] Error processing telemetry log for ${telemetry?.device_id}:`,
                err.message
            );
        });
    });

    isRegistered = true;
    console.log("Telemetry log handler registered successfully.");
}

/**
 * Helper untuk pengujian: reset state in-memory
 */
function clearTelemetryLogState(deviceId = null) {
    if (deviceId) {
        deviceQueues.delete(deviceId);
        lastRecordedTimestamps.delete(deviceId);
        for (const key of recentMessages.keys()) {
            if (key.startsWith(`${deviceId}:`)) {
                recentMessages.delete(key);
            }
        }
    } else {
        deviceQueues.clear();
        lastRecordedTimestamps.clear();
        recentMessages.clear();
    }
}

/**
 * Helper untuk pengujian: ganti pool database
 */
function setDatabasePool(pool) {
    dbPool = pool || defaultDb;
}

module.exports = {
    logTelemetry,
    registerTelemetryLogHandler,
    formatUtcDateTime,
    validateSensorValue,
    clearTelemetryLogState,
    setDatabasePool,
    recentMessages,
    lastRecordedTimestamps,
    deviceQueues
};
