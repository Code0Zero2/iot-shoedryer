const defaultDb = require("../database/db");
const { mqttEvents } = require("../mqtt/mqttClient");

let dbPool = defaultDb;

const DUPLICATE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 menit
const ALLOWED_EVENT_TYPES = ["mulai", "pemanas", "selesai", "putus", "sambung", "restart"];

// Cache deduplikasi in-memory: "deviceId:eventKey" -> expiry_timestamp_ms
const recentEventKeys = new Map();

// State terakhir perangkat untuk mendeteksi transisi state dari telemetri
// deviceId -> { systemState: string, sessionUuid: string | null }
const lastDeviceState = new Map();

let isRegistered = false;

/**
 * Format input waktu ke format MariaDB DATETIME UTC (YYYY-MM-DD HH:MM:SS)
 */
function formatUtcDateTime(dateInput) {
    if (!dateInput) {
        throw new Error("Missing date input for event timestamp conversion.");
    }

    let d;
    if (dateInput instanceof Date) {
        d = dateInput;
    } else if (typeof dateInput === "number") {
        d = new Date(dateInput);
    } else {
        const str = String(dateInput).trim();
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
            d = new Date(str.replace(" ", "T") + "Z");
        } else {
            d = new Date(str);
        }
    }

    if (!Number.isFinite(d.getTime())) {
        throw new Error(`Invalid event timestamp: ${dateInput}`);
    }

    return d.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Konversi nilai DATETIME dari database atau string ke ISO 8601 UTC string
 */
function toIsoUtcString(val) {
    if (!val) return null;
    if (val instanceof Date) {
        return val.toISOString();
    }
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
        return new Date(str.replace(" ", "T") + "Z").toISOString();
    }
    const d = new Date(str);
    return Number.isFinite(d.getTime()) ? d.toISOString() : str;
}

/**
 * Bersihkan cache deduplikasi event yang sudah kedaluwarsa
 */
function cleanupRecentEvents(now = Date.now()) {
    for (const [key, expiresAt] of recentEventKeys.entries()) {
        if (now >= expiresAt) {
            recentEventKeys.delete(key);
        }
    }
}

/**
 * Simpan satu event perangkat secara idempotent ke tabel device_events
 */
async function recordEvent({ deviceId, eventKey, sessionUuid = null, jenis, teks, waktu }) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid deviceId for event.");
    }
    if (!eventKey || typeof eventKey !== "string" || !eventKey.trim()) {
        throw new Error("Invalid eventKey for event.");
    }
    if (!jenis || typeof jenis !== "string" || !jenis.trim()) {
        throw new Error("Invalid jenis for event.");
    }
    if (!teks || typeof teks !== "string" || !teks.trim()) {
        throw new Error("Invalid teks for event.");
    }

    const cleanDeviceId = deviceId.trim();
    const cleanEventKey = eventKey.trim().slice(0, 128);
    const cleanJenis = ALLOWED_EVENT_TYPES.includes(jenis.trim()) ? jenis.trim() : "mulai";
    const cleanTeks = teks.trim().slice(0, 255);
    const cleanSessionUuid = sessionUuid ? String(sessionUuid).trim().slice(0, 36) : null;
    const formattedWaktu = formatUtcDateTime(waktu || new Date());

    const now = Date.now();
    cleanupRecentEvents(now);

    const dedupKey = `${cleanDeviceId}:${cleanEventKey}`;
    if (recentEventKeys.has(dedupKey)) {
        return { status: "duplicate", event_key: cleanEventKey };
    }

    recentEventKeys.set(dedupKey, now + DUPLICATE_CACHE_TTL_MS);

    const query = `
        INSERT INTO device_events (
            device_id,
            event_key,
            session_uuid,
            jenis,
            teks,
            waktu
        ) VALUES (?, ?, ?, ?, ?, ?)
    `;

    try {
        const [result] = await dbPool.query(query, [
            cleanDeviceId,
            cleanEventKey,
            cleanSessionUuid,
            cleanJenis,
            cleanTeks,
            formattedWaktu
        ]);

        return {
            status: "inserted",
            id: result?.insertId || null,
            event_key: cleanEventKey
        };
    } catch (err) {
        if (err.code === "ER_DUP_ENTRY" || err.errno === 1062) {
            return { status: "duplicate", event_key: cleanEventKey };
        }
        // Jika gagal karena error database lain, hapus dari cache agar dapat dicoba ulang bila perlu
        recentEventKeys.delete(dedupKey);
        throw err;
    }
}

/**
 * Tangani transisi state perangkat dari telemetri tervalidasi
 */
async function handleTelemetryEvent(telemetry) {
    if (!telemetry || !telemetry.device_id) return;

    const deviceId = telemetry.device_id.trim();
    const rawSystemState = telemetry.state?.system;
    const systemState = typeof rawSystemState === "string" ? rawSystemState.trim().toUpperCase() : "";
    const sessionUuid = telemetry.session_id ? String(telemetry.session_id).trim() : null;
    const measuredAt = telemetry.measured_at || new Date().toISOString();
    const messageId = telemetry.message_id ? String(telemetry.message_id).trim() : Date.now().toString();

    const prev = lastDeviceState.get(deviceId) || { systemState: null, sessionUuid: null };

    // Update state terakhir di memori
    // Saat telemetri menunjukkan systemState === "IDLE", reset sessionUuid menjadi null agar state standby bersih
    const currentSessionUuid = systemState === "IDLE" ? null : (sessionUuid || prev.sessionUuid);

    lastDeviceState.set(deviceId, {
        systemState,
        sessionUuid: currentSessionUuid
    });

    // 1. Transisi mulai sesi pengeringan (DRYING)
    if (systemState === "DRYING" && sessionUuid) {
        if (prev.systemState !== "DRYING" || prev.sessionUuid !== sessionUuid) {
            const targetTemp = telemetry.state?.temperature_target || 45;
            await recordEvent({
                deviceId,
                eventKey: `session_start:${sessionUuid}`,
                sessionUuid,
                jenis: "mulai",
                teks: `Sesi dimulai dengan mode ${targetTemp} °C`,
                waktu: measuredAt
            });
        }
        return;
    }

    // 2. Transisi selesai pengeringan (DONE)
    if (systemState === "DONE" && prev.systemState === "DRYING") {
        const activeUuid = sessionUuid || prev.sessionUuid;
        const humidity = telemetry.sensors?.humidity;
        const humText = Number.isFinite(humidity) ? ` (kelembapan akhir ${Math.round(humidity)}%)` : "";
        await recordEvent({
            deviceId,
            eventKey: `session_done:${activeUuid || messageId}`,
            sessionUuid: activeUuid,
            jenis: "selesai",
            teks: `Sesi pengeringan selesai${humText}`,
            waktu: measuredAt
        });
        return;
    }

    // 3. Transisi proteksi keselamatan OVERHEAT
    if (systemState === "OVERHEAT" && prev.systemState !== "OVERHEAT") {
        const activeUuid = sessionUuid || (prev.systemState === "DRYING" ? prev.sessionUuid : null);
        await recordEvent({
            deviceId,
            eventKey: `fault_overheat:${activeUuid || messageId}`,
            sessionUuid: activeUuid || null,
            jenis: "putus",
            teks: "Pengeringan dihentikan: suhu pemanas berlebih (OVERHEAT)",
            waktu: measuredAt
        });
        return;
    }

    // 4. Transisi proteksi keselamatan ERROR_SENSOR
    if (systemState === "ERROR_SENSOR" && prev.systemState !== "ERROR_SENSOR") {
        const activeUuid = sessionUuid || (prev.systemState === "DRYING" ? prev.sessionUuid : null);
        await recordEvent({
            deviceId,
            eventKey: `fault_sensor:${activeUuid || messageId}`,
            sessionUuid: activeUuid || null,
            jenis: "putus",
            teks: "Pengeringan dihentikan: gangguan pembacaan sensor (ERROR_SENSOR)",
            waktu: measuredAt
        });
    }
}

/**
 * Tangani event ACK command dari perangkat
 */
async function handleCommandAckEvent(eventPayload) {
    if (!eventPayload || !eventPayload.command || !eventPayload.ack) return;
    const { command, ack } = eventPayload;
    const deviceId = ack.device_id?.trim() || command.device_id?.trim();
    const ackId = ack.ack_id?.trim();
    if (!deviceId || !ackId) return;

    const waktu = ack.acknowledged_at || new Date().toISOString();
    const sessionUuid = ack.session_id || command.session_id || null;

    if (ack.status === "applied" && command.type === "set_mode") {
        const target = command.data?.temperature_target || 45;
        await recordEvent({
            deviceId,
            eventKey: `ack_mode:${ackId}`,
            sessionUuid,
            jenis: "pemanas",
            teks: `Mode target suhu diatur ke ${target} °C`,
            waktu
        });
    } else if (ack.status === "applied" && command.type === "stop_drying") {
        await recordEvent({
            deviceId,
            eventKey: `ack_stop:${ackId}`,
            sessionUuid,
            jenis: "selesai",
            teks: "Perintah hentikan sesi diterapkan perangkat",
            waktu
        });
    } else if (ack.status === "rejected" || ack.status === "failed") {
        await recordEvent({
            deviceId,
            eventKey: `ack_${ack.status}:${ackId}`,
            sessionUuid,
            jenis: "putus",
            teks: `Perintah ${command.type} ditolak perangkat (${ack.status})`,
            waktu
        });
    }
}

/**
 * Tangani event permintaan tombol fisik dari perangkat
 */
async function handleRequestProcessedEvent(request) {
    if (!request || !request.device_id || !request.request_id) return;
    const deviceId = request.device_id.trim();
    const requestId = request.request_id.trim();
    const waktu = request.requested_at || request.received_at || new Date().toISOString();

    if (request.type === "start_drying") {
        const target = request.data?.temperature_target || 45;
        await recordEvent({
            deviceId,
            eventKey: `req_start:${requestId}`,
            sessionUuid: null,
            jenis: "mulai",
            teks: `Permintaan mulai dari tombol fisik (${target} °C)`,
            waktu
        });
    } else if (request.type === "stop_drying") {
        await recordEvent({
            deviceId,
            eventKey: `req_stop:${requestId}`,
            sessionUuid: null,
            jenis: "selesai",
            teks: "Permintaan hentikan sesi dari tombol fisik",
            waktu
        });
    } else if (request.type === "set_mode") {
        const target = request.data?.temperature_target || 45;
        await recordEvent({
            deviceId,
            eventKey: `req_mode:${requestId}`,
            sessionUuid: null,
            jenis: "pemanas",
            teks: `Permintaan ubah mode suhu dari tombol fisik (${target} °C)`,
            waktu
        });
    }
}

/**
 * Tangani payload langsung dari topik MQTT shoe-dryer/v1/{device_id}/event jika tersedia
 */
async function handleDirectMqttEvent(payload) {
    if (!payload || typeof payload !== "object" || !payload.device_id) return;
    const deviceId = String(payload.device_id).trim();
    const eventId = payload.event_id || payload.message_id;
    if (!eventId || typeof eventId !== "string" || !eventId.trim()) return;

    const rawJenis = payload.jenis || payload.type || "mulai";
    const rawTeks = payload.teks || payload.message;
    if (!rawTeks || typeof rawTeks !== "string" || !rawTeks.trim()) return;

    const waktu = payload.waktu || payload.occurred_at || payload.measured_at || new Date().toISOString();
    const sessionUuid = payload.session_id || payload.session_uuid || null;

    await recordEvent({
        deviceId,
        eventKey: `mqtt_event:${eventId.trim()}`,
        sessionUuid,
        jenis: String(rawJenis).trim(),
        teks: rawTeks.trim(),
        waktu
    });
}

/**
 * Ambil daftar riwayat event perangkat dari database
 */
async function getDeviceEvents(deviceId, limit = 20) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid deviceId.");
    }

    const cleanDeviceId = deviceId.trim();
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));

    const query = `
        SELECT
            id,
            device_id,
            event_key,
            session_uuid,
            jenis,
            teks,
            waktu
        FROM device_events
        WHERE device_id = ?
        ORDER BY waktu DESC, id DESC
        LIMIT ?
    `;

    const [rows] = await dbPool.query(query, [cleanDeviceId, safeLimit]);

    return (rows || []).map((row) => ({
        id: Number(row.id),
        device_id: row.device_id,
        session_uuid: row.session_uuid || null,
        waktu: toIsoUtcString(row.waktu),
        jenis: row.jenis,
        teks: row.teks
    }));
}

/**
 * Daftarkan listener event perangkat pada mqttEvents (hanya satu kali)
 */
function registerEventHandler() {
    if (isRegistered) {
        console.warn("[EventService] Event handler is already registered. Skipping.");
        return;
    }

    mqttEvents.on("telemetry_processed", (telemetry) => {
        handleTelemetryEvent(telemetry).catch((err) => {
            console.error(`[EventService] Error recording telemetry event for ${telemetry?.device_id}:`, err.message);
        });
    });

    mqttEvents.on("command_acknowledged", (payload) => {
        handleCommandAckEvent(payload).catch((err) => {
            console.error("[EventService] Error recording command ACK event:", err.message);
        });
    });

    mqttEvents.on("request_processed", (request) => {
        handleRequestProcessedEvent(request).catch((err) => {
            console.error(`[EventService] Error recording physical request event for ${request?.device_id}:`, err.message);
        });
    });

    mqttEvents.on("event", (payload) => {
        handleDirectMqttEvent(payload).catch((err) => {
            console.error(`[EventService] Error recording direct MQTT event for ${payload?.device_id}:`, err.message);
        });
    });

    isRegistered = true;
    console.log("Device event handler registered successfully.");
}

/**
 * Helper pengujian: bersihkan state in-memory
 */
function clearEventServiceState() {
    recentEventKeys.clear();
    lastDeviceState.clear();
}

/**
 * Helper pengujian: ganti database pool
 */
function setDatabasePool(customPool) {
    dbPool = customPool || defaultDb;
}

module.exports = {
    recordEvent,
    getDeviceEvents,
    handleTelemetryEvent,
    handleCommandAckEvent,
    handleRequestProcessedEvent,
    handleDirectMqttEvent,
    registerEventHandler,
    clearEventServiceState,
    setDatabasePool,
    formatUtcDateTime,
    toIsoUtcString,
    lastDeviceState
};
