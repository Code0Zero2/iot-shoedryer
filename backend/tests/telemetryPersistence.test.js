const assert = require("assert");
const {
    logTelemetry,
    registerTelemetryLogHandler,
    formatUtcDateTime,
    validateSensorValue,
    clearTelemetryLogState,
    setDatabasePool
} = require("../src/services/telemetryLogService");
const { mqttEvents } = require("../src/mqtt/mqttClient");

// Mock Database Pool
function createMockDb() {
    const records = [];
    let shouldFail = false;
    let failError = new Error("Simulated database failure");

    return {
        records,
        setShouldFail(fail, err) {
            shouldFail = fail;
            if (err) failError = err;
        },
        async query(sql, params) {
            if (shouldFail) {
                throw failError;
            }

            // Cek constraint unik pada (device_id, message_id)
            const deviceId = params[0];
            const messageId = params[1];

            const duplicate = records.find(
                (r) => r.device_id === deviceId && r.message_id === messageId
            );

            if (duplicate) {
                const dupError = new Error(`Duplicate entry '${deviceId}-${messageId}' for key 'uq_telemetry_logs_device_message'`);
                dupError.code = "ER_DUP_ENTRY";
                dupError.errno = 1062;
                throw dupError;
            }

            const record = {
                id: records.length + 1,
                device_id: params[0],
                message_id: params[1],
                session_id: params[2],
                session_uuid: params[3],
                waktu: params[4],
                suhu_ruang: params[5],
                kelembapan: params[6],
                suhu_pemanas: params[7]
            };

            records.push(record);
            return [{ insertId: record.id, affectedRows: 1 }];
        }
    };
}

async function runTests() {
    console.log("=== Running Telemetry Persistence Unit Tests ===");

    const mockDb = createMockDb();
    setDatabasePool(mockDb);

    // -------------------------------------------------------------
    // Test 1: Telemetry valid dari shoe-dryer-01
    // -------------------------------------------------------------
    clearTelemetryLogState();
    mockDb.records.length = 0;

    const telPhysical = {
        schema_version: 1,
        message_id: "msg-phys-01",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:00:00.000Z",
        sensors: {
            temperature: 42.5,
            humidity: 60.0,
            heater_temperature: 52.0
        },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: null
    };

    const res1 = await logTelemetry(telPhysical);
    assert.strictEqual(res1.status, "inserted");
    assert.strictEqual(mockDb.records.length, 1);
    assert.strictEqual(mockDb.records[0].device_id, "shoe-dryer-01");
    assert.strictEqual(mockDb.records[0].message_id, "msg-phys-01");
    assert.strictEqual(mockDb.records[0].suhu_ruang, 42.5);
    assert.strictEqual(mockDb.records[0].kelembapan, 60.0);
    assert.strictEqual(mockDb.records[0].suhu_pemanas, 52.0);
    assert.strictEqual(mockDb.records[0].waktu, "2026-11-15 10:00:00");
    console.log("✓ Test 1: Telemetry valid dari shoe-dryer-01 tersimpan dengan benar.");

    // -------------------------------------------------------------
    // Test 2: Telemetry valid dari shoe-dryer-sim-01
    // -------------------------------------------------------------
    const telSim = {
        schema_version: 1,
        message_id: "msg-sim-01",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:00:05.000Z",
        sensors: {
            temperature: 45.1,
            humidity: 55.4,
            heater_temperature: 54.8
        },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: "sim-uuid-001"
    };

    const res2 = await logTelemetry(telSim);
    assert.strictEqual(res2.status, "inserted");
    assert.strictEqual(mockDb.records.length, 2);
    assert.strictEqual(mockDb.records[1].device_id, "shoe-dryer-sim-01");
    assert.strictEqual(mockDb.records[1].message_id, "msg-sim-01");
    assert.strictEqual(mockDb.records[1].session_uuid, "sim-uuid-001");
    console.log("✓ Test 2: Telemetry valid dari shoe-dryer-sim-01 tersimpan dengan benar.");

    // -------------------------------------------------------------
    // Test 3: Kedua device terisolasi dan tidak tercampur
    // -------------------------------------------------------------
    const recPhys = mockDb.records.filter((r) => r.device_id === "shoe-dryer-01");
    const recSim = mockDb.records.filter((r) => r.device_id === "shoe-dryer-sim-01");
    assert.strictEqual(recPhys.length, 1);
    assert.strictEqual(recSim.length, 1);
    assert.strictEqual(recPhys[0].message_id, "msg-phys-01");
    assert.strictEqual(recSim[0].message_id, "msg-sim-01");
    console.log("✓ Test 3: Data kedua device terisolasi tanpa saling tumpang tindih.");

    // -------------------------------------------------------------
    // Test 4: Deduplikasi (message_id yang sama tidak menghasilkan duplikasi)
    // -------------------------------------------------------------
    // Coba kirim ulang msg-phys-01 (simulasi retransmit QoS 1)
    const resDup = await logTelemetry(telPhysical);
    assert.strictEqual(resDup.status, "duplicate");
    // Jumlah record di DB tetap 2
    assert.strictEqual(mockDb.records.length, 2);
    console.log("✓ Test 4: Deduplikasi in-memory berhasil mencegah re-insert pesan kembar.");

    // -------------------------------------------------------------
    // Test 5: Pesan berbeda dengan timestamp sama tetap dapat dibedakan
    // -------------------------------------------------------------
    const telSameTime = {
        schema_version: 1,
        message_id: "msg-phys-02-sametime",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:00:00.000Z", // Timestamp sama persis dengan msg-phys-01
        sensors: {
            temperature: 42.6,
            humidity: 59.8,
            heater_temperature: 52.2
        },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 45 },
        session_id: null
    };

    const resSameTime = await logTelemetry(telSameTime);
    assert.strictEqual(resSameTime.status, "inserted");
    assert.strictEqual(mockDb.records.length, 3);
    assert.strictEqual(mockDb.records[2].message_id, "msg-phys-02-sametime");
    assert.strictEqual(mockDb.records[2].waktu, "2026-11-15 10:00:00");
    console.log("✓ Test 5: Pesan berbeda dengan timestamp sama berhasil disimpan tanpa diabaikan.");

    // -------------------------------------------------------------
    // Test 6: Sensor bernilai null tersimpan sebagai NULL
    // -------------------------------------------------------------
    const telNullSensors = {
        schema_version: 1,
        message_id: "msg-null-sensors",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:00:10.000Z",
        sensors: {
            temperature: null,
            humidity: null,
            heater_temperature: null
        },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    };

    const resNull = await logTelemetry(telNullSensors);
    assert.strictEqual(resNull.status, "inserted");
    const lastRec = mockDb.records[mockDb.records.length - 1];
    assert.strictEqual(lastRec.suhu_ruang, null);
    assert.strictEqual(lastRec.kelembapan, null);
    assert.strictEqual(lastRec.suhu_pemanas, null);
    console.log("✓ Test 6: Sensor bernilai null tersimpan sebagai SQL NULL.");

    // -------------------------------------------------------------
    // Test 7: Sensor NaN atau Infinity ditolak
    // -------------------------------------------------------------
    const telNaN = {
        schema_version: 1,
        message_id: "msg-nan-sensor",
        device_id: "shoe-dryer-01",
        measured_at: "2026-11-15T10:00:15.000Z",
        sensors: {
            temperature: NaN,
            humidity: 50.0,
            heater_temperature: 45.0
        },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    };

    await assert.rejects(
        async () => {
            await logTelemetry(telNaN);
        },
        /Invalid numeric value/
    );

    const telInf = {
        ...telNaN,
        message_id: "msg-inf-sensor",
        sensors: { temperature: 40.0, humidity: Infinity, heater_temperature: 45.0 }
    };

    await assert.rejects(
        async () => {
            await logTelemetry(telInf);
        },
        /Invalid numeric value/
    );
    console.log("✓ Test 7: Sensor dengan nilai NaN dan Infinity ditolak secara ketat.");

    // -------------------------------------------------------------
    // Test 8: Timestamp UTC disimpan secara konsisten
    // -------------------------------------------------------------
    const utcFormatted1 = formatUtcDateTime("2026-11-15T17:30:00+07:00");
    const utcFormatted2 = formatUtcDateTime("2026-11-15T10:30:00.000Z");
    assert.strictEqual(utcFormatted1, "2026-11-15 10:30:00");
    assert.strictEqual(utcFormatted2, "2026-11-15 10:30:00");
    assert.strictEqual(utcFormatted1, utcFormatted2);
    console.log("✓ Test 8: Timestamp dengan timezone offset berhasil dinormalisasi ke UTC DATETIME.");

    // -------------------------------------------------------------
    // Test 9: Database error tidak membuat MQTT handler crash
    // -------------------------------------------------------------
    mockDb.setShouldFail(true, new Error("Database offline temporarily"));

    const telErrorTest = {
        schema_version: 1,
        message_id: "msg-db-error-test",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:00:20.000Z",
        sensors: { temperature: 41.0, humidity: 55.0, heater_temperature: 48.0 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    };

    // logTelemetry reject ditangkap oleh caller / queue tanpa crash proses
    await assert.rejects(async () => {
        await logTelemetry(telErrorTest);
    }, /Database offline temporarily/);

    // Sekarang uji via event handler MQTT
    registerTelemetryLogHandler();
    assert.doesNotThrow(() => {
        mqttEvents.emit("telemetry_processed", {
            ...telErrorTest,
            message_id: "msg-db-error-event"
        });
    });

    mockDb.setShouldFail(false);
    console.log("✓ Test 9: Kegagalan database ditangani secara aman tanpa unhandled exception.");

    // -------------------------------------------------------------
    // Test 10: Telemetry dengan session_id UUID tetap tersimpan tanpa melanggar FK integer
    // -------------------------------------------------------------
    const sessionUuid = "e00b3967-df5e-4c57-a3a8-410e3009772a";
    const telWithSession = {
        schema_version: 1,
        message_id: "msg-with-session-uuid",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:00:25.000Z",
        sensors: { temperature: 47.0, humidity: 40.0, heater_temperature: 55.0 },
        actuators: { heater: true, fan: true, uv: true, buzzer: false },
        state: { system: "DRYING", temperature_target: 50 },
        session_id: sessionUuid
    };

    const res10 = await logTelemetry(telWithSession);
    assert.strictEqual(res10.status, "inserted");
    const rec10 = mockDb.records.find((r) => r.message_id === "msg-with-session-uuid");
    assert.ok(rec10, "Record harus ditemukan di database");
    assert.strictEqual(rec10.session_id, null, "session_id integer harus bernilai NULL pada tahap ini");
    assert.strictEqual(rec10.session_uuid, sessionUuid, "session_uuid string harus tersimpan");
    console.log("✓ Test 10: session_id UUID string tersimpan pada session_uuid dan session_id integer tetap NULL.");

    // -------------------------------------------------------------
    // Test 11: Deduplikasi pada level Database (ER_DUP_ENTRY / 1062)
    // -------------------------------------------------------------
    // Kosongkan cache in-memory untuk memaksakan pemanggilan ke mock DB
    clearTelemetryLogState("shoe-dryer-sim-01");
    // Masukkan kembali pesan yang sama (mock DB sudah menyimpan record ini)
    const resDbDup = await logTelemetry(telWithSession);
    assert.strictEqual(resDbDup.status, "duplicate");
    console.log("✓ Test 11: DB Unique constraint violation (ER_DUP_ENTRY) ditangani secara idempotent.");

    // -------------------------------------------------------------
    // Test 12: Telemetry lama (out-of-order) ditolak oleh proteksi timestamp
    // -------------------------------------------------------------
    // Kirim telemetri baru pada 10:00:30 untuk mencatatkan rekor waktu terbaru
    const telFresh = {
        schema_version: 1,
        message_id: "msg-fresh-anchor",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T10:00:30.000Z",
        sensors: { temperature: 40.0, humidity: 50.0, heater_temperature: 45.0 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    };
    await logTelemetry(telFresh);

    // Sekarang kirim telemetri dengan timestamp lebih lama (09:00:00)
    const telStale = {
        schema_version: 1,
        message_id: "msg-stale-01",
        device_id: "shoe-dryer-sim-01",
        measured_at: "2026-11-15T09:00:00.000Z", // Lebih lama daripada 10:00:30
        sensors: { temperature: 30.0, humidity: 70.0, heater_temperature: 30.0 },
        actuators: { heater: false, fan: false, uv: false, buzzer: false },
        state: { system: "IDLE", temperature_target: null },
        session_id: null
    };

    const resStale = await logTelemetry(telStale);
    assert.strictEqual(resStale.status, "stale_ignored");
    console.log("✓ Test 12: Telemetri kadaluwarsa/out-of-order ditolak oleh proteksi timestamp.");

    console.log("\n=== All 12 Unit Tests Passed Successfully! ===");
}

if (require.main === module) {
    runTests().catch((err) => {
        console.error("Test suite failed:", err);
        process.exit(1);
    });
}

module.exports = { runTests };
