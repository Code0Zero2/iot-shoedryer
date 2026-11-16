const assert = require("assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const deviceRoutes = require("../src/routes/deviceRoutes");
const eventService = require("../src/services/eventService");

const TEST_JWT_SECRET = "test-secret-history-api-key";
process.env.JWT_SECRET = TEST_JWT_SECRET;

/**
 * Helper in-memory untuk mengeksekusi Express app lengkap beserta middleware (tanpa socket port)
 */
function invokeExpressApp(app, { method = "GET", url = "/", headers = {}, body = undefined }) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url, "http://localhost");
        const normalizedHeaders = {};
        for (const [k, v] of Object.entries(headers)) {
            normalizedHeaders[k.toLowerCase()] = v;
        }

        const req = {
            method: method.toUpperCase(),
            url: parsedUrl.pathname + parsedUrl.search,
            originalUrl: parsedUrl.pathname + parsedUrl.search,
            path: parsedUrl.pathname,
            headers: normalizedHeaders,
            body: body || {},
            get(name) {
                return normalizedHeaders[name.toLowerCase()];
            },
            header(name) {
                return normalizedHeaders[name.toLowerCase()];
            }
        };

        const resHeaders = {};
        let statusCode = 200;

        const res = {
            statusCode: 200,
            status(code) {
                statusCode = code;
                this.statusCode = code;
                return this;
            },
            setHeader(name, val) {
                resHeaders[name.toLowerCase()] = val;
                return this;
            },
            getHeader(name) {
                return resHeaders[name.toLowerCase()];
            },
            json(payload) {
                resHeaders["content-type"] = resHeaders["content-type"] || "application/json; charset=utf-8";
                resolve({
                    status: statusCode,
                    headers: resHeaders,
                    body: payload,
                    text: JSON.stringify(payload)
                });
                return this;
            },
            send(payload) {
                let parsedBody = payload;
                if (typeof payload === "string" && (resHeaders["content-type"] || "").includes("application/json")) {
                    try {
                        parsedBody = JSON.parse(payload);
                    } catch (_) {
                        // biarkan string
                    }
                }
                resolve({
                    status: statusCode,
                    headers: resHeaders,
                    body: parsedBody,
                    text: typeof payload === "string" ? payload : JSON.stringify(payload)
                });
                return this;
            },
            end(payload = "") {
                resolve({
                    status: statusCode,
                    headers: resHeaders,
                    body: payload,
                    text: String(payload)
                });
                return this;
            }
        };

        try {
            app.handle(req, res, (err) => {
                if (err) return reject(err);
                resolve({
                    status: 404,
                    headers: resHeaders,
                    body: { error: "Not Found" },
                    text: '{"error":"Not Found"}'
                });
            });
        } catch (err) {
            reject(err);
        }
    });
}

/**
 * Buat mock database terisolasi untuk pengujian History API & Event Service
 */
function createHistoryMockDb() {
    const users = [
        { id: 1, email: "admin@shoedryer.id", nama: "Budi Santoso, S.T.", role: "admin" },
        { id: 2, email: "operator@shoedryer.id", nama: "Operator \"Shift\" Malam\nTim B", role: "user" },
        { id: 99, email: "device-system@shoedryer.id", nama: "Device System", role: "device_system" }
    ];

    const devices = [
        { id: "shoe-dryer-01", nama: "Pengering Sepatu Utama" },
        { id: "shoe-dryer-sim-01", nama: "Simulator Virtual ESP32" }
    ];

    const dryingSessions = [
        {
            id: 1,
            id_pengguna: 1,
            device_id: "shoe-dryer-01",
            session_uuid: "uuid-phys-sess-01",
            suhu_target: 45,
            status_akhir: "selesai",
            alasan_akhir: "selesai_normal",
            mulai: "2026-11-15 08:00:00",
            selesai: "2026-11-15 08:40:00",
            kelembapan_awal: "72.50",
            kelembapan_akhir: "40.00",
            durasi_detik: 2400,
            sempat_terputus: 0
        },
        {
            id: 2,
            id_pengguna: 2,
            device_id: "shoe-dryer-01",
            session_uuid: "uuid-phys-sess-02",
            suhu_target: 50,
            status_akhir: "dibatalkan",
            alasan_akhir: "stop_manual",
            mulai: "2026-11-15 09:00:00",
            selesai: "2026-11-15 09:15:00",
            kelembapan_awal: "68.00",
            kelembapan_akhir: "55.20",
            durasi_detik: 900,
            sempat_terputus: 1
        },
        {
            id: 3,
            id_pengguna: 99,
            device_id: "shoe-dryer-01",
            session_uuid: "uuid-phys-sess-03",
            suhu_target: 45,
            status_akhir: "berjalan",
            alasan_akhir: null,
            mulai: "2026-11-15 10:00:00",
            selesai: null,
            kelembapan_awal: "75.00",
            kelembapan_akhir: null,
            durasi_detik: 0,
            sempat_terputus: 0
        },
        {
            id: 4,
            id_pengguna: 1,
            device_id: "shoe-dryer-sim-01",
            session_uuid: "uuid-sim-sess-01",
            suhu_target: 50,
            status_akhir: "selesai",
            alasan_akhir: "selesai_normal",
            mulai: "2026-11-15 11:00:00",
            selesai: "2026-11-15 11:30:00",
            kelembapan_awal: "70.00",
            kelembapan_akhir: "38.50",
            durasi_detik: 1800,
            sempat_terputus: 0
        }
    ];

    // Sengaja disimpan acak untuk menguji pengurutan waktu ASC pada endpoint log
    const telemetryLogs = [
        {
            id: 102,
            device_id: "shoe-dryer-01",
            session_id: 1,
            session_uuid: "uuid-phys-sess-01",
            waktu: "2026-11-15 08:00:10",
            suhu_ruang: "34.50",
            kelembapan: "70.00",
            suhu_pemanas: "44.00"
        },
        {
            id: 101,
            device_id: "shoe-dryer-01",
            session_id: 1,
            session_uuid: "uuid-phys-sess-01",
            waktu: "2026-11-15 08:00:00",
            suhu_ruang: "30.00",
            kelembapan: "72.50",
            suhu_pemanas: "38.00"
        },
        {
            id: 103,
            device_id: "shoe-dryer-01",
            session_id: 1,
            session_uuid: "uuid-phys-sess-01",
            waktu: "2026-11-15 08:00:05",
            suhu_ruang: "32.10",
            kelembapan: "71.20",
            suhu_pemanas: "41.50"
        },
        {
            id: 201,
            device_id: "shoe-dryer-sim-01",
            session_id: 4,
            session_uuid: "uuid-sim-sess-01",
            waktu: "2026-11-15 11:00:00",
            suhu_ruang: "28.00",
            kelembapan: "70.00",
            suhu_pemanas: "35.00"
        }
    ];

    const deviceEvents = [];
    let simulateDbError = false;

    return {
        users,
        devices,
        dryingSessions,
        telemetryLogs,
        deviceEvents,
        setSimulateDbError(flag) {
            simulateDbError = Boolean(flag);
        },

        async query(sql, params = []) {
            if (simulateDbError) {
                const err = new Error("Simulated MariaDB connection failure: credentials=root:secret123@10.0.0.5");
                err.code = "ECONNREFUSED";
                throw err;
            }

            const normalizedSql = sql.trim().replace(/\s+/g, " ");

            // 1. findDevice
            if (normalizedSql.startsWith("SELECT id, nama FROM devices WHERE id = ?")) {
                const dev = devices.filter((d) => d.id === params[0]);
                return [dev];
            }

            // 2. COUNT drying_sessions
            if (normalizedSql.startsWith("SELECT COUNT(*) AS total FROM drying_sessions ds WHERE")) {
                const devId = params[0];
                const statusFilter = params.length > 1 ? params[1] : null;
                const filtered = dryingSessions.filter(
                    (s) => s.device_id === devId && (!statusFilter || s.status_akhir === statusFilter)
                );
                return [[{ total: filtered.length }]];
            }

            // 3. SELECT drying_sessions (list / CSV)
            if (normalizedSql.includes("FROM drying_sessions ds LEFT JOIN users u ON ds.id_pengguna = u.id WHERE")) {
                const hasStatus = normalizedSql.includes("ds.status_akhir = ?");
                const hasOffset = normalizedSql.includes("OFFSET ?");
                const devId = params[0];
                const statusFilter = hasStatus ? params[1] : null;

                let filtered = dryingSessions
                    .filter((s) => s.device_id === devId && (!statusFilter || s.status_akhir === statusFilter))
                    .map((s) => {
                        const u = users.find((user) => user.id === s.id_pengguna);
                        return {
                            ...s,
                            nama_pengguna: u ? u.nama : null
                        };
                    });

                // Urutkan mulai DESC, id DESC
                filtered.sort((a, b) => {
                    if (a.mulai !== b.mulai) return b.mulai.localeCompare(a.mulai);
                    return b.id - a.id;
                });

                if (hasOffset) {
                    const limit = params[hasStatus ? 2 : 1];
                    const offset = params[hasStatus ? 3 : 2];
                    filtered = filtered.slice(offset, offset + limit);
                } else {
                    const limit = params[hasStatus ? 2 : 1];
                    filtered = filtered.slice(0, limit);
                }

                return [filtered];
            }

            // 4. SELECT drying_sessions by id & device_id
            if (normalizedSql.startsWith("SELECT id, session_uuid, device_id FROM drying_sessions WHERE id = ? AND device_id = ?")) {
                const sid = Number(params[0]);
                const devId = params[1];
                const found = dryingSessions.filter((s) => s.id === sid && s.device_id === devId);
                return [found];
            }

            // 5. SELECT drying_sessions by session_uuid & device_id
            if (normalizedSql.startsWith("SELECT id, session_uuid, device_id FROM drying_sessions WHERE session_uuid = ? AND device_id = ?")) {
                const sUuid = params[0];
                const devId = params[1];
                const found = dryingSessions.filter((s) => s.session_uuid === sUuid && s.device_id === devId);
                return [found];
            }

            // 6. SELECT telemetry_logs for session
            if (normalizedSql.includes("FROM telemetry_logs WHERE device_id = ? AND session_id = ? ORDER BY waktu ASC")) {
                const devId = params[0];
                const intSessionId = Number(params[1]);
                const logs = telemetryLogs
                    .filter((l) => l.device_id === devId && l.session_id === intSessionId)
                    .slice()
                    .sort((a, b) => {
                        if (a.waktu !== b.waktu) return a.waktu.localeCompare(b.waktu);
                        return a.id - b.id;
                    });
                return [logs];
            }

            // 7. INSERT INTO device_events
            if (normalizedSql.startsWith("INSERT INTO device_events")) {
                const [device_id, event_key, session_uuid, jenis, teks, waktu] = params;
                const duplicate = deviceEvents.find((e) => e.device_id === device_id && e.event_key === event_key);
                if (duplicate) {
                    const dupErr = new Error("Duplicate entry for uq_device_events_device_event_key");
                    dupErr.code = "ER_DUP_ENTRY";
                    dupErr.errno = 1062;
                    throw dupErr;
                }
                const newEvent = {
                    id: deviceEvents.length + 1,
                    device_id,
                    event_key,
                    session_uuid,
                    jenis,
                    teks,
                    waktu
                };
                deviceEvents.push(newEvent);
                return [{ insertId: newEvent.id, affectedRows: 1 }];
            }

            // 8. SELECT FROM device_events
            if (normalizedSql.includes("FROM device_events WHERE device_id = ? ORDER BY waktu DESC")) {
                const devId = params[0];
                const limit = Number(params[1]);
                const rows = deviceEvents
                    .filter((e) => e.device_id === devId)
                    .slice()
                    .sort((a, b) => {
                        if (a.waktu !== b.waktu) return b.waktu.localeCompare(a.waktu);
                        return b.id - a.id;
                    })
                    .slice(0, limit);
                return [rows];
            }

            return [[]];
        }
    };
}

async function runHistoryApiTests() {
    console.log("=== Running WEB-3E-C History API & Event Persistence Unit Tests ===");

    const mockDb = createHistoryMockDb();
    deviceRoutes.setDatabasePool(mockDb);
    eventService.clearEventServiceState();

    const app = express();
    app.use(express.json());
    app.use("/api/devices", deviceRoutes);

    const token = jwt.sign(
        { id: 1, email: "admin@shoedryer.id", nama: "Budi Santoso, S.T.", role: "admin" },
        TEST_JWT_SECRET,
        { expiresIn: "1h" }
    );
    const authHeader = { Authorization: `Bearer ${token}` };

    // -------------------------------------------------------------------------
    // Test 1: Request tanpa autentikasi ditolak dengan 401
    // -------------------------------------------------------------------------
    const unauthSessions = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions"
    });
    assert.strictEqual(unauthSessions.status, 401);

    const invalidTokenRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/events",
        headers: { Authorization: "Bearer token-palsu-123" }
    });
    assert.strictEqual(invalidTokenRes.status, 401);
    console.log("✓ Test 1: Request tanpa autentikasi atau token tidak valid ditolak dengan HTTP 401.");

    // -------------------------------------------------------------------------
    // Test 2: Daftar sesi berhasil & urut waktu terbaru + atribut nama_pengguna
    // -------------------------------------------------------------------------
    const sessionsRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions",
        headers: authHeader
    });
    assert.strictEqual(sessionsRes.status, 200);
    assert.strictEqual(sessionsRes.body.total, 3);
    assert.strictEqual(sessionsRes.body.page, 1);
    assert.strictEqual(sessionsRes.body.limit, 8);
    assert.strictEqual(sessionsRes.body.data.length, 3);

    // Urutan mulai terbaru: id 3 (10:00) -> id 2 (09:00) -> id 1 (08:00)
    assert.strictEqual(sessionsRes.body.data[0].id, 3);
    assert.strictEqual(sessionsRes.body.data[1].id, 2);
    assert.strictEqual(sessionsRes.body.data[2].id, 1);
    assert.strictEqual(sessionsRes.body.data[2].nama_pengguna, "Budi Santoso, S.T.");
    assert.strictEqual(typeof sessionsRes.body.data[2].kelembapan_awal, "number");
    assert.strictEqual(sessionsRes.body.data[2].kelembapan_awal, 72.5);
    assert.strictEqual(sessionsRes.body.data[2].mulai, "2026-11-15T08:00:00.000Z");
    console.log("✓ Test 2: GET /api/devices/:id/sessions mengembalikan daftar sesi terurut terbaru dengan tipe data benar.");

    // -------------------------------------------------------------------------
    // Test 3: Isolasi multi-device pada daftar sesi
    // -------------------------------------------------------------------------
    const simSessionsRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-sim-01/sessions",
        headers: authHeader
    });
    assert.strictEqual(simSessionsRes.status, 200);
    assert.strictEqual(simSessionsRes.body.total, 1);
    assert.strictEqual(simSessionsRes.body.data[0].device_id, "shoe-dryer-sim-01");
    assert.strictEqual(simSessionsRes.body.data[0].session_uuid, "uuid-sim-sess-01");
    console.log("✓ Test 3: Filter berdasarkan device_id menjaga isolasi antara perangkat fisik dan simulator.");

    // -------------------------------------------------------------------------
    // Test 4: Pagination, filter status, dan validasi parameter
    // -------------------------------------------------------------------------
    const pagedRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions?limit=2&page=2",
        headers: authHeader
    });
    assert.strictEqual(pagedRes.status, 200);
    assert.strictEqual(pagedRes.body.total, 3);
    assert.strictEqual(pagedRes.body.page, 2);
    assert.strictEqual(pagedRes.body.limit, 2);
    assert.strictEqual(pagedRes.body.data.length, 1);
    assert.strictEqual(pagedRes.body.data[0].id, 1);

    const statusFilteredRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions?status=dibatalkan",
        headers: authHeader
    });
    assert.strictEqual(statusFilteredRes.status, 200);
    assert.strictEqual(statusFilteredRes.body.total, 1);
    assert.strictEqual(statusFilteredRes.body.data[0].id, 2);

    const badPageRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions?page=0",
        headers: authHeader
    });
    assert.strictEqual(badPageRes.status, 400);

    const badLimitRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions?limit=500",
        headers: authHeader
    });
    assert.strictEqual(badLimitRes.status, 400);

    const badStatusRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions?status=ilegal",
        headers: authHeader
    });
    assert.strictEqual(badStatusRes.status, 400);
    console.log("✓ Test 4: Pagination, filter status, dan validasi parameter query bekerja dengan benar.");

    // -------------------------------------------------------------------------
    // Test 5: Perangkat atau sesi tidak ditemukan mengembalikan 404
    // -------------------------------------------------------------------------
    const unknownDevRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-99/sessions",
        headers: authHeader
    });
    assert.strictEqual(unknownDevRes.status, 404);

    const unknownSessionLogRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions/9999/log",
        headers: authHeader
    });
    assert.strictEqual(unknownSessionLogRes.status, 404);
    console.log("✓ Test 5: Perangkat atau sesi yang tidak ditemukan ditangani dengan HTTP 404.");

    // -------------------------------------------------------------------------
    // Test 6: Detail log hanya untuk sesi milik perangkat yang benar & urutan waktu ASC
    // -------------------------------------------------------------------------
    // Coba akses sesi milik shoe-dryer-sim-01 (id=4) melalui URL shoe-dryer-01 -> harus 404!
    const crossDeviceLogRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions/4/log",
        headers: authHeader
    });
    assert.strictEqual(crossDeviceLogRes.status, 404);

    // Akses sesi valid id=1 milik shoe-dryer-01 (via integer ID)
    const validLogByIdRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions/1/log",
        headers: authHeader
    });
    assert.strictEqual(validLogByIdRes.status, 200);
    assert.strictEqual(validLogByIdRes.body.length, 3);
    assert.strictEqual(validLogByIdRes.body[0].waktu, "2026-11-15T08:00:00.000Z");
    assert.strictEqual(validLogByIdRes.body[1].waktu, "2026-11-15T08:00:05.000Z");
    assert.strictEqual(validLogByIdRes.body[2].waktu, "2026-11-15T08:00:10.000Z");
    assert.strictEqual(validLogByIdRes.body[0].suhu_ruang, 30.0);
    assert.strictEqual(validLogByIdRes.body[0].kelembapan, 72.5);

    // Akses sesi valid via session_uuid (kompatibilitas useLive.ts)
    const validLogByUuidRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions/uuid-phys-sess-01/log",
        headers: authHeader
    });
    assert.strictEqual(validLogByUuidRes.status, 200);
    assert.strictEqual(validLogByUuidRes.body.length, 3);
    console.log("✓ Test 6: Detail log memvalidasi kepemilikan perangkat, mendukung ID/UUID, dan mengurutkan waktu secara ASC.");

    // -------------------------------------------------------------------------
    // Test 7: Ekspor CSV memiliki header, escaping valid, dan tidak mencampur perangkat
    // -------------------------------------------------------------------------
    const csvRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions.csv",
        headers: authHeader
    });
    assert.strictEqual(csvRes.status, 200);
    assert.ok(csvRes.headers["content-type"].includes("text/csv"));
    assert.ok(csvRes.headers["content-disposition"].includes('filename="riwayat-sesi-shoe-dryer-01.csv"'));

    const csvText = csvRes.text;
    assert.ok(
        csvText.startsWith("id,session_uuid,device_id,nama_pengguna,mulai,selesai,suhu_target,status_akhir,alasan_akhir,kelembapan_awal,kelembapan_akhir,durasi_detik,sempat_terputus\n"),
        "Header CSV harus sesuai spesifikasi"
    );
    // Nama pengguna dengan koma: "Budi Santoso, S.T." harus ter-quote
    assert.ok(csvText.includes('"Budi Santoso, S.T."'), "Field dengan koma harus di-escape dengan tanda kutip");
    // Nama pengguna dengan kutip ganda dan newline: 'Operator "Shift" Malam\nTim B'
    assert.ok(csvText.includes('"Operator ""Shift"" Malam\nTim B"'), "Field dengan kutip dan newline harus di-escape sesuai RFC 4180");
    // Tidak boleh mengandung data milik shoe-dryer-sim-01
    assert.strictEqual(csvText.includes("shoe-dryer-sim-01"), false, "CSV tidak boleh mencampur perangkat lain");
    assert.strictEqual(csvText.includes("uuid-sim-sess-01"), false);

    // Pengujian filter status pada ekspor CSV
    const csvSelesaiRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions.csv?status=selesai",
        headers: authHeader
    });
    assert.strictEqual(csvSelesaiRes.status, 200);
    const csvSelesaiText = csvSelesaiRes.text;
    assert.ok(csvSelesaiText.includes("uuid-phys-sess-01"), "Harus menyertakan sesi berstatus selesai");
    assert.strictEqual(csvSelesaiText.includes("uuid-phys-sess-02"), false, "Tidak boleh menyertakan sesi berstatus dibatalkan");
    assert.strictEqual(csvSelesaiText.includes("uuid-phys-sess-03"), false, "Tidak boleh menyertakan sesi berstatus berjalan");

    const csvDibatalkanRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions.csv?status=dibatalkan",
        headers: authHeader
    });
    assert.strictEqual(csvDibatalkanRes.status, 200);
    const csvDibatalkanText = csvDibatalkanRes.text;
    assert.ok(csvDibatalkanText.includes("uuid-phys-sess-02"), "Harus menyertakan sesi berstatus dibatalkan");
    assert.strictEqual(csvDibatalkanText.includes("uuid-phys-sess-01"), false, "Tidak boleh menyertakan sesi berstatus selesai");
    assert.strictEqual(csvDibatalkanText.includes("uuid-phys-sess-03"), false, "Tidak boleh menyertakan sesi berstatus berjalan");
    console.log("✓ Test 7: Ekspor CSV menghasilkan header, escaping koma/kutip/newline/NULL yang valid, mendukung filter status, dan terisolasi per perangkat.");

    // -------------------------------------------------------------------------
    // Test 8: Event persistence, deduplikasi, dan endpoint GET /api/devices/:id/events
    // -------------------------------------------------------------------------
    // 8a. Transisi DRYING pertama pada shoe-dryer-01
    await eventService.handleTelemetryEvent({
        device_id: "shoe-dryer-01",
        message_id: "msg-ev-1",
        measured_at: "2026-11-15T12:00:00.000Z",
        sensors: { temperature: 30, humidity: 70, heater_temperature: 35 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: "uuid-ev-session-1"
    });

    // 8b. Telemetry DRYING kedua pada sesi yang sama TIDAK boleh menduplikasi event mulai
    await eventService.handleTelemetryEvent({
        device_id: "shoe-dryer-01",
        message_id: "msg-ev-2",
        measured_at: "2026-11-15T12:00:05.000Z",
        sensors: { temperature: 32, humidity: 68, heater_temperature: 40 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: "uuid-ev-session-1"
    });

    // 8c. Pemanggilan recordEvent duplikat dengan eventKey yang sama (uji deduplikasi DB & in-memory)
    const dupRes = await eventService.recordEvent({
        deviceId: "shoe-dryer-01",
        eventKey: "session_start:uuid-ev-session-1",
        sessionUuid: "uuid-ev-session-1",
        jenis: "mulai",
        teks: "Sesi dimulai dengan mode 45 °C",
        waktu: "2026-11-15T12:00:00.000Z"
    });
    assert.strictEqual(dupRes.status, "duplicate");

    // 8d. Command ACK set_mode applied
    await eventService.handleCommandAckEvent({
        command: {
            command_id: "cmd-mode-50",
            device_id: "shoe-dryer-01",
            type: "set_mode",
            session_id: "uuid-ev-session-1",
            data: { temperature_target: 50 }
        },
        ack: {
            ack_id: "ack-mode-50",
            device_id: "shoe-dryer-01",
            command_id: "cmd-mode-50",
            status: "applied",
            acknowledged_at: "2026-11-15T12:05:00.000Z",
            session_id: "uuid-ev-session-1"
        }
    });

    // 8e. Transisi DONE pada shoe-dryer-01
    await eventService.handleTelemetryEvent({
        device_id: "shoe-dryer-01",
        message_id: "msg-ev-3",
        measured_at: "2026-11-15T12:30:00.000Z",
        sensors: { temperature: 44, humidity: 40, heater_temperature: 42 },
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: "uuid-ev-session-1"
    });

    // 8f. Event pada simulator shoe-dryer-sim-01 (untuk memastikan tidak bocor ke shoe-dryer-01)
    await eventService.handleTelemetryEvent({
        device_id: "shoe-dryer-sim-01",
        message_id: "msg-sim-ev-1",
        measured_at: "2026-11-15T12:40:00.000Z",
        sensors: { temperature: 48, humidity: 60, heater_temperature: 54 },
        actuators: { heater: false, fan: true, uv: false, buzzer: true },
        state: { system: "OVERHEAT", temperature_target: 50 },
        session_id: "uuid-sim-overheat"
    });

    const eventsRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/events",
        headers: authHeader
    });
    assert.strictEqual(eventsRes.status, 200);
    assert.strictEqual(eventsRes.body.length, 3, "Harus tepat 3 event unik untuk shoe-dryer-01");
    // Urutan terbaru (DESC): selesai (12:30) -> pemanas (12:05) -> mulai (12:00)
    assert.strictEqual(eventsRes.body[0].jenis, "selesai");
    assert.strictEqual(eventsRes.body[0].waktu, "2026-11-15T12:30:00.000Z");
    assert.strictEqual(eventsRes.body[1].jenis, "pemanas");
    assert.strictEqual(eventsRes.body[2].jenis, "mulai");

    const simEventsRes = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-sim-01/events",
        headers: authHeader
    });
    assert.strictEqual(simEventsRes.status, 200);
    assert.strictEqual(simEventsRes.body.length, 1);
    assert.strictEqual(simEventsRes.body[0].jenis, "putus");
    assert.ok(simEventsRes.body[0].teks.includes("OVERHEAT"));
    console.log("✓ Test 8: Event persistence, deduplikasi, dan GET /api/devices/:id/events berfungsi akurat dan terisolasi.");

    // -------------------------------------------------------------------------
    // Test 9: Database error menghasilkan response 500 yang aman tanpa bocor credential/stack
    // -------------------------------------------------------------------------
    mockDb.setSimulateDbError(true);

    const errSessions = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions",
        headers: authHeader
    });
    assert.strictEqual(errSessions.status, 500);
    assert.strictEqual(errSessions.text.includes("secret123"), false, "Tidak boleh membocorkan credential DB");
    assert.strictEqual(errSessions.text.includes("ECONNREFUSED"), false, "Tidak boleh membocorkan detail internal DB");

    const errCsv = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions.csv",
        headers: authHeader
    });
    assert.strictEqual(errCsv.status, 500);
    assert.strictEqual(errCsv.text.includes("secret123"), false);

    const errLog = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/sessions/1/log",
        headers: authHeader
    });
    assert.strictEqual(errLog.status, 500);
    assert.strictEqual(errLog.text.includes("secret123"), false);

    const errEvents = await invokeExpressApp(app, {
        method: "GET",
        url: "/api/devices/shoe-dryer-01/events",
        headers: authHeader
    });
    assert.strictEqual(errEvents.status, 500);
    assert.strictEqual(errEvents.text.includes("secret123"), false);

    mockDb.setSimulateDbError(false);
    console.log("✓ Test 9: Database error menghasilkan response HTTP 500 yang aman tanpa membocorkan credential atau stack trace.");

    // -------------------------------------------------------------------------
    // Test 10: Koreksi event req_mode narasi permintaan dan reset sessionUuid saat IDLE
    // -------------------------------------------------------------------------
    // 10a. Event req_mode mencatat narasi permintaan (bukan klaim bahwa mode sudah diterapkan)
    await eventService.handleRequestProcessedEvent({
        device_id: "shoe-dryer-01",
        request_id: "req-mode-narrative-test",
        type: "set_mode",
        data: { temperature_target: 50 },
        requested_at: "2026-11-15T13:00:00.000Z"
    });

    const reqModeEvent = mockDb.deviceEvents.find((e) => e.event_key === "req_mode:req-mode-narrative-test");
    assert.ok(reqModeEvent, "Event req_mode harus tersimpan");
    assert.strictEqual(reqModeEvent.jenis, "pemanas");
    assert.strictEqual(reqModeEvent.teks, "Permintaan ubah mode suhu dari tombol fisik (50 °C)");
    assert.strictEqual(reqModeEvent.teks.includes("diubah dari"), false, "Tidak boleh mengklaim mode sudah diubah sebelum dievaluasi");

    // 10b. Saat telemetri menunjukkan systemState === 'IDLE', sessionUuid pada lastDeviceState di-reset ke null
    const devTestIdle = "shoe-dryer-sim-01";
    eventService.clearEventServiceState();

    // 1. Sesi DRYING aktif dengan UUID tertentu
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-idle-test-1",
        measured_at: "2026-11-15T14:00:00.000Z",
        sensors: { temperature: 35, humidity: 65, heater_temperature: 40 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: "uuid-old-session-to-clear"
    });
    assert.strictEqual(eventService.lastDeviceState.get(devTestIdle).sessionUuid, "uuid-old-session-to-clear");

    // 2. Sesi DONE
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-idle-test-2",
        measured_at: "2026-11-15T14:40:00.000Z",
        sensors: { temperature: 45, humidity: 40, heater_temperature: 42 },
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: "uuid-old-session-to-clear"
    });

    // 3. Perangkat masuk ke kondisi IDLE (standby)
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-idle-test-3",
        measured_at: "2026-11-15T15:00:00.000Z",
        sensors: { temperature: 28, humidity: 60, heater_temperature: 28 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    });
    assert.strictEqual(
        eventService.lastDeviceState.get(devTestIdle).sessionUuid,
        null,
        "sessionUuid pada lastDeviceState harus di-reset ke null saat perangkat masuk ke IDLE"
    );

    // 4. Terjadi fault OVERHEAT saat perangkat berada di standby (IDLE)
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-standby-fault",
        measured_at: "2026-11-15T16:00:00.000Z",
        sensors: { temperature: 50, humidity: 55, heater_temperature: 55 },
        actuators: { heater: false, fan: true, uv: false, buzzer: true },
        state: { system: "OVERHEAT", temperature_target: null },
        session_id: null
    });

    const standbyFaultEvent = mockDb.deviceEvents.find((e) => e.device_id === devTestIdle && e.event_key === "fault_overheat:msg-standby-fault");
    assert.ok(standbyFaultEvent, "Event fault overheat saat standby harus tercatat");
    assert.strictEqual(
        standbyFaultEvent.session_uuid,
        null,
        "Event fault saat standby tidak boleh menggunakan UUID sesi lama!"
    );

    // 5. Uji juga untuk fault sensor (ERROR_SENSOR) saat standby
    eventService.clearEventServiceState();
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-idle-test-4",
        measured_at: "2026-11-15T16:10:00.000Z",
        sensors: { temperature: 28, humidity: 60, heater_temperature: 28 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    });
    await eventService.handleTelemetryEvent({
        device_id: devTestIdle,
        message_id: "msg-standby-sensor-fault",
        measured_at: "2026-11-15T16:15:00.000Z",
        sensors: { temperature: null, humidity: null, heater_temperature: 28 },
        actuators: { heater: false, fan: false, uv: false, buzzer: true },
        state: { system: "ERROR_SENSOR", temperature_target: null },
        session_id: null
    });
    const standbySensorFault = mockDb.deviceEvents.find((e) => e.device_id === devTestIdle && e.event_key === "fault_sensor:msg-standby-sensor-fault");
    assert.ok(standbySensorFault, "Event fault sensor saat standby harus tercatat");
    assert.strictEqual(
        standbySensorFault.session_uuid,
        null,
        "Event fault sensor saat standby tidak boleh menggunakan UUID sesi lama!"
    );

    console.log("✓ Test 10: Teks req_mode berupa narasi permintaan dan sessionUuid bersih (null) saat standby/IDLE.");

    console.log("\n=== All 10 History API & Event Persistence Test Suites Passed Successfully! ===");
}

if (require.main === module) {
    runHistoryApiTests().catch((err) => {
        console.error("History API test suite failed:", err);
        process.exit(1);
    });
}

module.exports = { runHistoryApiTests };
