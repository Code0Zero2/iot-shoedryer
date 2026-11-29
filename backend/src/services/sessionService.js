const defaultDb = require("../database/db");
const { mqttEvents } = require("../mqtt/mqttClient");
const { formatUtcDateTime } = require("./telemetryLogService");

let dbPool = defaultDb;

const PENDING_EXPIRY_MS = 30 * 1000; // 30 detik
const DRY_HUMIDITY_LIMIT = 25;       // batas kering normal RH <= 25%

// deviceId -> active session object { id, session_uuid, id_pengguna, device_id, suhu_target, status_akhir, mulai, kelembapan_awal, lastHumidity, lastMeasuredAt, stoppingReason, recoveredFromRestart, sempat_terputus, lastSeen }
const activeSessions = new Map();

// sessionUuid -> pending start object { sessionUuid, deviceId, userId, targetTemp, source, requestedAt, expiresAt, expiresAtMs }
const pendingStarts = new Map();

// deviceId -> sessionUuid (in-flight guard per device)
const inFlightStartsByDevice = new Map();

// deviceId -> stopping reason ("stop_manual", etc.)
const stoppingReasons = new Map();

let systemUserId = null;
let isRegistered = false;

/**
 * Parsing string tanggal ke timestamp millisecond dalam UTC secara konsisten
 */
function parseUtcDate(val) {
    if (!val) return Date.now();
    if (val instanceof Date) return val.getTime();
    if (typeof val === "number") return val;
    const str = String(val).trim();
    if (str.endsWith("Z") || str.includes("+") || (str.includes("-") && str.lastIndexOf("-") > 7)) {
        return Date.parse(str);
    }
    // Format MariaDB 'YYYY-MM-DD HH:MM:SS' tanpa penanda timezone -> parse sebagai UTC
    return Date.parse(str.replace(" ", "T") + "Z");
}

/**
 * Mengganti pool database (untuk unit testing)
 */
function setDatabasePool(pool) {
    dbPool = pool || defaultDb;
}

/**
 * Mengambil ID akun sistem (device_system) dari database
 */
async function resolveSystemUserId() {
    if (systemUserId) return systemUserId;

    try {
        const [rows] = await dbPool.query(
            "SELECT id FROM users WHERE email = 'device-system@shoedryer.id' AND role = 'device_system' LIMIT 1"
        );
        if (rows && rows.length > 0) {
            systemUserId = rows[0].id;
            return systemUserId;
        }

        const [fallbackRows] = await dbPool.query(
            "SELECT id FROM users WHERE role = 'device_system' LIMIT 1"
        );
        if (fallbackRows && fallbackRows.length > 0) {
            systemUserId = fallbackRows[0].id;
            return systemUserId;
        }

        const [anyUser] = await dbPool.query("SELECT id FROM users ORDER BY id ASC LIMIT 1");
        if (anyUser && anyUser.length > 0) {
            systemUserId = anyUser[0].id;
            return systemUserId;
        }
    } catch (err) {
        console.error("[SessionService] Failed to query system user ID from database:", err.message);
        throw err;
    }

    return systemUserId;
}

function getSystemUserId() {
    return systemUserId;
}

function setSystemUserId(id) {
    systemUserId = id;
}

/**
 * Cek apakah ada start command yang sedang in-flight untuk deviceId (dan belum kedaluwarsa)
 */
function hasInFlightStart(deviceId) {
    if (!deviceId) return false;
    const cleanDeviceId = deviceId.trim();
    const sessionUuid = inFlightStartsByDevice.get(cleanDeviceId);
    if (!sessionUuid) return false;

    const pending = pendingStarts.get(sessionUuid);
    const now = Date.now();
    if (!pending || (pending.expiresAtMs && now > pending.expiresAtMs)) {
        // Bersihkan pending start yang sudah kedaluwarsa dari memori
        if (inFlightStartsByDevice.get(cleanDeviceId) === sessionUuid) {
            inFlightStartsByDevice.delete(cleanDeviceId);
        }
        if (sessionUuid && pending) {
            pendingStarts.delete(sessionUuid);
        }
        return false;
    }

    return true;
}

/**
 * Cek apakah ada sesi DRYING yang sedang aktif untuk deviceId
 */
function hasActiveSession(deviceId) {
    if (!deviceId) return false;
    return activeSessions.has(deviceId.trim());
}

/**
 * Mengambil sesi aktif untuk deviceId
 */
function getActiveSession(deviceId) {
    if (!deviceId) return null;
    return activeSessions.get(deviceId.trim()) || null;
}

/**
 * Daftarkan pending start (disimpan ke database dan memori sebelum command MQTT dikirim)
 */
async function registerPendingStart({ sessionUuid, deviceId, userId, targetTemp, source }) {
    if (!userId) {
        userId = await resolveSystemUserId();
    }

    if (!sessionUuid || !deviceId || !userId || !targetTemp) {
        throw new Error("Missing required parameters for pending start.");
    }

    const cleanDeviceId = deviceId.trim();
    const cleanSessionUuid = sessionUuid.trim();

    // In-flight guard: tolak jika sedang in-flight (dan belum kedaluwarsa) atau sesi sudah aktif
    if (hasInFlightStart(cleanDeviceId)) {
        throw new Error(`Device ${cleanDeviceId} already has a pending start request in-flight.`);
    }
    if (activeSessions.has(cleanDeviceId)) {
        throw new Error(`Device ${cleanDeviceId} already has an active drying session.`);
    }

    const requestedAtDate = new Date();
    const expiresAtDate = new Date(requestedAtDate.getTime() + PENDING_EXPIRY_MS);
    const requestedAt = formatUtcDateTime(requestedAtDate);
    const expiresAt = formatUtcDateTime(expiresAtDate);

    const pendingItem = {
        sessionUuid: cleanSessionUuid,
        deviceId: cleanDeviceId,
        userId,
        targetTemp,
        source,
        requestedAt,
        expiresAt,
        expiresAtMs: expiresAtDate.getTime()
    };

    // Reservasi synchronous di memori SEBELUM operasi database asynchronous
    // untuk mencegah race condition dua request start bersamaan pada perangkat yang sama
    inFlightStartsByDevice.set(cleanDeviceId, cleanSessionUuid);
    pendingStarts.set(cleanSessionUuid, pendingItem);

    try {
        // 1. Simpan ke database pending_session_starts
        const query = `
            INSERT INTO pending_session_starts (
                session_uuid, device_id, id_pengguna, suhu_target, source, requested_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `;

        await dbPool.query(query, [
            cleanSessionUuid,
            cleanDeviceId,
            userId,
            targetTemp,
            source,
            requestedAt,
            expiresAt
        ]);

        return pendingItem;
    } catch (dbErr) {
        // Jika operasi database gagal, lepaskan reservasi HANYA jika UUID yang tersimpan
        // masih sama dengan UUID permintaan ini
        if (inFlightStartsByDevice.get(cleanDeviceId) === cleanSessionUuid) {
            inFlightStartsByDevice.delete(cleanDeviceId);
        }
        pendingStarts.delete(cleanSessionUuid);
        throw dbErr;
    }
}

/**
 * Batalkan pending start jika command publish gagal atau rejected
 */
async function cancelPendingStart(sessionUuid) {
    if (!sessionUuid) return;
    const cleanSessionUuid = sessionUuid.trim();
    const pending = pendingStarts.get(cleanSessionUuid);
    const deviceId = pending ? pending.deviceId : null;

    pendingStarts.delete(cleanSessionUuid);

    if (deviceId && inFlightStartsByDevice.get(deviceId) === cleanSessionUuid) {
        inFlightStartsByDevice.delete(deviceId);
    } else {
        for (const [devId, uuid] of inFlightStartsByDevice.entries()) {
            if (uuid === cleanSessionUuid) {
                inFlightStartsByDevice.delete(devId);
            }
        }
    }

    try {
        await dbPool.query("DELETE FROM pending_session_starts WHERE session_uuid = ?", [cleanSessionUuid]);
    } catch (err) {
        console.error(`[SessionService] Failed to delete pending start ${cleanSessionUuid}:`, err.message);
    }
}

/**
 * Catat rencana stop manual untuk sesi aktif
 */
function markStopping(deviceId, sessionUuid, reason = "stop_manual") {
    if (!deviceId) return;
    const cleanDeviceId = deviceId.trim();
    stoppingReasons.set(cleanDeviceId, reason);
    const active = activeSessions.get(cleanDeviceId);
    if (active) {
        active.stoppingReason = reason;
    }
}

/**
 * Batalkan rencana stop jika command publish stop gagal
 */
function unmarkStopping(deviceId, sessionUuid) {
    if (!deviceId) return;
    const cleanDeviceId = deviceId.trim();
    stoppingReasons.delete(cleanDeviceId);
    const active = activeSessions.get(cleanDeviceId);
    if (active) {
        active.stoppingReason = null;
    }
}

/**
 * Backfill session_id integer ke telemetry_logs yang terlanjur tercatat sebelum session row dibuat
 */
async function backfillTelemetryLogs(deviceId, sessionUuid, integerSessionId) {
    if (!deviceId || !sessionUuid || !integerSessionId) return;

    try {
        const query = `
            UPDATE telemetry_logs
            SET session_id = ?
            WHERE device_id = ? AND session_uuid = ? AND session_id IS NULL
        `;
        await dbPool.query(query, [integerSessionId, deviceId, sessionUuid]);
    } catch (err) {
        console.error(`[SessionService] Error backfilling telemetry_logs for session ${sessionUuid}:`, err.message);
    }
}

/**
 * Tangani transisi telemetry DRYING
 */
async function handleDryingTelemetry(telemetry) {
    const deviceId = telemetry.device_id.trim();
    const sessionUuid = telemetry.session_id ? String(telemetry.session_id).trim() : null;

    if (!sessionUuid) {
        console.warn(`[SessionService] Telemetry DRYING from ${deviceId} has no session_id.`);
        return null;
    }

    const measuredAtMs = Date.parse(telemetry.measured_at);
    const active = activeSessions.get(deviceId);

    // 1. Jika sesi yang sama sudah aktif di memori
    if (active && active.session_uuid === sessionUuid) {
        // Proteksi out-of-order telemetry
        if (active.lastMeasuredAt && measuredAtMs < Date.parse(active.lastMeasuredAt)) {
            console.warn(`[SessionService] Out-of-order DRYING telemetry ignored for ${deviceId}`);
            return active;
        }

        active.lastMeasuredAt = telemetry.measured_at;
        if (telemetry.sensors?.humidity != null) {
            active.lastHumidity = telemetry.sensors.humidity;
        }
        active.lastSeen = Date.now();
        return active;
    }

    // 2. Jika ada sesi aktif lain di memori dengan UUID berbeda pada perangkat yang sama
    if (active && active.session_uuid !== sessionUuid) {
        console.warn(
            `[SessionService] Conflicting active session detected on ${deviceId}: old '${active.session_uuid}' vs new '${sessionUuid}'. Reconciling old session.`
        );
        // Finalisasi sesi lama secara aman
        await finalizeSession(deviceId, {
            status_akhir: "dibatalkan",
            alasan_akhir: "unknown",
            measured_at: telemetry.measured_at,
            humidity: telemetry.sensors?.humidity,
            sempat_terputus: 1
        });
    }

    // 3. Cek apakah record sesi sudah ada di database (idempotent)
    let sessionRow = null;
    try {
        const [rows] = await dbPool.query(
            "SELECT id, id_pengguna, device_id, session_uuid, suhu_target, status_akhir, mulai, kelembapan_awal FROM drying_sessions WHERE session_uuid = ? LIMIT 1",
            [sessionUuid]
        );
        if (rows && rows.length > 0) {
            sessionRow = rows[0];
        }
    } catch (err) {
        console.error(`[SessionService] Failed to query existing session for UUID ${sessionUuid}:`, err.message);
    }

    if (sessionRow) {
        // Jika di DB sudah ada dan berstatus 'berjalan', aktifkan di memori
        if (sessionRow.status_akhir === "berjalan") {
            const resumedSession = {
                id: sessionRow.id,
                session_uuid: sessionRow.session_uuid,
                id_pengguna: sessionRow.id_pengguna,
                device_id: sessionRow.device_id,
                suhu_target: sessionRow.suhu_target,
                status_akhir: "berjalan",
                mulai: sessionRow.mulai,
                kelembapan_awal: sessionRow.kelembapan_awal,
                lastHumidity: telemetry.sensors?.humidity != null ? telemetry.sensors.humidity : sessionRow.kelembapan_awal,
                lastMeasuredAt: telemetry.measured_at,
                stoppingReason: null,
                recoveredFromRestart: false,
                sempat_terputus: 0,
                lastSeen: Date.now()
            };
            activeSessions.set(deviceId, resumedSession);
            inFlightStartsByDevice.delete(deviceId);
            pendingStarts.delete(sessionUuid);
            return resumedSession;
        } else {
            console.warn(`[SessionService] Telemetry DRYING received for already finalized session ${sessionUuid}.`);
            return null;
        }
    }

    // 4. Sesi baru: ambil data pending start
    let userId = null;
    let targetTemp = telemetry.state?.temperature_target || 45;

    const pending = pendingStarts.get(sessionUuid);
    if (pending) {
        userId = pending.userId;
        targetTemp = pending.targetTemp;
    } else {
        // Cek di tabel pending_session_starts
        try {
            const [pRows] = await dbPool.query(
                "SELECT id_pengguna, suhu_target FROM pending_session_starts WHERE session_uuid = ? LIMIT 1",
                [sessionUuid]
            );
            if (pRows && pRows.length > 0) {
                userId = pRows[0].id_pengguna;
                targetTemp = pRows[0].suhu_target;
            }
        } catch (err) {
            console.warn(`[SessionService] Error reading pending_session_starts for ${sessionUuid}:`, err.message);
        }
    }

    // Jika pending tidak ditemukan, gunakan akun device_system sebagai fallback
    if (!userId) {
        userId = await resolveSystemUserId();
    }

    const waktuMulai = formatUtcDateTime(telemetry.measured_at);
    const kelembapanAwal = telemetry.sensors?.humidity != null ? telemetry.sensors.humidity : null;

    // 5. Buat record sesi baru di drying_sessions dengan atomic transaction
    let conn = null;
    try {
        if (typeof dbPool.getConnection === "function") {
            conn = await dbPool.getConnection();
            await conn.beginTransaction();

            const insertQuery = `
                INSERT INTO drying_sessions (
                    id_pengguna,
                    device_id,
                    session_uuid,
                    suhu_target,
                    status_akhir,
                    mulai,
                    kelembapan_awal
                ) VALUES (?, ?, ?, ?, 'berjalan', ?, ?)
            `;

            const [result] = await conn.query(insertQuery, [
                userId,
                deviceId,
                sessionUuid,
                targetTemp,
                waktuMulai,
                kelembapanAwal
            ]);

            const integerId = result.insertId;

            // 1. DELETE dari pending_session_starts dalam transaction
            await conn.query("DELETE FROM pending_session_starts WHERE session_uuid = ?", [sessionUuid]);

            // 2. UPDATE telemetry_logs (backfill session_id) dalam transaction
            const backfillQuery = `
                UPDATE telemetry_logs
                SET session_id = ?
                WHERE device_id = ? AND session_uuid = ? AND session_id IS NULL
            `;
            await conn.query(backfillQuery, [integerId, deviceId, sessionUuid]);

            await conn.commit();

            const newSession = {
                id: integerId,
                session_uuid: sessionUuid,
                id_pengguna: userId,
                device_id: deviceId,
                suhu_target: targetTemp,
                status_akhir: "berjalan",
                mulai: waktuMulai,
                kelembapan_awal: kelembapanAwal,
                lastHumidity: kelembapanAwal,
                lastMeasuredAt: telemetry.measured_at,
                stoppingReason: null,
                recoveredFromRestart: false,
                sempat_terputus: 0,
                lastSeen: Date.now()
            };

            activeSessions.set(deviceId, newSession);
            inFlightStartsByDevice.delete(deviceId);
            pendingStarts.delete(sessionUuid);

            console.log(`[SessionService] Session CREATED in DB: id=${integerId}, uuid=${sessionUuid}, device=${deviceId}`);

            return newSession;
        } else {
            // Fallback jika getConnection tidak tersedia
            const insertQuery = `
                INSERT INTO drying_sessions (
                    id_pengguna,
                    device_id,
                    session_uuid,
                    suhu_target,
                    status_akhir,
                    mulai,
                    kelembapan_awal
                ) VALUES (?, ?, ?, ?, 'berjalan', ?, ?)
            `;

            const [result] = await dbPool.query(insertQuery, [
                userId,
                deviceId,
                sessionUuid,
                targetTemp,
                waktuMulai,
                kelembapanAwal
            ]);

            const integerId = result.insertId;

            await dbPool.query("DELETE FROM pending_session_starts WHERE session_uuid = ?", [sessionUuid]).catch(() => {});
            await backfillTelemetryLogs(deviceId, sessionUuid, integerId);

            const newSession = {
                id: integerId,
                session_uuid: sessionUuid,
                id_pengguna: userId,
                device_id: deviceId,
                suhu_target: targetTemp,
                status_akhir: "berjalan",
                mulai: waktuMulai,
                kelembapan_awal: kelembapanAwal,
                lastHumidity: kelembapanAwal,
                lastMeasuredAt: telemetry.measured_at,
                stoppingReason: null,
                recoveredFromRestart: false,
                sempat_terputus: 0,
                lastSeen: Date.now()
            };

            activeSessions.set(deviceId, newSession);
            inFlightStartsByDevice.delete(deviceId);
            pendingStarts.delete(sessionUuid);

            return newSession;
        }
    } catch (err) {
        if (conn && typeof conn.rollback === "function") {
            try {
                await conn.rollback();
            } catch (rbErr) {
                console.error(`[SessionService] Transaction rollback failed for ${sessionUuid}:`, rbErr.message);
            }
        }
        console.error(`[SessionService] Failed to create drying_sessions record for ${sessionUuid}:`, err.message);
        throw err;
    } finally {
        if (conn && typeof conn.release === "function") {
            conn.release();
        }
    }
}

/**
 * Finalisasi sesi pengeringan aktif
 */
async function finalizeSession(deviceId, { status_akhir, alasan_akhir, measured_at, humidity, sempat_terputus = 0 }) {
    const cleanDeviceId = deviceId.trim();
    const active = activeSessions.get(cleanDeviceId);

    if (!active) {
        // Coba periksa apakah ada record menggantung di DB
        try {
            const [rows] = await dbPool.query(
                "SELECT id, mulai, kelembapan_awal, sempat_terputus FROM drying_sessions WHERE device_id = ? AND status_akhir = 'berjalan' ORDER BY id DESC LIMIT 1",
                [cleanDeviceId]
            );
            if (rows && rows.length > 0) {
                const sRow = rows[0];
                const waktuSelesai = formatUtcDateTime(measured_at || new Date());
                const durasiDetik = Math.max(0, Math.round((parseUtcDate(measured_at || new Date()) - parseUtcDate(sRow.mulai)) / 1000));
                await dbPool.query(
                    "UPDATE drying_sessions SET status_akhir = ?, alasan_akhir = ?, selesai = ?, kelembapan_akhir = ?, durasi_detik = ?, sempat_terputus = ? WHERE id = ?",
                    [status_akhir, alasan_akhir, waktuSelesai, humidity != null ? humidity : null, durasiDetik, sempat_terputus ? 1 : sRow.sempat_terputus, sRow.id]
                );
            }
        } catch (err) {
            console.error(`[SessionService] Error finalizing unreferenced DB session for ${cleanDeviceId}:`, err.message);
        }
        return;
    }

    const waktuSelesai = formatUtcDateTime(measured_at || new Date());
    const durasiDetik = Math.max(0, Math.round((parseUtcDate(measured_at || new Date()) - parseUtcDate(active.mulai)) / 1000));
    const kelembapanAkhir = humidity != null ? humidity : active.lastHumidity;
    const finalSempatTerputus = sempat_terputus ? 1 : (active.sempat_terputus ? 1 : 0);

    try {
        const updateQuery = `
            UPDATE drying_sessions
            SET status_akhir = ?,
                alasan_akhir = ?,
                selesai = ?,
                kelembapan_akhir = ?,
                durasi_detik = ?,
                sempat_terputus = ?
            WHERE id = ?
        `;

        await dbPool.query(updateQuery, [
            status_akhir,
            alasan_akhir,
            waktuSelesai,
            kelembapanAkhir,
            durasiDetik,
            finalSempatTerputus,
            active.id
        ]);

        console.log(
            `[SessionService] Session FINALIZED: id=${active.id}, uuid=${active.session_uuid}, status=${status_akhir}, alasan=${alasan_akhir}, durasi=${durasiDetik}s`
        );
    } catch (err) {
        console.error(`[SessionService] Error finalizing session ${active.id} in DB:`, err.message);
    } finally {
        activeSessions.delete(cleanDeviceId);
        stoppingReasons.delete(cleanDeviceId);
        inFlightStartsByDevice.delete(cleanDeviceId);
    }
}

/**
 * Tangani transisi telemetry DONE
 */
async function handleDoneTelemetry(telemetry) {
    const deviceId = telemetry.device_id.trim();
    const active = activeSessions.get(deviceId);

    if (!active) {
        return;
    }

    const stoppingReason = active.stoppingReason || stoppingReasons.get(deviceId);
    let statusAkhir = "selesai";
    let alasanAkhir = "selesai_normal";

    if (stoppingReason === "stop_manual") {
        statusAkhir = "dibatalkan";
        alasanAkhir = "stop_manual";
    } else if (active.interrupted || active.mqttDisconnectDetected) {
        statusAkhir = "dibatalkan";
        alasanAkhir = "mqtt_disconnect";
    } else {
        // Evaluasi kondisi selesai normal
        const durationSec = Math.max(0, Math.round((parseUtcDate(telemetry.measured_at) - parseUtcDate(active.mulai)) / 1000));
        const currentHum = telemetry.sensors?.humidity;

        if (durationSec >= 10800) { // 3 jam batas waktu normal firmware
            statusAkhir = "selesai";
            alasanAkhir = "selesai_normal";
        } else if (currentHum != null && currentHum <= DRY_HUMIDITY_LIMIT && !active.recoveredFromRestart) {
            statusAkhir = "selesai";
            alasanAkhir = "selesai_normal";
        } else if (active.recoveredFromRestart) {
            // Setelah restart jika tiba-tiba DONE tanpa data kelembapan meyakinkan
            statusAkhir = "dibatalkan";
            alasanAkhir = "backend_restart";
        } else {
            // Jika penyebab tidak dapat dipastikan secara objektif, gunakan aturan konservatif
            statusAkhir = "dibatalkan";
            alasanAkhir = "unknown";
        }
    }

    await finalizeSession(deviceId, {
        status_akhir: statusAkhir,
        alasan_akhir: alasanAkhir,
        measured_at: telemetry.measured_at,
        humidity: telemetry.sensors?.humidity,
        sempat_terputus: active.sempat_terputus
    });
}

/**
 * Tangani transisi telemetry ERROR_SENSOR / OVERHEAT
 */
async function handleFaultTelemetry(telemetry, faultType) {
    const deviceId = telemetry.device_id.trim();
    const active = activeSessions.get(deviceId);

    if (!active) {
        return;
    }

    const alasanAkhir = (faultType === "OVERHEAT" ? "overheat" : "sensor_fault");

    await finalizeSession(deviceId, {
        status_akhir: "dibatalkan",
        alasan_akhir: alasanAkhir,
        measured_at: telemetry.measured_at,
        humidity: telemetry.sensors?.humidity,
        sempat_terputus: active.sempat_terputus
    });
}

/**
 * Tangani transisi telemetry IDLE saat ada sesi yang menggantung
 */
async function handleIdleTelemetry(telemetry) {
    const deviceId = telemetry.device_id.trim();
    const active = activeSessions.get(deviceId);

    if (!active) {
        return;
    }

    // Jika perangkat melaporkan IDLE saat sesi masih 'berjalan', finalisasi konservatif
    const alasan = active.recoveredFromRestart ? "backend_restart" : "unknown";

    await finalizeSession(deviceId, {
        status_akhir: "dibatalkan",
        alasan_akhir: alasan,
        measured_at: telemetry.measured_at,
        humidity: telemetry.sensors?.humidity,
        sempat_terputus: 1
    });
}

/**
 * Listener utama untuk seluruh telemetry yang telah diproses
 */
async function handleTelemetryLifecycle(telemetry) {
    if (!telemetry || !telemetry.device_id) return;

    const rawSystemState = telemetry.state?.system;
    const systemState = typeof rawSystemState === "string" ? rawSystemState.trim().toUpperCase() : "";

    switch (systemState) {
        case "DRYING":
            await handleDryingTelemetry(telemetry);
            break;
        case "DONE":
            await handleDoneTelemetry(telemetry);
            break;
        case "ERROR_SENSOR":
        case "OVERHEAT":
            await handleFaultTelemetry(telemetry, systemState);
            break;
        case "IDLE":
            await handleIdleTelemetry(telemetry);
            break;
        default:
            break;
    }
}

/**
 * Inisialisasi service dan recovery startup saat server boot
 */
async function initSessionService() {
    await resolveSystemUserId();

    const nowUtc = formatUtcDateTime(new Date());

    // 1. Recover pending starts yang belum expired
    try {
        const [pendingRows] = await dbPool.query(
            "SELECT session_uuid, device_id, id_pengguna, suhu_target, source, requested_at, expires_at FROM pending_session_starts WHERE expires_at > ?",
            [nowUtc]
        );

        if (pendingRows) {
            for (const row of pendingRows) {
                pendingStarts.set(row.session_uuid, {
                    sessionUuid: row.session_uuid,
                    deviceId: row.device_id,
                    userId: row.id_pengguna,
                    targetTemp: row.suhu_target,
                    source: row.source,
                    requestedAt: row.requested_at,
                    expiresAt: row.expires_at,
                    expiresAtMs: Date.parse(row.expires_at)
                });
                inFlightStartsByDevice.set(row.device_id, row.session_uuid);
            }
            console.log(`[SessionService] Recovered ${pendingRows.length} pending session start(s).`);
        }

        // Hapus pending starts yang sudah kadaluwarsa dari database
        await dbPool.query("DELETE FROM pending_session_starts WHERE expires_at <= ?", [nowUtc]);
    } catch (err) {
        console.error("[SessionService] Failed to query/clean pending_session_starts at startup:", err.message);
        throw err;
    }

    // 2. Recover active running sessions dari drying_sessions
    try {
        const [runningRows] = await dbPool.query(
            "SELECT id, id_pengguna, device_id, session_uuid, suhu_target, status_akhir, mulai, kelembapan_awal FROM drying_sessions WHERE status_akhir = 'berjalan'"
        );

        if (runningRows) {
            for (const row of runningRows) {
                activeSessions.set(row.device_id, {
                    id: row.id,
                    session_uuid: row.session_uuid,
                    id_pengguna: row.id_pengguna,
                    device_id: row.device_id,
                    suhu_target: row.suhu_target,
                    status_akhir: "berjalan",
                    mulai: row.mulai,
                    kelembapan_awal: row.kelembapan_awal,
                    lastHumidity: row.kelembapan_awal,
                    lastMeasuredAt: row.mulai,
                    stoppingReason: null,
                    recoveredFromRestart: true,
                    sempat_terputus: 1, // Tandai bahwa sesi sempat mengalami interupsi restart
                    lastSeen: Date.now()
                });
            }
            console.log(`[SessionService] Recovered ${runningRows.length} active running session(s).`);
        }
    } catch (err) {
        console.error("[SessionService] Failed to query active sessions at startup:", err.message);
        throw err;
    }
}

/**
 * Tangani timeout perintah dari commandService
 */
async function handleCommandTimeout(command) {
    if (!command) return;

    const commandType = typeof command.type === "string" ? command.type.trim() : "";
    const deviceId = typeof command.device_id === "string" ? command.device_id.trim() : null;
    const sessionUuid = command.session_id ? String(command.session_id).trim() : null;

    if (commandType === "start_drying") {
        if (!sessionUuid) return;

        // JANGAN membatalkan sesi yang SUDAH aktif berjalan
        if (deviceId) {
            const active = activeSessions.get(deviceId);
            if (active && active.session_uuid === sessionUuid) {
                console.log(`[SessionService] Command timeout ignored for ${sessionUuid}: session is already actively running.`);
                return;
            }
        }

        // Pastikan in-flight guard perangkat dilepaskan
        if (deviceId && inFlightStartsByDevice.get(deviceId) === sessionUuid) {
            inFlightStartsByDevice.delete(deviceId);
        }

        try {
            await cancelPendingStart(sessionUuid);
            console.log(`[SessionService] Pending start cancelled due to command timeout: session=${sessionUuid}, device=${deviceId}`);
        } catch (err) {
            console.error(`[SessionService] Error cancelling pending start on command timeout for ${sessionUuid}:`, err.message);
        }
    } else if (commandType === "stop_drying") {
        if (deviceId) {
            unmarkStopping(deviceId, sessionUuid);
            console.log(`[SessionService] Stopping mark removed due to command timeout: device=${deviceId}`);
        }
    }
}

/**
 * Daftarkan handler listener pada MQTT event 'telemetry_processed' dan 'command_timeout'
 */
function registerTelemetryLifecycleHandler() {
    if (isRegistered) {
        console.warn("[SessionService] Lifecycle handler is already registered. Skipping.");
        return;
    }

    mqttEvents.on("telemetry_processed", (telemetry) => {
        handleTelemetryLifecycle(telemetry).catch((err) => {
            console.error(`[SessionService] Error processing telemetry lifecycle for ${telemetry?.device_id}:`, err.message);
        });
    });

    mqttEvents.on("command_timeout", (command) => {
        handleCommandTimeout(command).catch((err) => {
            console.error(`[SessionService] Error handling command timeout for ${command?.command_id}:`, err.message);
        });
    });

    isRegistered = true;
    console.log("Session lifecycle handler registered successfully.");
}

/**
 * Helper untuk pengujian: reset seluruh state in-memory
 */
function clearSessionServiceState() {
    activeSessions.clear();
    pendingStarts.clear();
    inFlightStartsByDevice.clear();
    stoppingReasons.clear();
}

module.exports = {
    initSessionService,
    registerTelemetryLifecycleHandler,
    registerPendingStart,
    cancelPendingStart,
    markStopping,
    unmarkStopping,
    handleTelemetryLifecycle,
    handleCommandTimeout,
    resolveSystemUserId,
    getSystemUserId,
    setSystemUserId,
    hasInFlightStart,
    hasActiveSession,
    getActiveSession,
    finalizeSession,
    backfillTelemetryLogs,
    clearSessionServiceState,
    setDatabasePool,
    activeSessions,
    pendingStarts,
    inFlightStartsByDevice,
    stoppingReasons
};
