const express = require("express");
const { randomUUID } = require("crypto");
const defaultDb = require("../database/db");
const { authenticateJWT } = require("../middleware/authMiddleware");
const { getDeviceState } = require("../services/deviceState");
const { mapDeviceStateToLive } = require("../services/liveMapper");
const { getDeviceControlState, setDesiredMode } = require("../services/deviceControlState");
const {
    sendModeCommand,
    sendStartCommand,
    sendStopCommand,
    sendUvCommand
} = require("../services/commandService");
const sessionService = require("../services/sessionService");
const eventService = require("../services/eventService");

let db = defaultDb;

const router = express.Router();

const ONLINE_TIMEOUT_MS = 10000;
const ALLOWED_SESSION_STATUSES = ["berjalan", "selesai", "dibatalkan"];
const DEFAULT_SESSIONS_LIMIT = 8;
const MAX_SESSIONS_LIMIT = 100;
const DEFAULT_EVENTS_LIMIT = 20;
const MAX_EVENTS_LIMIT = 100;
const MAX_CSV_EXPORT_ROWS = 5000;

/**
 * Konversi nilai DATETIME dari database ke ISO 8601 UTC string
 */
function toIsoUtcString(val) {
    return eventService.toIsoUtcString(val);
}

/**
 * Validasi format ID perangkat
 */
function isValidDeviceId(deviceId) {
    return typeof deviceId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(deviceId.trim());
}

/**
 * Escape satu field CSV sesuai RFC 4180
 */
function escapeCsvField(value) {
    if (value === null || value === undefined) {
        return "";
    }
    const str = String(value);
    if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

/**
 * Format satu baris CSV dari array nilai
 */
function formatCsvRow(fields) {
    return fields.map(escapeCsvField).join(",");
}

/**
 * Format row drying_sessions untuk response JSON
 */
function formatSessionRow(row) {
    return {
        id: Number(row.id),
        session_uuid: row.session_uuid,
        device_id: row.device_id,
        nama_pengguna: row.nama_pengguna || null,
        suhu_target: Number(row.suhu_target),
        status_akhir: row.status_akhir,
        alasan_akhir: row.alasan_akhir || null,
        mulai: toIsoUtcString(row.mulai),
        selesai: row.selesai ? toIsoUtcString(row.selesai) : null,
        kelembapan_awal: row.kelembapan_awal != null ? Number(row.kelembapan_awal) : null,
        kelembapan_akhir: row.kelembapan_akhir != null ? Number(row.kelembapan_akhir) : null,
        durasi_detik: Number(row.durasi_detik || 0),
        sempat_terputus: Number(row.sempat_terputus || 0)
    };
}

/**
 * Middleware untuk memverifikasi hak akses admin pada endpoint perangkat
 */
function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== "admin") {
        return res.status(403).json({
            error: "Akses ditolak: Memerlukan hak akses admin"
        });
    }
    next();
}

/**
 * Helper untuk memvalidasi keberadaan perangkat di database
 */
async function findDevice(deviceId) {
    if (!deviceId || typeof deviceId !== "string") return null;
    const [rows] = await db.query(
        "SELECT id, nama FROM devices WHERE id = ? LIMIT 1",
        [deviceId]
    );
    return rows && rows.length > 0 ? rows[0] : null;
}

/**
 * Helper untuk memeriksa apakah perangkat online dan telemetri belum kedaluwarsa
 */
function checkDeviceFreshness(snapshot) {
    if (!snapshot) return false;
    const lastSeen = snapshot.received_at ? Date.parse(snapshot.received_at) : NaN;
    return Number.isFinite(lastSeen) && (Date.now() - lastSeen <= ONLINE_TIMEOUT_MS);
}

// Seluruh endpoint di router ini wajib terautentikasi JWT
router.use(authenticateJWT);

/**
 * GET /api/devices
 * Mengembalikan daftar seluruh perangkat terdaftar beserta status online aktual
 */
router.get("/", async (req, res) => {
    try {
        const [rows] = await db.query("SELECT id, nama FROM devices ORDER BY id ASC");

        const devices = rows.map((device) => {
            const snapshot = getDeviceState(device.id);
            const online = checkDeviceFreshness(snapshot);

            return {
                id: device.id,
                nama: device.nama,
                online
            };
        });

        return res.json(devices);
    } catch (error) {
        console.error("Get devices error:", error.message);
        return res.status(500).json({
            error: "Gagal mengambil daftar perangkat"
        });
    }
});

/**
 * GET /api/devices/:id/live
 * Mengembalikan snapshot kondisi realtime perangkat
 */
router.get("/:id/live", async (req, res) => {
    const deviceId = req.params.id;

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const snapshot = getDeviceState(deviceId);
        if (!snapshot) {
            return res.status(404).json({
                error: "Belum ada data telemetri untuk perangkat ini"
            });
        }

        const controlState = getDeviceControlState(deviceId);
        const liveData = mapDeviceStateToLive(snapshot, controlState.desiredMode);

        // Rekonsiliasi sesi aktif jika firmware sedang dalam state DRYING
        const systemState = snapshot.state?.system?.trim()?.toUpperCase() || "";
        if (systemState === "DRYING" && snapshot.session_id) {
            liveData.sesi = {
                id: snapshot.session_id,
                mulai: snapshot.measured_at || new Date().toISOString(),
                suhuTarget: snapshot.state?.temperature_target || controlState.desiredMode || 45,
                kelembapanAwal: snapshot.sensors?.humidity != null ? snapshot.sensors.humidity : null
            };
        }

        return res.json(liveData);
    } catch (error) {
        console.error("Get live state error:", error.message);
        return res.status(500).json({
            error: "Gagal memuat status live perangkat"
        });
    }
});

/**
 * POST /api/devices/:id/restart
 * Memulai sesi pengeringan baru dengan target suhu tertentu
 */
router.post("/:id/restart", requireAdmin, async (req, res) => {
    const deviceId = req.params.id;
    const target = req.body?.suhu != null ? Number(req.body.suhu) : 45;

    if (![45, 50].includes(target)) {
        return res.status(400).json({
            error: "Target suhu harus 45 atau 50"
        });
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const snapshot = getDeviceState(deviceId);
        if (!snapshot) {
            return res.status(409).json({
                error: "Perangkat belum mengirimkan telemetri"
            });
        }

        if (!checkDeviceFreshness(snapshot)) {
            return res.status(409).json({
                error: "Perangkat sedang offline atau telemetri kedaluwarsa"
            });
        }

        const systemState = snapshot.state?.system?.trim()?.toUpperCase() || "";
        if (systemState === "DRYING") {
            return res.status(409).json({
                error: "Perangkat sedang dalam proses pengeringan"
            });
        }

        if (systemState === "ERROR_SENSOR" || systemState === "OVERHEAT") {
            return res.status(409).json({
                error: `Perangkat dalam kondisi fault (${systemState})`
            });
        }

        if (snapshot.session_id && snapshot.session_id.length > 0 && systemState === "DRYING") {
            return res.status(409).json({
                error: "Sesi pengeringan masih aktif"
            });
        }

        // In-flight guard: cegah dua Start bersamaan sebelum telemetry DRYING pertama diterima
        if (sessionService.hasInFlightStart(deviceId) || sessionService.hasActiveSession(deviceId)) {
            return res.status(409).json({
                error: "Sesi pengeringan masih aktif atau perintah start sedang diproses"
            });
        }

        const newSessionId = randomUUID();

        // Daftarkan pending start dengan req.user.id
        await sessionService.registerPendingStart({
            sessionUuid: newSessionId,
            deviceId,
            userId: req.user.id,
            targetTemp: target,
            source: "web"
        });

        try {
            const command = await sendStartCommand(deviceId, target, newSessionId);
            setDesiredMode(deviceId, target);

            return res.status(202).json({
                status: "accepted",
                message: "Perintah start berhasil dipublikasikan, menunggu konfirmasi perangkat",
                command_id: command.command_id,
                session_id: newSessionId,
                command_status: command.status
            });
        } catch (publishError) {
            // Jika publikasi command gagal, bersihkan pending start
            await sessionService.cancelPendingStart(newSessionId);
            throw publishError;
        }
    } catch (error) {
        console.error("Process start command error:", error.message);
        return res.status(503).json({
            error: "Gagal mempublikasikan perintah start ke broker MQTT"
        });
    }
});

/**
 * POST /api/devices/:id/stop
 * Menghentikan sesi pengeringan aktif
 */
router.post("/:id/stop", requireAdmin, async (req, res) => {
    const deviceId = req.params.id;

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const snapshot = getDeviceState(deviceId);
        if (!snapshot) {
            return res.status(409).json({
                error: "Perangkat belum mengirimkan telemetri"
            });
        }

        if (!checkDeviceFreshness(snapshot)) {
            return res.status(409).json({
                error: "Perangkat sedang offline atau telemetri kedaluwarsa"
            });
        }

        const systemState = snapshot.state?.system?.trim()?.toUpperCase() || "";
        const activeSessionId = snapshot.session_id;

        if (systemState !== "DRYING" || !activeSessionId || activeSessionId.length === 0) {
            return res.status(409).json({
                error: "Tidak ada sesi pengeringan aktif untuk dihentikan"
            });
        }

        // Catat metadata stop_manual sebelum mengirim command Stop
        sessionService.markStopping(deviceId, activeSessionId, "stop_manual");

        try {
            const command = await sendStopCommand(deviceId, "cloud_stop", activeSessionId);

            return res.status(202).json({
                status: "accepted",
                message: "Perintah stop berhasil dipublikasikan, menunggu konfirmasi perangkat",
                command_id: command.command_id,
                session_id: activeSessionId,
                command_status: command.status
            });
        } catch (publishError) {
            // Jika publish gagal, batalkan penandaan stop
            sessionService.unmarkStopping(deviceId, activeSessionId);
            throw publishError;
        }
    } catch (error) {
        console.error("Process stop command error:", error.message);
        return res.status(503).json({
            error: "Gagal mempublikasikan perintah stop ke broker MQTT"
        });
    }
});

/**
 * POST /api/devices/:id/mode
 * Mengatur target suhu pengeringan (45 atau 50)
 */
router.post("/:id/mode", requireAdmin, async (req, res) => {
    const deviceId = req.params.id;
    const target = Number(req.body?.suhu);

    if (![45, 50].includes(target)) {
        return res.status(400).json({
            error: "Target suhu harus 45 atau 50"
        });
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const snapshot = getDeviceState(deviceId);
        if (!snapshot) {
            return res.status(409).json({
                error: "Perangkat belum mengirimkan telemetri"
            });
        }

        if (!checkDeviceFreshness(snapshot)) {
            return res.status(409).json({
                error: "Perangkat sedang offline atau telemetri kedaluwarsa"
            });
        }

        const command = await sendModeCommand(
            deviceId,
            target,
            snapshot.session_id || null
        );

        const updatedControl = setDesiredMode(deviceId, target);

        return res.status(202).json({
            status: "accepted",
            message: "Perintah mode berhasil dipublikasikan, menunggu konfirmasi perangkat",
            command_id: command.command_id,
            command_status: command.status,
            desiredMode: updatedControl.desiredMode
        });
    } catch (error) {
        console.error("Process mode command error:", error.message);
        return res.status(503).json({
            error: "Gagal mempublikasikan perintah mode ke broker MQTT"
        });
    }
});

/**
 * POST /api/devices/:id/uv
 * Mengatur status lampu UV-C (ON/OFF).
 * UV-C hanya boleh dinyalakan saat sesi aktif berstatus DRYING.
 */
router.post("/:id/uv", requireAdmin, async (req, res) => {
    const deviceId = req.params.id;
    const enabled = req.body?.enabled;

    if (typeof enabled !== "boolean") {
        return res.status(400).json({
            error: "Parameter enabled harus berupa boolean (true atau false)"
        });
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const snapshot = getDeviceState(deviceId);
        if (!snapshot) {
            return res.status(409).json({
                error: "Perangkat belum mengirimkan telemetri"
            });
        }

        if (!checkDeviceFreshness(snapshot)) {
            return res.status(409).json({
                error: "Perangkat sedang offline atau telemetri kedaluwarsa"
            });
        }

        const systemState = snapshot.state?.system?.trim()?.toUpperCase() || "";
        const activeSessionId = snapshot.session_id;

        // Validasi: UV-C hanya boleh dinyalakan ketika status perangkat DRYING dan memiliki sesi aktif
        if (enabled && (systemState !== "DRYING" || !activeSessionId || activeSessionId.length === 0)) {
            return res.status(409).json({
                error: "Lampu UV-C hanya dapat dinyalakan saat sesi pengeringan aktif (DRYING)"
            });
        }

        const command = await sendUvCommand(
            deviceId,
            enabled,
            activeSessionId || null
        );

        return res.status(202).json({
            status: "accepted",
            message: `Perintah UV-C ${enabled ? "ON" : "OFF"} berhasil dipublikasikan, menunggu konfirmasi perangkat`,
            command_id: command.command_id,
            session_id: activeSessionId || null,
            command_status: command.status
        });
    } catch (error) {
        console.error("Process UV command error:", error.message);
        return res.status(503).json({
            error: "Gagal mempublikasikan perintah UV-C ke broker MQTT"
        });
    }
});

/**
 * GET /api/devices/:id/sessions
 * Mengembalikan daftar riwayat sesi pengeringan per perangkat dengan pagination dan filter status
 */
router.get("/:id/sessions", async (req, res) => {
    const rawDeviceId = req.params.id;
    if (!isValidDeviceId(rawDeviceId)) {
        return res.status(400).json({
            error: "Format ID perangkat tidak valid"
        });
    }
    const deviceId = rawDeviceId.trim();

    // Validasi query parameter page
    let page = 1;
    if (req.query.page !== undefined && req.query.page !== "") {
        const pageStr = String(req.query.page).trim();
        if (!/^[1-9]\d*$/.test(pageStr)) {
            return res.status(400).json({
                error: "Parameter page harus berupa bilangan bulat positif"
            });
        }
        page = Number(pageStr);
    }

    // Validasi query parameter limit
    let limit = DEFAULT_SESSIONS_LIMIT;
    if (req.query.limit !== undefined && req.query.limit !== "") {
        const limitStr = String(req.query.limit).trim();
        if (!/^[1-9]\d*$/.test(limitStr)) {
            return res.status(400).json({
                error: `Parameter limit harus berupa bilangan bulat antara 1 sampai ${MAX_SESSIONS_LIMIT}`
            });
        }
        limit = Number(limitStr);
        if (limit < 1 || limit > MAX_SESSIONS_LIMIT) {
            return res.status(400).json({
                error: `Parameter limit harus berada di antara 1 sampai ${MAX_SESSIONS_LIMIT}`
            });
        }
    }

    // Validasi query parameter status
    let statusFilter = null;
    if (req.query.status !== undefined && req.query.status !== "") {
        const cleanStatus = String(req.query.status).trim().toLowerCase();
        if (!ALLOWED_SESSION_STATUSES.includes(cleanStatus)) {
            return res.status(400).json({
                error: "Parameter status tidak valid (pilihan: berjalan, selesai, dibatalkan)"
            });
        }
        statusFilter = cleanStatus;
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const whereClauses = ["ds.device_id = ?"];
        const whereParams = [deviceId];

        if (statusFilter) {
            whereClauses.push("ds.status_akhir = ?");
            whereParams.push(statusFilter);
        }

        const whereSql = whereClauses.join(" AND ");

        const countQuery = `
            SELECT COUNT(*) AS total
            FROM drying_sessions ds
            WHERE ${whereSql}
        `;
        const [countRows] = await db.query(countQuery, whereParams);
        const total = Number(countRows?.[0]?.total || 0);

        const offset = (page - 1) * limit;
        const dataQuery = `
            SELECT
                ds.id,
                ds.session_uuid,
                ds.device_id,
                u.nama AS nama_pengguna,
                ds.suhu_target,
                ds.status_akhir,
                ds.alasan_akhir,
                ds.mulai,
                ds.selesai,
                ds.kelembapan_awal,
                ds.kelembapan_akhir,
                ds.durasi_detik,
                ds.sempat_terputus
            FROM drying_sessions ds
            LEFT JOIN users u ON ds.id_pengguna = u.id
            WHERE ${whereSql}
            ORDER BY ds.mulai DESC, ds.id DESC
            LIMIT ? OFFSET ?
        `;

        const [rows] = await db.query(dataQuery, [...whereParams, limit, offset]);

        return res.json({
            total,
            page,
            limit,
            data: (rows || []).map(formatSessionRow)
        });
    } catch (error) {
        console.error("Get device sessions error:", error.message);
        return res.status(500).json({
            error: "Gagal memuat riwayat sesi pengeringan"
        });
    }
});

/**
 * GET /api/devices/:id/sessions.csv
 * Mengekspor riwayat sesi pengeringan perangkat ke format CSV (RFC 4180)
 */
router.get("/:id/sessions.csv", async (req, res) => {
    const rawDeviceId = req.params.id;
    if (!isValidDeviceId(rawDeviceId)) {
        return res.status(400).json({
            error: "Format ID perangkat tidak valid"
        });
    }
    const deviceId = rawDeviceId.trim();

    let statusFilter = null;
    if (req.query.status !== undefined && req.query.status !== "") {
        const cleanStatus = String(req.query.status).trim().toLowerCase();
        if (!ALLOWED_SESSION_STATUSES.includes(cleanStatus)) {
            return res.status(400).json({
                error: "Parameter status tidak valid (pilihan: berjalan, selesai, dibatalkan)"
            });
        }
        statusFilter = cleanStatus;
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const whereClauses = ["ds.device_id = ?"];
        const whereParams = [deviceId];

        if (statusFilter) {
            whereClauses.push("ds.status_akhir = ?");
            whereParams.push(statusFilter);
        }

        const query = `
            SELECT
                ds.id,
                ds.session_uuid,
                ds.device_id,
                u.nama AS nama_pengguna,
                ds.mulai,
                ds.selesai,
                ds.suhu_target,
                ds.status_akhir,
                ds.alasan_akhir,
                ds.kelembapan_awal,
                ds.kelembapan_akhir,
                ds.durasi_detik,
                ds.sempat_terputus
            FROM drying_sessions ds
            LEFT JOIN users u ON ds.id_pengguna = u.id
            WHERE ${whereClauses.join(" AND ")}
            ORDER BY ds.mulai DESC, ds.id DESC
            LIMIT ?
        `;

        const [rows] = await db.query(query, [...whereParams, MAX_CSV_EXPORT_ROWS]);

        const headers = [
            "id",
            "session_uuid",
            "device_id",
            "nama_pengguna",
            "mulai",
            "selesai",
            "suhu_target",
            "status_akhir",
            "alasan_akhir",
            "kelembapan_awal",
            "kelembapan_akhir",
            "durasi_detik",
            "sempat_terputus"
        ];

        const csvLines = [formatCsvRow(headers)];

        for (const row of rows || []) {
            const formatted = formatSessionRow(row);
            csvLines.push(
                formatCsvRow([
                    formatted.id,
                    formatted.session_uuid,
                    formatted.device_id,
                    formatted.nama_pengguna,
                    formatted.mulai,
                    formatted.selesai,
                    formatted.suhu_target,
                    formatted.status_akhir,
                    formatted.alasan_akhir,
                    formatted.kelembapan_awal,
                    formatted.kelembapan_akhir,
                    formatted.durasi_detik,
                    formatted.sempat_terputus
                ])
            );
        }

        const csvContent = csvLines.join("\n");
        const safeFilename = `riwayat-sesi-${deviceId}.csv`;

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        return res.status(200).send(csvContent);
    } catch (error) {
        console.error("Export sessions CSV error:", error.message);
        return res.status(500).json({
            error: "Gagal mengekspor riwayat sesi ke CSV"
        });
    }
});

/**
 * GET /api/devices/:id/sessions/:sid/log
 * Mengembalikan detail log telemetri satu sesi secara kronologis (ascending)
 */
router.get("/:id/sessions/:sid/log", async (req, res) => {
    const rawDeviceId = req.params.id;
    const rawSid = req.params.sid;

    if (!isValidDeviceId(rawDeviceId)) {
        return res.status(400).json({
            error: "Format ID perangkat tidak valid"
        });
    }

    if (!rawSid || typeof rawSid !== "string") {
        return res.status(400).json({
            error: "Parameter ID sesi tidak valid"
        });
    }

    const deviceId = rawDeviceId.trim();
    const cleanSid = rawSid.trim();

    const isPositiveInt = /^[1-9]\d*$/.test(cleanSid);
    const isValidUuidLike = !/^-?\d+$/.test(cleanSid) && /^[a-zA-Z0-9_-]{2,64}$/.test(cleanSid);

    if (!isPositiveInt && !isValidUuidLike) {
        return res.status(400).json({
            error: "Parameter ID sesi tidak valid"
        });
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        let sessionRows;
        if (isPositiveInt) {
            [sessionRows] = await db.query(
                "SELECT id, session_uuid, device_id FROM drying_sessions WHERE id = ? AND device_id = ? LIMIT 1",
                [Number(cleanSid), deviceId]
            );
        } else {
            [sessionRows] = await db.query(
                "SELECT id, session_uuid, device_id FROM drying_sessions WHERE session_uuid = ? AND device_id = ? LIMIT 1",
                [cleanSid, deviceId]
            );
        }

        if (!sessionRows || sessionRows.length === 0) {
            return res.status(404).json({
                error: "Sesi pengeringan tidak ditemukan untuk perangkat ini"
            });
        }

        const sessionRecord = sessionRows[0];

        const logQuery = `
            SELECT
                waktu,
                suhu_ruang,
                kelembapan,
                suhu_pemanas
            FROM telemetry_logs
            WHERE device_id = ? AND session_id = ?
            ORDER BY waktu ASC, id ASC
        `;

        const [logRows] = await db.query(logQuery, [deviceId, sessionRecord.id]);

        const formattedLogs = (logRows || []).map((row) => ({
            waktu: toIsoUtcString(row.waktu),
            suhu_ruang: row.suhu_ruang != null ? Number(row.suhu_ruang) : null,
            kelembapan: row.kelembapan != null ? Number(row.kelembapan) : null,
            suhu_pemanas: row.suhu_pemanas != null ? Number(row.suhu_pemanas) : null
        }));

        return res.json(formattedLogs);
    } catch (error) {
        console.error("Get session telemetry log error:", error.message);
        return res.status(500).json({
            error: "Gagal memuat detail log telemetri sesi"
        });
    }
});

/**
 * GET /api/devices/:id/events
 * Mengembalikan daftar riwayat event perangkat terbaru dari database
 */
router.get("/:id/events", async (req, res) => {
    const rawDeviceId = req.params.id;
    if (!isValidDeviceId(rawDeviceId)) {
        return res.status(400).json({
            error: "Format ID perangkat tidak valid"
        });
    }
    const deviceId = rawDeviceId.trim();

    let limit = DEFAULT_EVENTS_LIMIT;
    if (req.query.limit !== undefined && req.query.limit !== "") {
        const limitStr = String(req.query.limit).trim();
        if (!/^[1-9]\d*$/.test(limitStr)) {
            return res.status(400).json({
                error: `Parameter limit harus berupa bilangan bulat antara 1 sampai ${MAX_EVENTS_LIMIT}`
            });
        }
        limit = Number(limitStr);
        if (limit < 1 || limit > MAX_EVENTS_LIMIT) {
            return res.status(400).json({
                error: `Parameter limit harus berada di antara 1 sampai ${MAX_EVENTS_LIMIT}`
            });
        }
    }

    try {
        const device = await findDevice(deviceId);
        if (!device) {
            return res.status(404).json({
                error: "Perangkat tidak ditemukan"
            });
        }

        const events = await eventService.getDeviceEvents(deviceId, limit);
        return res.json(events);
    } catch (error) {
        console.error("Get device events error:", error.message);
        return res.status(500).json({
            error: "Gagal memuat riwayat aktivitas perangkat"
        });
    }
});

/**
 * Helper pengujian: ganti pool database pada router dan eventService
 */
router.setDatabasePool = function (customPool) {
    db = customPool || defaultDb;
    eventService.setDatabasePool(customPool || defaultDb);
};

router.escapeCsvField = escapeCsvField;
router.formatCsvRow = formatCsvRow;

module.exports = router;
