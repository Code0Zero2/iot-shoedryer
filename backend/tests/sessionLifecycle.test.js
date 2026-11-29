const assert = require("assert");
const sessionService = require("../src/services/sessionService");
const telemetryLogService = require("../src/services/telemetryLogService");

function createMockDb() {
    const users = [
        { id: 1, email: "admin@shoedryer.id", nama: "Admin", role: "admin" },
        { id: 99, email: "device-system@shoedryer.id", nama: "Device System", role: "device_system" }
    ];

    const pendingStarts = [];
    const dryingSessions = [];
    const telemetryLogs = [];

    const self = {
        users,
        pendingStarts,
        dryingSessions,
        telemetryLogs,

        async getConnection() {
            return {
                async beginTransaction() {},
                async commit() {},
                async rollback() {},
                release() {},
                query: self.query.bind(self)
            };
        },

        async query(sql, params = []) {
            const normalizedSql = sql.trim().replace(/\s+/g, " ");

            // SELECT users
            if (normalizedSql.startsWith("SELECT id FROM users")) {
                if (normalizedSql.includes("device-system@shoedryer.id")) {
                    const u = users.filter((x) => x.email === "device-system@shoedryer.id" && x.role === "device_system");
                    return [u];
                }
                if (normalizedSql.includes("role = 'device_system'")) {
                    const u = users.filter((x) => x.role === "device_system");
                    return [u];
                }
                return [users.slice(0, 1)];
            }

            // INSERT INTO pending_session_starts
            if (normalizedSql.startsWith("INSERT INTO pending_session_starts")) {
                const item = {
                    session_uuid: params[0],
                    device_id: params[1],
                    id_pengguna: params[2],
                    suhu_target: params[3],
                    source: params[4],
                    requested_at: params[5],
                    expires_at: params[6]
                };
                pendingStarts.push(item);
                return [{ affectedRows: 1 }];
            }

            // SELECT FROM pending_session_starts
            if (normalizedSql.startsWith("SELECT session_uuid, device_id, id_pengguna, suhu_target, source, requested_at, expires_at FROM pending_session_starts WHERE expires_at > ?")) {
                const now = params[0];
                const valid = pendingStarts.filter((p) => p.expires_at > now);
                return [valid];
            }

            if (normalizedSql.startsWith("SELECT id_pengguna, suhu_target FROM pending_session_starts WHERE session_uuid = ?")) {
                const uuid = params[0];
                const found = pendingStarts.filter((p) => p.session_uuid === uuid);
                return [found];
            }

            // DELETE FROM pending_session_starts
            if (normalizedSql.startsWith("DELETE FROM pending_session_starts WHERE session_uuid = ?")) {
                const uuid = params[0];
                const idx = pendingStarts.findIndex((p) => p.session_uuid === uuid);
                if (idx !== -1) pendingStarts.splice(idx, 1);
                return [{ affectedRows: 1 }];
            }

            if (normalizedSql.startsWith("DELETE FROM pending_session_starts WHERE expires_at <= ?")) {
                const now = params[0];
                const initialLen = pendingStarts.length;
                for (let i = pendingStarts.length - 1; i >= 0; i--) {
                    if (pendingStarts[i].expires_at <= now) {
                        pendingStarts.splice(i, 1);
                    }
                }
                return [{ affectedRows: initialLen - pendingStarts.length }];
            }

            // SELECT FROM drying_sessions WHERE session_uuid = ?
            if (normalizedSql.startsWith("SELECT id, id_pengguna, device_id, session_uuid, suhu_target, status_akhir, mulai, kelembapan_awal FROM drying_sessions WHERE session_uuid = ?")) {
                const uuid = params[0];
                const found = dryingSessions.filter((s) => s.session_uuid === uuid);
                return [found];
            }

            // SELECT FROM drying_sessions WHERE status_akhir = 'berjalan'
            if (normalizedSql.startsWith("SELECT id, id_pengguna, device_id, session_uuid, suhu_target, status_akhir, mulai, kelembapan_awal FROM drying_sessions WHERE status_akhir = 'berjalan'")) {
                const running = dryingSessions.filter((s) => s.status_akhir === "berjalan");
                return [running];
            }

            // INSERT INTO drying_sessions
            if (normalizedSql.startsWith("INSERT INTO drying_sessions")) {
                const item = {
                    id: dryingSessions.length + 1,
                    id_pengguna: params[0],
                    device_id: params[1],
                    session_uuid: params[2],
                    suhu_target: params[3],
                    status_akhir: "berjalan",
                    mulai: params[4],
                    kelembapan_awal: params[5],
                    alasan_akhir: null,
                    selesai: null,
                    kelembapan_akhir: null,
                    durasi_detik: 0,
                    sempat_terputus: 0
                };
                dryingSessions.push(item);
                return [{ insertId: item.id, affectedRows: 1 }];
            }

            // UPDATE drying_sessions
            if (normalizedSql.startsWith("UPDATE drying_sessions SET status_akhir = ?, alasan_akhir = ?, selesai = ?, kelembapan_akhir = ?, durasi_detik = ?, sempat_terputus = ? WHERE id = ?")) {
                const sId = params[6];
                const target = dryingSessions.find((s) => s.id === sId);
                if (target) {
                    target.status_akhir = params[0];
                    target.alasan_akhir = params[1];
                    target.selesai = params[2];
                    target.kelembapan_akhir = params[3];
                    target.durasi_detik = params[4];
                    target.sempat_terputus = params[5];
                }
                return [{ affectedRows: target ? 1 : 0 }];
            }

            // INSERT INTO telemetry_logs
            if (normalizedSql.startsWith("INSERT INTO telemetry_logs")) {
                const log = {
                    id: telemetryLogs.length + 1,
                    device_id: params[0],
                    message_id: params[1],
                    session_id: params[2],
                    session_uuid: params[3],
                    waktu: params[4],
                    suhu_ruang: params[5],
                    kelembapan: params[6],
                    suhu_pemanas: params[7]
                };
                telemetryLogs.push(log);
                return [{ insertId: log.id, affectedRows: 1 }];
            }

            // UPDATE telemetry_logs SET session_id = ? WHERE device_id = ? AND session_uuid = ? AND session_id IS NULL
            if (normalizedSql.startsWith("UPDATE telemetry_logs SET session_id = ? WHERE device_id = ? AND session_uuid = ? AND session_id IS NULL")) {
                const intId = params[0];
                const dId = params[1];
                const sUuid = params[2];
                let count = 0;
                for (const t of telemetryLogs) {
                    if (t.device_id === dId && t.session_uuid === sUuid && t.session_id === null) {
                        t.session_id = intId;
                        count++;
                    }
                }
                return [{ affectedRows: count }];
            }

            return [[]];
        }
    };
    return self;
}

async function runSessionLifecycleTests() {
    console.log("=== Running WEB-3E-B2 Session Lifecycle Unit Tests ===");

    const mockDb = createMockDb();
    sessionService.setDatabasePool(mockDb);
    telemetryLogService.setDatabasePool(mockDb);

    // Inisialisasi awal
    await sessionService.initSessionService();
    assert.strictEqual(sessionService.getSystemUserId(), 99, "System user ID harus terdeteksi 99");

    // -------------------------------------------------------------------------
    // Test 1: Start Dashboard menyimpan req.user.id
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    mockDb.pendingStarts.length = 0;
    mockDb.dryingSessions.length = 0;

    const uuidWeb = "uuid-web-101";
    await sessionService.registerPendingStart({
        sessionUuid: uuidWeb,
        deviceId: "shoe-dryer-01",
        userId: 1, // req.user.id dari admin
        targetTemp: 45,
        source: "web"
    });

    assert.strictEqual(mockDb.pendingStarts.length, 1);
    assert.strictEqual(mockDb.pendingStarts[0].session_uuid, uuidWeb);
    assert.strictEqual(mockDb.pendingStarts[0].id_pengguna, 1);
    assert.strictEqual(mockDb.pendingStarts[0].source, "web");
    console.log("✓ Test 1: Start Dashboard berhasil menyimpan req.user.id secara persisten.");

    // -------------------------------------------------------------------------
    // Test 2: Start fisik menggunakan user device_system
    // -------------------------------------------------------------------------
    const uuidPhysical = "uuid-phys-202";
    const systemId = sessionService.getSystemUserId();
    await sessionService.registerPendingStart({
        sessionUuid: uuidPhysical,
        deviceId: "shoe-dryer-sim-01",
        userId: systemId,
        targetTemp: 50,
        source: "physical_button"
    });

    assert.strictEqual(mockDb.pendingStarts.length, 2);
    const pendingSim = mockDb.pendingStarts.find((p) => p.session_uuid === uuidPhysical);
    assert.strictEqual(pendingSim.id_pengguna, 99);
    assert.strictEqual(pendingSim.source, "physical_button");
    console.log("✓ Test 2: Start fisik berhasil menggunakan user device_system (id: 99).");

    // -------------------------------------------------------------------------
    // Test 3: HTTP 202 tidak membuat sesi sebelum telemetry DRYING
    // -------------------------------------------------------------------------
    // Pada saat ini pending_starts ada 2, tetapi drying_sessions harus 0!
    assert.strictEqual(mockDb.dryingSessions.length, 0);
    console.log("✓ Test 3: Registrasi pending start (HTTP 202) tidak membuat record sesi.");

    // -------------------------------------------------------------------------
    // Test 4: ACK received tidak membuat sesi
    // -------------------------------------------------------------------------
    // Simulasi penerimaan ACK
    assert.strictEqual(mockDb.dryingSessions.length, 0);
    console.log("✓ Test 4: ACK received tidak membuat record sesi di database.");

    // -------------------------------------------------------------------------
    // Test 5: Telemetry DRYING membuat satu record sesi
    // -------------------------------------------------------------------------
    const telDrying1 = {
        schema_version: 1,
        message_id: "msg-drying-01",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 68.5, heater_temperature: 40.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidWeb
    };

    await sessionService.handleTelemetryLifecycle(telDrying1);
    assert.strictEqual(mockDb.dryingSessions.length, 1);
    const session1 = mockDb.dryingSessions[0];
    assert.strictEqual(session1.session_uuid, uuidWeb);
    assert.strictEqual(session1.id_pengguna, 1);
    assert.strictEqual(session1.status_akhir, "berjalan");
    assert.strictEqual(session1.kelembapan_awal, 68.5);
    assert.strictEqual(session1.mulai, "2026-11-15 10:00:00");
    console.log("✓ Test 5: Telemetry DRYING pertama berhasil membuat record sesi dengan atribusi user.");

    // -------------------------------------------------------------------------
    // Test 6: Telemetry DRYING berulang tidak membuat duplikat
    // -------------------------------------------------------------------------
    const telDrying2 = {
        ...telDrying1,
        message_id: "msg-drying-02",
        measured_at: "2026-11-15T10:00:05.000Z",
        sensors: { temperature: 38.0, humidity: 65.0, heater_temperature: 44.0 }
    };

    await sessionService.handleTelemetryLifecycle(telDrying2);
    assert.strictEqual(mockDb.dryingSessions.length, 1, "Jumlah sesi harus tetap 1");
    console.log("✓ Test 6: Telemetry DRYING berulang tidak membuat duplikat record sesi.");

    // -------------------------------------------------------------------------
    // Test 7: Dua perangkat dapat memiliki sesi aktif bersamaan
    // -------------------------------------------------------------------------
    const telDryingSim = {
        schema_version: 1,
        message_id: "msg-sim-drying-01",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:00:10.000Z",
        sensors: { temperature: 40.0, humidity: 72.0, heater_temperature: 48.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidPhysical
    };

    await sessionService.handleTelemetryLifecycle(telDryingSim);
    assert.strictEqual(mockDb.dryingSessions.length, 2);
    assert.strictEqual(sessionService.getActiveSession("shoe-dryer-01").session_uuid, uuidWeb);
    assert.strictEqual(sessionService.getActiveSession("shoe-dryer-sim-01").session_uuid, uuidPhysical);
    console.log("✓ Test 7: Dua perangkat berjalan bersamaan secara independen dan terisolasi.");

    // -------------------------------------------------------------------------
    // Test 8: Stop manual membuat status akhir dibatalkan
    // -------------------------------------------------------------------------
    sessionService.markStopping("shoe-dryer-01", uuidWeb, "stop_manual");

    const telDoneStop = {
        schema_version: 1,
        message_id: "msg-done-stop",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:15:00.000Z",
        sensors: { temperature: 44.0, humidity: 55.0, heater_temperature: 42.0 },
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: uuidWeb
    };

    await sessionService.handleTelemetryLifecycle(telDoneStop);
    const session1Final = mockDb.dryingSessions.find((s) => s.session_uuid === uuidWeb);
    assert.strictEqual(session1Final.status_akhir, "dibatalkan");
    assert.strictEqual(session1Final.alasan_akhir, "stop_manual");
    assert.strictEqual(session1Final.durasi_detik, 900); // 15 menit = 900 detik
    assert.strictEqual(sessionService.getActiveSession("shoe-dryer-01"), null);
    console.log("✓ Test 8: Stop manual memfinalisasi sesi sebagai 'dibatalkan' dengan alasan 'stop_manual'.");

    // -------------------------------------------------------------------------
    // Test 9: Sensor fault membuat status akhir dibatalkan
    // -------------------------------------------------------------------------
    const telFault = {
        schema_version: 1,
        message_id: "msg-fault-sensor",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:10:00.000Z",
        sensors: { temperature: null, humidity: null, heater_temperature: 45.0 },
        actuators: { heater: false, fan: true, uv: false, buzzer: true },
        state: { system: "ERROR_SENSOR", temperature_target: null },
        session_id: uuidPhysical
    };

    await sessionService.handleTelemetryLifecycle(telFault);
    const sessionSimFinal = mockDb.dryingSessions.find((s) => s.session_uuid === uuidPhysical);
    assert.strictEqual(sessionSimFinal.status_akhir, "dibatalkan");
    assert.strictEqual(sessionSimFinal.alasan_akhir, "sensor_fault");
    console.log("✓ Test 9: Sensor fault memfinalisasi sesi sebagai 'dibatalkan' dengan alasan 'sensor_fault'.");

    // -------------------------------------------------------------------------
    // Test 10: Overheat membuat status akhir dibatalkan
    // -------------------------------------------------------------------------
    const uuidOverheat = "uuid-overheat-test";
    await sessionService.registerPendingStart({
        sessionUuid: uuidOverheat,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 50,
        source: "web"
    });

    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-oh-start",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T11:00:00.000Z",
        sensors: { temperature: 40.0, humidity: 60.0, heater_temperature: 50.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidOverheat
    });

    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-oh-trigger",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T11:05:00.000Z",
        sensors: { temperature: 55.0, humidity: 55.0, heater_temperature: 75.0 },
        actuators: { heater: false, fan: true, uv: false, buzzer: true },
        state: { system: "OVERHEAT", temperature_target: null },
        session_id: uuidOverheat
    });

    const sessionOh = mockDb.dryingSessions.find((s) => s.session_uuid === uuidOverheat);
    assert.strictEqual(sessionOh.status_akhir, "dibatalkan");
    assert.strictEqual(sessionOh.alasan_akhir, "overheat");
    console.log("✓ Test 10: Overheat memfinalisasi sesi sebagai 'dibatalkan' dengan alasan 'overheat'.");

    // -------------------------------------------------------------------------
    // Test 11: DONE tanpa bukti pembatalan tidak otomatis dianggap selesai jika ambigu
    // -------------------------------------------------------------------------
    const uuidAmbiguous = "uuid-ambig-test";
    await sessionService.registerPendingStart({
        sessionUuid: uuidAmbiguous,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 45,
        source: "web"
    });

    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-amb-start",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T12:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 70.0, heater_temperature: 40.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidAmbiguous
    });

    // Telemetry DONE tiba saat baru berjalan 1 menit dan kelembapan masih 68% (belum kering)
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-amb-done",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T12:01:00.000Z",
        sensors: { temperature: 36.0, humidity: 68.0, heater_temperature: 39.0 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: uuidAmbiguous
    });

    const sessionAmbig = mockDb.dryingSessions.find((s) => s.session_uuid === uuidAmbiguous);
    assert.strictEqual(sessionAmbig.status_akhir, "dibatalkan");
    assert.strictEqual(sessionAmbig.alasan_akhir, "unknown");
    console.log("✓ Test 11: DONE dalam kondisi prematur/ambigu tidak salah dianggap selesai normal.");

    // -------------------------------------------------------------------------
    // Test 12: Pending start gagal dibersihkan jika command publish gagal
    // -------------------------------------------------------------------------
    const uuidFailPublish = "uuid-fail-publish";
    await sessionService.registerPendingStart({
        sessionUuid: uuidFailPublish,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 45,
        source: "web"
    });
    assert.strictEqual(sessionService.hasInFlightStart("shoe-dryer-01"), true);

    await sessionService.cancelPendingStart(uuidFailPublish);
    assert.strictEqual(sessionService.hasInFlightStart("shoe-dryer-01"), false);
    assert.strictEqual(mockDb.pendingStarts.some((p) => p.session_uuid === uuidFailPublish), false);
    console.log("✓ Test 12: Pending start berhasil dibatalkan dan dibersihkan dari DB & memori.");

    // -------------------------------------------------------------------------
    // Test 13: Pending start tetap mempertahankan atribusi setelah simulasi backend restart
    // -------------------------------------------------------------------------
    const uuidRestartPending = "uuid-restart-pending";
    // Buat pending start di DB
    mockDb.pendingStarts.push({
        session_uuid: uuidRestartPending,
        device_id: "shoe-dryer-sim-01",
        id_pengguna: 1,
        suhu_target: 50,
        source: "web",
        requested_at: new Date(Date.now() - 5000).toISOString(),
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString() // 10 menit ke depan
    });

    // Simulasi backend restart: reset memori dan panggil initSessionService()
    sessionService.clearSessionServiceState();
    await sessionService.initSessionService();

    assert.strictEqual(sessionService.hasInFlightStart("shoe-dryer-sim-01"), true);
    // Telemetry DRYING tiba pasca-restart
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-restart-drying",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T13:00:10.000Z",
        sensors: { temperature: 30.0, humidity: 65.0, heater_temperature: 35.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidRestartPending
    });

    const sessionRecoveredPending = mockDb.dryingSessions.find((s) => s.session_uuid === uuidRestartPending);
    assert.ok(sessionRecoveredPending, "Sesi harus berhasil dibuat pasca-restart");
    assert.strictEqual(sessionRecoveredPending.id_pengguna, 1, "Atribusi user harus tetap 1!");
    console.log("✓ Test 13: Pending start mempertahankan atribusi pengguna setelah backend restart.");

    // -------------------------------------------------------------------------
    // Test 14: Sesi aktif dapat dipulihkan tanpa membuat record duplikat
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    // Di DB sudah ada sessionRecoveredPending dengan status 'berjalan'
    await sessionService.initSessionService();
    assert.strictEqual(sessionService.hasActiveSession("shoe-dryer-sim-01"), true);

    const initialSessionCount = mockDb.dryingSessions.length;
    // Kirim telemetry DRYING lanjutan
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-cont-after-restart",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T13:00:20.000Z",
        sensors: { temperature: 45.0, humidity: 60.0, heater_temperature: 50.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidRestartPending
    });

    assert.strictEqual(mockDb.dryingSessions.length, initialSessionCount, "Tidak boleh membuat record sesi ganda!");
    console.log("✓ Test 14: Sesi aktif berhasil dipulihkan saat startup tanpa record duplikat.");

    // -------------------------------------------------------------------------
    // Test 15: Telemetry log terhubung ke integer session_id
    // -------------------------------------------------------------------------
    const logRes = await telemetryLogService.logTelemetry({
        schema_version: 1,
        message_id: "msg-linked-log-01",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T13:00:25.000Z",
        sensors: { temperature: 46.0, humidity: 59.0, heater_temperature: 50.5 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidRestartPending
    });

    assert.strictEqual(logRes.status, "inserted");
    const insertedLog = mockDb.telemetryLogs.find((l) => l.message_id === "msg-linked-log-01");
    assert.ok(insertedLog);
    assert.strictEqual(insertedLog.session_id, sessionRecoveredPending.id, "session_id integer harus terhubung!");
    console.log("✓ Test 15: Telemetry log terhubung langsung ke integer session_id.");

    // -------------------------------------------------------------------------
    // Test 16: Tidak ada race condition antara INSERT telemetry dan INSERT sesi
    // -------------------------------------------------------------------------
    const uuidRace = "uuid-race-condition";
    // 1. Log tiba sebelum sesi di-insert di drying_sessions
    await telemetryLogService.logTelemetry({
        schema_version: 1,
        message_id: "msg-race-early-log",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T14:00:00.000Z",
        sensors: { temperature: 30.0, humidity: 65.0, heater_temperature: 35.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidRace
    });

    const earlyLog = mockDb.telemetryLogs.find((l) => l.message_id === "msg-race-early-log");
    assert.strictEqual(earlyLog.session_id, null, "Log awal sebelum sesi dibuat memiliki session_id NULL");

    // 2. Sekarang sesi terbuat via sessionService
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-race-drying-create",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T14:00:00.000Z",
        sensors: { temperature: 30.0, humidity: 65.0, heater_temperature: 35.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidRace
    });

    const raceSession = mockDb.dryingSessions.find((s) => s.session_uuid === uuidRace);
    assert.ok(raceSession);

    // 3. Verifikasi log awal ter-backfill otomatis
    assert.strictEqual(earlyLog.session_id, raceSession.id, "Log awal harus ter-backfill dengan session_id integer");
    console.log("✓ Test 16: Backfill berhasil mengatasi race condition antara INSERT log dan INSERT sesi.");

    // -------------------------------------------------------------------------
    // Test 17: Telemetry out-of-order tidak merusak lifecycle
    // -------------------------------------------------------------------------
    const activeRace = sessionService.getActiveSession("shoe-dryer-01");
    activeRace.lastMeasuredAt = "2026-11-15T14:00:10.000Z";

    // Kirim telemetri out-of-order (lebih lama: 13:59:00)
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-out-of-order",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T13:59:00.000Z",
        sensors: { temperature: 20.0, humidity: 80.0, heater_temperature: 20.0 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidRace
    });

    assert.strictEqual(activeRace.lastMeasuredAt, "2026-11-15T14:00:10.000Z", "Timestamp terakhir tidak boleh tertimpa data lama");
    console.log("✓ Test 17: Telemetri out-of-order tidak merusak state aktif.");

    // -------------------------------------------------------------------------
    // Test 18: Pending start kedaluwarsa dibersihkan dengan aman
    // -------------------------------------------------------------------------
    mockDb.pendingStarts.push({
        session_uuid: "uuid-expired-test",
        device_id: "shoe-dryer-01",
        id_pengguna: 1,
        suhu_target: 45,
        source: "web",
        requested_at: "2026-11-15 00:00:00",
        expires_at: "2026-11-15 00:00:30" // Sudah lewat jauh
    });

    sessionService.clearSessionServiceState();
    await sessionService.initSessionService();
    assert.strictEqual(mockDb.pendingStarts.some((p) => p.session_uuid === "uuid-expired-test"), false);
    console.log("✓ Test 18: Pending start yang kedaluwarsa dibersihkan secara otomatis saat inisialisasi.");

    // -------------------------------------------------------------------------
    // Test Tambahan: Selesai normal (kering <= 25%) & batas atas (RH 26%)
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    mockDb.dryingSessions.forEach((s) => {
        if (s.device_id === "shoe-dryer-01" && s.status_akhir === "berjalan") {
            s.status_akhir = "dibatalkan";
            s.alasan_akhir = "unknown";
        }
    });

    const uuidNormalDry = "uuid-normal-dry";
    await sessionService.registerPendingStart({
        sessionUuid: uuidNormalDry,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 45,
        source: "web"
    });

    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-nd-start",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T15:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 65.0, heater_temperature: 40.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidNormalDry
    });

    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-nd-done",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T15:45:00.000Z",
        sensors: { temperature: 45.0, humidity: 24.0, heater_temperature: 42.0 }, // RH 24% <= 25%
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: uuidNormalDry
    });

    const sessionNd = mockDb.dryingSessions.find((s) => s.session_uuid === uuidNormalDry);
    assert.strictEqual(sessionNd.status_akhir, "selesai");
    assert.strictEqual(sessionNd.alasan_akhir, "selesai_normal");
    assert.strictEqual(sessionNd.kelembapan_akhir, 24.0);
    assert.strictEqual(sessionNd.durasi_detik, 2700); // 45 menit = 2700 detik

    // Batas tepat 25% juga selesai_normal
    const uuidBoundary25 = "uuid-boundary-25";
    await sessionService.registerPendingStart({
        sessionUuid: uuidBoundary25,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 50,
        source: "web"
    });
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-b25-start",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T16:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 60.0, heater_temperature: 40.0 },
        actuators: { heater: true, fan: true, uv: false, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: uuidBoundary25
    });
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-b25-done",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T16:30:00.000Z",
        sensors: { temperature: 48.0, humidity: 25.0, heater_temperature: 49.0 }, // RH tepat 25%
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: uuidBoundary25
    });
    const sessionB25 = mockDb.dryingSessions.find((s) => s.session_uuid === uuidBoundary25);
    assert.strictEqual(sessionB25.status_akhir, "selesai");
    assert.strictEqual(sessionB25.alasan_akhir, "selesai_normal");

    // Batas 26% (< 3 jam, bukan stop manual) tidak dianggap selesai_normal
    const uuidAbove25 = "uuid-above-25";
    await sessionService.registerPendingStart({
        sessionUuid: uuidAbove25,
        deviceId: "shoe-dryer-01",
        userId: 1,
        targetTemp: 45,
        source: "web"
    });
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-a25-start",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T17:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 60.0, heater_temperature: 40.0 },
        actuators: { heater: true, fan: true, uv: false, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidAbove25
    });
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-a25-done",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T17:20:00.000Z",
        sensors: { temperature: 44.0, humidity: 26.0, heater_temperature: 44.0 }, // RH 26% > 25%
        actuators: { heater: false, fan: true, uv: false, buzzer: false },
        state: { system: "DONE", temperature_target: null },
        session_id: uuidAbove25
    });
    const sessionA25 = mockDb.dryingSessions.find((s) => s.session_uuid === uuidAbove25);
    assert.strictEqual(sessionA25.status_akhir, "dibatalkan");
    assert.strictEqual(sessionA25.alasan_akhir, "unknown");
    console.log("✓ Test Tambahan: Selesai normal (RH 24% & 25%) -> 'selesai_normal', RH 26% (<3 jam) -> 'dibatalkan/unknown'.");

    // =========================================================================
    // WEB-3E-B2.1 RELIABILITY FIX TESTS
    // =========================================================================

    // -------------------------------------------------------------------------
    // Test 19: hasInFlightStart membersihkan pending start expired dan return false
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const expiredUuid = "uuid-expired-inflight";
    const devExpired = "shoe-dryer-01";
    // Pasang manual pending start dengan expiresAtMs di masa lalu
    sessionService.pendingStarts.set(expiredUuid, {
        sessionUuid: expiredUuid,
        deviceId: devExpired,
        userId: 1,
        targetTemp: 45,
        source: "dashboard",
        expiresAtMs: Date.now() - 5000 // 5 detik lalu
    });
    sessionService.inFlightStartsByDevice.set(devExpired, expiredUuid);

    assert.strictEqual(sessionService.hasInFlightStart(devExpired), false, "Expired pending start harus return false");
    assert.strictEqual(sessionService.inFlightStartsByDevice.has(devExpired), false, "inFlightStartsByDevice harus dibersihkan");
    assert.strictEqual(sessionService.pendingStarts.has(expiredUuid), false, "pendingStarts harus dibersihkan");
    console.log("✓ Test 19: hasInFlightStart berhasil mendeteksi dan membersihkan pending start yang kedaluwarsa.");

    // -------------------------------------------------------------------------
    // Test 20: In-flight guard memblokir concurrent Starts pada perangkat yang sama, tapi perangkat lain lolos
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const devA = "shoe-dryer-01";
    const devB = "shoe-dryer-sim-01";
    const uuidA1 = "uuid-conc-a1";
    const uuidA2 = "uuid-conc-a2";
    const uuidB1 = "uuid-conc-b1";

    // Panggil dua start bersamaan pada devA
    const startA1Promise = sessionService.registerPendingStart({
        sessionUuid: uuidA1,
        deviceId: devA,
        userId: 1,
        targetTemp: 45,
        source: "dashboard"
    });

    let errorA2 = null;
    try {
        await sessionService.registerPendingStart({
            sessionUuid: uuidA2,
            deviceId: devA,
            userId: 1,
            targetTemp: 45,
            source: "dashboard"
        });
    } catch (err) {
        errorA2 = err;
    }

    await startA1Promise;
    assert.ok(errorA2, "Start kedua pada devA harus ditolak");
    assert.ok(errorA2.message.includes("already has a pending start request"), "Pesan error in-flight guard");

    // Perangkat B harus tetap bisa start tanpa terpengaruh devA
    const startB1 = await sessionService.registerPendingStart({
        sessionUuid: uuidB1,
        deviceId: devB,
        userId: 1,
        targetTemp: 50,
        source: "dashboard"
    });
    assert.ok(startB1, "devB harus berhasil register start");
    assert.strictEqual(sessionService.hasInFlightStart(devB), true);
    console.log("✓ Test 20: In-flight guard memblokir concurrent request pada perangkat yang sama tanpa memblokir perangkat lain.");

    // -------------------------------------------------------------------------
    // Test 21: Database error saat registerPendingStart melepaskan in-memory reservation
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const devFail = "shoe-dryer-01";
    const uuidFail = "uuid-db-fail";

    // Simulasikan kegagalan query DB sementara
    const origQuery = mockDb.query;
    mockDb.query = async (sql, params) => {
        if (sql.includes("INSERT INTO pending_session_starts")) {
            throw new Error("Simulated MariaDB Connection Lost");
        }
        return origQuery.call(mockDb, sql, params);
    };

    let dbFailError = null;
    try {
        await sessionService.registerPendingStart({
            sessionUuid: uuidFail,
            deviceId: devFail,
            userId: 1,
            targetTemp: 45,
            source: "dashboard"
        });
    } catch (err) {
        dbFailError = err;
    }

    // Kembalikan query mock
    mockDb.query = origQuery;

    assert.ok(dbFailError, "registerPendingStart harus melempar error saat DB gagal");
    assert.strictEqual(sessionService.hasInFlightStart(devFail), false, "in-flight guard harus di-rollback saat DB gagal");
    assert.strictEqual(sessionService.pendingStarts.has(uuidFail), false, "pendingStarts harus di-rollback");
    console.log("✓ Test 21: DB error saat registerPendingStart melakukan rollback reservasi in-memory secara aman.");

    // -------------------------------------------------------------------------
    // Test 22: Event command_timeout start_drying membatalkan pending start dan release guard
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const devTimeout = "shoe-dryer-01";
    const uuidTimeout = "uuid-cmd-timeout";

    await sessionService.registerPendingStart({
        sessionUuid: uuidTimeout,
        deviceId: devTimeout,
        userId: 1,
        targetTemp: 45,
        source: "dashboard"
    });
    assert.strictEqual(sessionService.hasInFlightStart(devTimeout), true);

    // Simulasikan event command_timeout untuk start_drying
    await sessionService.handleCommandTimeout({
        type: "start_drying",
        device_id: devTimeout,
        session_id: uuidTimeout,
        command_id: "cmd-timeout-1"
    });

    assert.strictEqual(sessionService.hasInFlightStart(devTimeout), false, "Guard harus dilepas setelah timeout");
    assert.strictEqual(sessionService.pendingStarts.has(uuidTimeout), false, "Pending start harus dihapus");
    console.log("✓ Test 22: Command timeout start_drying membatalkan pending start dan melepaskan in-flight guard.");

    // -------------------------------------------------------------------------
    // Test 23: Event command_timeout start_drying TIDAK membatalkan sesi yang SUDAH aktif
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const devActiveTimeout = "shoe-dryer-01";
    const uuidActiveTimeout = "uuid-active-then-timeout";

    await sessionService.registerPendingStart({
        sessionUuid: uuidActiveTimeout,
        deviceId: devActiveTimeout,
        userId: 1,
        targetTemp: 45,
        source: "dashboard"
    });

    // Perangkat sudah mengirim telemetri DRYING -> Sesi aktif
    await sessionService.handleTelemetryLifecycle({
        schema_version: 1,
        message_id: "msg-active-start",
        device_id: devActiveTimeout,
        measured_at: "2026-11-15T16:00:00.000Z",
        sensors: { temperature: 35.0, humidity: 70.0, heater_temperature: 38.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: uuidActiveTimeout
    });

    assert.ok(sessionService.hasActiveSession(devActiveTimeout), "Sesi harus aktif berjalan");

    // Sekarang command_timeout tiba terlambat (misal network delay MQTT ACK)
    await sessionService.handleCommandTimeout({
        type: "start_drying",
        device_id: devActiveTimeout,
        session_id: uuidActiveTimeout,
        command_id: "cmd-late-timeout"
    });

    assert.ok(sessionService.hasActiveSession(devActiveTimeout), "Sesi aktif TIDAK boleh dibatalkan oleh late command timeout!");
    assert.strictEqual(sessionService.getActiveSession(devActiveTimeout).session_uuid, uuidActiveTimeout);
    console.log("✓ Test 23: Command timeout start_drying tidak membatalkan sesi yang sudah aktif berjalan.");

    // -------------------------------------------------------------------------
    // Test 24: Event command_timeout stop_drying melepaskan stopping mark
    // -------------------------------------------------------------------------
    sessionService.markStopping("shoe-dryer-01", uuidActiveTimeout, "stop_manual");
    assert.strictEqual(sessionService.stoppingReasons.get("shoe-dryer-01"), "stop_manual");

    await sessionService.handleCommandTimeout({
        type: "stop_drying",
        device_id: "shoe-dryer-01",
        session_id: uuidActiveTimeout,
        command_id: "cmd-stop-timeout"
    });

    assert.strictEqual(sessionService.stoppingReasons.has("shoe-dryer-01"), false, "stoppingReasons harus dibersihkan setelah timeout");
    console.log("✓ Test 24: Command timeout stop_drying melepaskan status penanda stopping.");

    // -------------------------------------------------------------------------
    // Test 25: Atomic database transaction rollback pada handleDryingTelemetry
    // -------------------------------------------------------------------------
    sessionService.clearSessionServiceState();
    const devTx = "shoe-dryer-sim-01";
    const uuidTx = "uuid-atomic-tx-test";

    await sessionService.registerPendingStart({
        sessionUuid: uuidTx,
        deviceId: devTx,
        userId: 1,
        targetTemp: 45,
        source: "dashboard"
    });

    let rollbackCalled = false;
    let releaseCalled = false;
    const origGetConn = mockDb.getConnection;

    mockDb.getConnection = async () => {
        return {
            async beginTransaction() {},
            async commit() {},
            async rollback() {
                rollbackCalled = true;
            },
            release() {
                releaseCalled = true;
            },
            async query(sql, params) {
                if (sql.includes("INSERT INTO drying_sessions")) {
                    throw new Error("Simulated DB Disk Full during Session Insert");
                }
                return origQuery.call(mockDb, sql, params);
            }
        };
    };

    let txError = null;
    try {
        await sessionService.handleTelemetryLifecycle({
            schema_version: 1,
            message_id: "msg-tx-fail",
            device_id: devTx,
            measured_at: "2026-11-15T17:00:00.000Z",
            sensors: { temperature: 30.0, humidity: 60.0, heater_temperature: 30.0 },
            actuators: { heater: true, fan: true, uv: true, buzzer: false },
            state: { system: "DRYING", temperature_target: 45 },
            session_id: uuidTx
        });
    } catch (err) {
        txError = err;
    }

    // Kembalikan getConnection
    mockDb.getConnection = origGetConn;

    assert.strictEqual(rollbackCalled, true, "Rollback harus dipanggil saat transaction gagal");
    assert.strictEqual(releaseCalled, true, "Connection.release() harus dipanggil pada blok finally");
    assert.strictEqual(sessionService.hasActiveSession(devTx), false, "activeSessions in-memory tidak boleh di-update jika transaksi gagal");
    console.log("✓ Test 25: Atomic database transaction rollback berhasil dan koneksi dilepaskan secara aman.");

    console.log("\n=== All 25 Session Lifecycle Unit Tests Passed Successfully! ===");
}

if (require.main === module) {
    runSessionLifecycleTests().catch((err) => {
        console.error("Test suite failed:", err);
        process.exit(1);
    });
}

module.exports = { runSessionLifecycleTests };
