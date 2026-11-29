/**
 * Virtual ESP32 Shoe Dryer Simulator
 * Project: IoT Shoe Dryer
 *
 * Implements full MQTT contract, physics simulation, state machine,
 * and safety interlocks corresponding to firmware/esp32/sepatu_dryer.ino.
 */

const { EventEmitter } = require("events");
const { randomUUID } = require("crypto");

// Resolve mqtt module from current path or backend node_modules
let mqtt;
try {
    mqtt = require("mqtt");
} catch (e1) {
    try {
        mqtt = require("../backend/node_modules/mqtt");
    } catch (e2) {
        // Will be checked when network connection is attempted
    }
}

// Operational & Safety Constants (matching firmware)
const AMBIENT_TEMP = 26.0;
const AMBIENT_HUMIDITY = 68.0;
const AMBIENT_HEATER_TEMP = 26.5;

const HYST_ON_OFFSET = 2.0;    // Heater ON when heater_temp <= target - 2.0
const OVERHEAT_OFFSET = 3.0;   // Overheat when heater_temp >= target + 3.0
const RH_DRY = 25.0;           // Considered dry when RH <= 25%
const DRY_HOLD_MS = 3 * 60 * 1000;       // 3 continuous minutes of RH <= 25%
const COOLDOWN_MS = 60 * 1000;           // 60 seconds fan cooldown
const SESSION_MAX_MS = 3 * 60 * 60 * 1000; // 3 hours maximum session timeout
const UV_MAX_MS = 30 * 60 * 1000;        // 30 minutes UV max timeout
const TELEMETRY_INTERVAL_MS = 5000;      // Telemetry published every 5 seconds
const SENSOR_TICK_MS = 1000;             // Sensor / physics loop tick every 1 second

const ALLOWED_TARGETS = [45, 50];
const DEDUP_CACHE_SIZE = 16;
const ALLOWED_SIMULATOR_DEVICE_ID = "shoe-dryer-sim-01";

class VirtualShoeDryer extends EventEmitter {
    constructor(options = {}) {
        super();

        // 1. Strict Configuration & Identitas Validation (Isolasi Perangkat Fisik)
        const rawDeviceId = options.deviceId !== undefined
            ? options.deviceId
            : (process.env.DEVICE_ID !== undefined ? process.env.DEVICE_ID : ALLOWED_SIMULATOR_DEVICE_ID);

        if (typeof rawDeviceId !== "string" || rawDeviceId.trim() !== ALLOWED_SIMULATOR_DEVICE_ID) {
            throw new Error(
                `[CRITICAL ISOLATION ERROR] Simulator only allows DEVICE_ID='${ALLOWED_SIMULATOR_DEVICE_ID}'. ` +
                `Refusing to initialize with forbidden/physical device ID: '${rawDeviceId}'.`
            );
        }

        this.deviceId = ALLOWED_SIMULATOR_DEVICE_ID;

        const rawClientId = options.clientId || process.env.MQTT_CLIENT_ID || `simulator-esp32-${this.deviceId}`;
        if (typeof rawClientId !== "string" || !rawClientId.trim()) {
            throw new Error("[CRITICAL ISOLATION ERROR] MQTT_CLIENT_ID cannot be empty.");
        }
        const cleanClientId = rawClientId.trim();
        if (cleanClientId === "shoe-dryer-01") {
            throw new Error("[CRITICAL ISOLATION ERROR] Simulator cannot use physical MQTT Client ID 'shoe-dryer-01'.");
        }
        this.clientId = cleanClientId;

        this.host = options.host || process.env.MQTT_HOST || null;
        this.port = Number(options.port || process.env.MQTT_PORT || 8883);
        this.username = options.username || process.env.MQTT_USERNAME || null;
        this.password = options.password || process.env.MQTT_PASSWORD || null;

        // Timing parameters (configurable for testing speedup)
        this.dryHoldMs = options.dryHoldMs != null ? options.dryHoldMs : DRY_HOLD_MS;
        this.cooldownMs = options.cooldownMs != null ? options.cooldownMs : COOLDOWN_MS;
        this.sessionMaxMs = options.sessionMaxMs != null ? options.sessionMaxMs : SESSION_MAX_MS;
        this.telemetryIntervalMs = options.telemetryIntervalMs != null ? options.telemetryIntervalMs : TELEMETRY_INTERVAL_MS;
        this.sensorTickMs = options.sensorTickMs != null ? options.sensorTickMs : SENSOR_TICK_MS;

        // 2. Topics (Strictly bound to deviceId)
        this.topicTelemetry = `shoe-dryer/v1/${this.deviceId}/telemetry`;
        this.topicCommand = `shoe-dryer/v1/${this.deviceId}/command`;
        this.topicAck = `shoe-dryer/v1/${this.deviceId}/ack`;

        // 3. State Machine & Session
        this.state = "IDLE"; // IDLE, DRYING, DONE, ERROR_SENSOR, OVERHEAT
        this.temperatureTarget = null;
        this.currentSessionId = null;

        // Safety Latch (Locks heater if disconnected during DRYING)
        this.mqttSafetyLatch = false;

        // Actuators
        this.heaterOn = false;
        this.fanOn = false;
        this.uvOn = false;
        this.buzzerOn = false;

        // Sensors
        this.temperature = AMBIENT_TEMP;
        this.humidity = AMBIENT_HUMIDITY;
        this.heaterTemperature = AMBIENT_HEATER_TEMP;

        // Timers & Tracking
        this.sessionStartTime = null;
        this.dryStartTime = null;
        this.dryTimerActive = false;
        this.fanCooldownEnd = null;
        this.uvStartTime = null;
        this.telemetrySeq = 0;
        this.ackSeq = 0;

        // Deduplication Cache (Command ID -> status)
        this.dedupCache = new Map();

        // Internals
        this.mqttClient = null;
        this.isConnected = false;
        this.physicsTimer = null;
        this.telemetryTimer = null;
        this.lastTelemetryTime = 0;
    }

    // ---------- VALIDASI KONFIGURASI ----------
    validateConfig() {
        if (!this.deviceId || this.deviceId !== ALLOWED_SIMULATOR_DEVICE_ID) {
            throw new Error(`[CRITICAL ISOLATION ERROR] Simulator only allows DEVICE_ID='${ALLOWED_SIMULATOR_DEVICE_ID}'. Received: '${this.deviceId}'.`);
        }
        if (!this.clientId) {
            throw new Error("MQTT_CLIENT_ID is required.");
        }
        if (this.clientId === "shoe-dryer-01") {
            throw new Error("[CRITICAL ISOLATION ERROR] Simulator cannot use physical MQTT Client ID 'shoe-dryer-01'.");
        }
        if (!this.host) {
            throw new Error("MQTT_HOST is required for network connection.");
        }
        if (!this.port || isNaN(this.port) || this.port < 1 || this.port > 65535) {
            throw new Error(`Invalid MQTT_PORT: ${this.port}. Must be between 1 and 65535.`);
        }
        if (!this.username) {
            throw new Error("MQTT_USERNAME is required for EMQX Cloud.");
        }
        if (!this.password) {
            throw new Error("MQTT_PASSWORD is required for EMQX Cloud.");
        }
        return true;
    }

    // ---------- PERILAKU SAFETY OUTPUTS ----------
    getActualHeater() {
        // Safety interlock rule:
        // Heater ONLY ON if heaterOn AND fanOn AND DRYING AND isConnected AND !mqttSafetyLatch
        return Boolean(
            this.heaterOn &&
            this.fanOn &&
            this.state === "DRYING" &&
            this.isConnected &&
            !this.mqttSafetyLatch
        );
    }

    getActualActuators() {
        return {
            heater: this.getActualHeater(),
            fan: Boolean(this.fanOn),
            uv: Boolean(this.uvOn && this.state === "DRYING" && !this.mqttSafetyLatch),
            buzzer: Boolean(this.buzzerOn)
        };
    }

    // ---------- MODEL FISIKA & SIMULASI SENSOR ----------
    tickPhysics() {
        const actualHeater = this.getActualHeater();

        if (this.state === "DRYING") {
            const target = this.temperatureTarget || 45;

            // 1. Histeresis heater kontrol suhu
            if (this.heaterTemperature >= target) {
                this.heaterOn = false;
            } else if (this.heaterTemperature <= target - HYST_ON_OFFSET) {
                this.heaterOn = true;
            }

            // 2. Proteksi overheat lokal
            if (this.heaterTemperature >= target + OVERHEAT_OFFSET) {
                this.enterFault("OVERHEAT");
                return;
            }

            // 3. Dinamika termal & kelembapan
            if (actualHeater) {
                // Pemanas menyala: suhu elemen naik cepat
                this.heaterTemperature = Math.min(target + 1.0, this.heaterTemperature + 0.6);
                // Suhu ruang sepatu naik perlahan mendekati target - 2°C
                this.temperature = Math.min(target - 2.0, this.temperature + 0.3);
                // Kelembapan udara turun bertahap
                this.humidity = Math.max(20.0, this.humidity - 0.4);
            } else {
                // Pemanas mati: suhu elemen menurun perlahan karena kipas tetap aktif
                this.heaterTemperature = Math.max(AMBIENT_HEATER_TEMP, this.heaterTemperature - 0.3);
                this.temperature = Math.max(AMBIENT_TEMP, this.temperature - 0.1);
            }

            // 4. Deteksi Kering (RH <= 25% selama 3 menit berturut-turut)
            if (this.humidity <= RH_DRY) {
                if (!this.dryTimerActive) {
                    this.dryTimerActive = true;
                    this.dryStartTime = Date.now();
                    console.log(`[SIMULATOR] RH (${this.humidity.toFixed(1)}%) <= ${RH_DRY}%. Timer pengeringan 3 menit dimulai.`);
                } else {
                    const elapsed = Date.now() - this.dryStartTime;
                    if (elapsed >= this.dryHoldMs) {
                        console.log(`[SIMULATOR] RH telah berada di <= ${RH_DRY}% selama ${Math.round(this.dryHoldMs / 1000)} detik. Sesi SELESAI.`);
                        this.finishSession(true);
                        return;
                    }
                }
            } else {
                if (this.dryTimerActive) {
                    console.log(`[SIMULATOR] RH naik di atas ${RH_DRY}% (${this.humidity.toFixed(1)}%). Reset timer pengeringan.`);
                    this.dryTimerActive = false;
                    this.dryStartTime = null;
                }
            }

            // 5. Batas waktu sesi total 3 jam
            if (this.sessionStartTime && Date.now() - this.sessionStartTime >= this.sessionMaxMs) {
                console.log("[SIMULATOR] Batas waktu sesi maksimal 3 jam tercapai.");
                this.finishSession(false);
                return;
            }

            // 6. UV-C batas waktu 30 menit
            if (this.uvOn && this.uvStartTime && Date.now() - this.uvStartTime >= UV_MAX_MS) {
                console.log("[SIMULATOR] UV-C otomatis mati setelah batas durasi 30 menit.");
                this.uvOn = false;
            }

        } else {
            // Status IDLE atau DONE: pendinginan alami & pemulihan kelembapan
            this.heaterTemperature = Math.max(AMBIENT_HEATER_TEMP, this.heaterTemperature - 0.5);
            this.temperature = Math.max(AMBIENT_TEMP, this.temperature - 0.3);
            this.humidity = Math.min(AMBIENT_HUMIDITY, this.humidity + 0.2);

            // Cooldown kipas
            if (this.fanCooldownEnd) {
                if (Date.now() >= this.fanCooldownEnd) {
                    console.log("[SIMULATOR] Cooldown kipas 60 detik selesai. Kipas dimatikan.");
                    this.fanOn = false;
                    this.fanCooldownEnd = null;
                }
            }
        }

        // Bulatkan sensor ke 1 desimal untuk konsistensi finite number
        this.temperature = Math.round(this.temperature * 10) / 10;
        this.humidity = Math.round(this.humidity * 10) / 10;
        this.heaterTemperature = Math.round(this.heaterTemperature * 10) / 10;
    }

    // ---------- TRANSISI STATE & SAFETY ----------
    finishSession(isDry) {
        this.state = "DONE";
        this.heaterOn = false;
        this.uvOn = false;
        this.dryTimerActive = false;

        // Kipas menjalankan cooldown 60 detik
        this.fanOn = true;
        this.fanCooldownEnd = Date.now() + this.cooldownMs;

        console.log(`[SIMULATOR] finishSession (${isDry ? "kering" : "timeout"}). Heater & UV OFF, Kipas cooldown ${Math.round(this.cooldownMs / 1000)}s.`);
        this.emit("session_finished", { isDry, sessionId: this.currentSessionId });
    }

    enterFault(faultState) {
        this.state = faultState;
        this.heaterOn = false;
        this.uvOn = false;
        this.dryTimerActive = false;

        // Pendinginan darurat
        this.fanOn = true;
        this.fanCooldownEnd = Date.now() + this.cooldownMs;

        console.error(`[SIMULATOR] Masuk ke kondisi fault: ${faultState}! Heater & UV dimatikan.`);
        this.emit("fault", faultState);
    }

    abortSessionCloudDisconnect() {
        this.mqttSafetyLatch = true;
        this.state = "DONE";
        this.heaterOn = false;
        this.uvOn = false;
        this.dryTimerActive = false;

        // Fan cooldown 60 detik
        this.fanOn = true;
        this.fanCooldownEnd = Date.now() + this.cooldownMs;

        console.warn(`[SAFETY LATCH] Sesi dibatalkan karena koneksi MQTT terputus!`);
        console.warn(`[SAFETY LATCH] Session ID '${this.currentSessionId}' dipertahankan untuk rekonsiliasi.`);
        console.warn(`[SAFETY LATCH] Heater terkunci OFF sampai simulator dimulai ulang.`);

        this.emit("safety_latch_engaged", { sessionId: this.currentSessionId });
    }

    // ---------- PENGIRIMAN TELEMETRY ----------
    buildTelemetryPayload() {
        this.telemetrySeq++;
        const messageId = `tel-${Math.floor(Date.now() / 1000)}-${this.telemetrySeq}`;
        const measuredAt = new Date().toISOString();
        const actuators = this.getActualActuators();

        return {
            schema_version: 1,
            message_id: messageId,
            device_id: this.deviceId,
            measured_at: measuredAt,
            sensors: {
                temperature: Number.isFinite(this.temperature) ? this.temperature : null,
                humidity: Number.isFinite(this.humidity) ? this.humidity : null,
                heater_temperature: Number.isFinite(this.heaterTemperature) ? this.heaterTemperature : null
            },
            actuators: {
                heater: actuators.heater,
                fan: actuators.fan,
                uv: actuators.uv,
                buzzer: actuators.buzzer
            },
            state: {
                system: this.state,
                temperature_target: this.state === "DRYING" ? this.temperatureTarget : null
            },
            session_id: this.currentSessionId || null
        };
    }

    async sendTelemetry() {
        const payload = this.buildTelemetryPayload();

        if (this.mqttClient && this.isConnected) {
            try {
                await this.publish(this.topicTelemetry, payload, { qos: 1, retain: false });
                console.log(`[TELEMETRY] Terkirim: state=${payload.state.system}, temp=${payload.sensors.temperature}°C, RH=${payload.sensors.humidity}%, heater=${payload.actuators.heater}`);
            } catch (err) {
                console.error(`[TELEMETRY] Gagal menerbitkan telemetri:`, err.message);
            }
        }

        this.emit("telemetry_sent", payload);
        return payload;
    }

    // ---------- PENANGANAN ACK ----------
    buildAckPayload(commandId, sessionId, status, error = null) {
        this.ackSeq++;
        const ackId = `ack-${Math.floor(Date.now() / 1000)}-${this.ackSeq}`;
        const acknowledgedAt = new Date().toISOString();

        const ack = {
            schema_version: 1,
            ack_id: ackId,
            device_id: this.deviceId,
            command_id: commandId,
            status,
            acknowledged_at: acknowledgedAt,
            session_id: sessionId || null
        };

        if (error) {
            ack.error = typeof error === "string" ? error : String(error);
        }

        return ack;
    }

    async sendAck(commandId, sessionId, status, error = null) {
        const ackPayload = this.buildAckPayload(commandId, sessionId, status, error);

        if (this.mqttClient && this.isConnected) {
            try {
                await this.publish(this.topicAck, ackPayload, { qos: 1, retain: false });
                console.log(`[ACK] Terkirim: status=${status}, cmd=${commandId}, session=${sessionId}`);
            } catch (err) {
                console.error(`[ACK] Gagal menerbitkan ACK:`, err.message);
            }
        }

        this.emit("ack_sent", ackPayload);
        return ackPayload;
    }

    // ---------- PENANGANAN COMMAND MASUK ----------
    async handleCommand(payload) {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            console.warn("[CMD] Ditolak: Payload bukan objek JSON valid.");
            return null;
        }

        const cmdId = payload.command_id;
        if (!cmdId || typeof cmdId !== "string" || !cmdId.trim()) {
            console.warn("[CMD] Ditolak: command_id tidak valid atau kosong.");
            return null; // Tanpa command_id valid, ACK tidak dapat dikaitkan
        }

        const cmdSessionId = payload.session_id || null;

        // 1. Cek deduplikasi command melalui cache
        if (this.dedupCache.has(cmdId)) {
            const cached = this.dedupCache.get(cmdId);
            console.log(`[CMD] Duplikat terdeteksi (${cmdId}). Mengirim ulang ACK cached: ${cached.status}`);
            return await this.sendAck(cmdId, cmdSessionId || this.currentSessionId, cached.status, cached.error);
        }

        const recordDedup = (status, error = null) => {
            if (this.dedupCache.size >= DEDUP_CACHE_SIZE) {
                const oldestKey = this.dedupCache.keys().next().value;
                this.dedupCache.delete(oldestKey);
            }
            this.dedupCache.set(cmdId, { status, error });
        };

        // 2. Validasi schema_version
        if (payload.schema_version !== 1) {
            console.warn(`[CMD] Ditolak: schema_version (${payload.schema_version}) tidak didukung.`);
            recordDedup("rejected", "Unsupported schema_version");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Unsupported schema_version");
        }

        // 3. Validasi device_id harus cocok dengan ID simulator
        if (!payload.device_id || payload.device_id.trim() !== this.deviceId) {
            console.warn(`[CMD] Ditolak: device_id mismatch ('${payload.device_id}' !== '${this.deviceId}').`);
            recordDedup("rejected", "Device ID mismatch");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Device ID mismatch");
        }

        // 4. Validasi timestamp issued_at dan expires_at
        if (!payload.issued_at || !Number.isFinite(Date.parse(payload.issued_at))) {
            console.warn("[CMD] Ditolak: issued_at tidak valid.");
            recordDedup("rejected", "Invalid issued_at timestamp");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Invalid issued_at timestamp");
        }

        const now = Date.now();
        const issuedTime = Date.parse(payload.issued_at);
        // Toleransi masa depan maksimal 5 detik
        if (issuedTime > now + 5000) {
            console.warn("[CMD] Ditolak: issued_at terlalu jauh di masa depan.");
            recordDedup("rejected", "issued_at is too far in future");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "issued_at is too far in future");
        }

        if (!payload.expires_at || !Number.isFinite(Date.parse(payload.expires_at))) {
            console.warn("[CMD] Ditolak: expires_at tidak valid.");
            recordDedup("rejected", "Invalid expires_at timestamp");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Invalid expires_at timestamp");
        }

        const expiresTime = Date.parse(payload.expires_at);
        if (now > expiresTime) {
            console.warn(`[CMD] Ditolak: Command ${cmdId} sudah kedaluwarsa.`);
            recordDedup("rejected", "Command expired");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Command expired");
        }

        // 5. Ekstraksi dan validasi tipe perintah
        const cmdType = payload.type;
        if (!cmdType) {
            console.warn("[CMD] Ditolak: type perintah tidak ada.");
            recordDedup("rejected", "Missing type");
            return await this.sendAck(cmdId, cmdSessionId, "rejected", "Missing type");
        }

        // ---------- EKSEKUSI PERINTAH ----------
        switch (cmdType) {
            case "start_drying": {
                // Validasi session_id wajib ada
                if (!cmdSessionId || typeof cmdSessionId !== "string" || !cmdSessionId.trim()) {
                    console.warn("[CMD] Ditolak: start_drying wajib menyertakan session_id valid.");
                    recordDedup("rejected", "Missing session_id for start_drying");
                    return await this.sendAck(cmdId, null, "rejected", "Missing session_id for start_drying");
                }

                // Safety rule: Tolak jika currentSessionId masih terisi (belum direkonsiliasi)
                if (this.currentSessionId && this.currentSessionId.trim().length > 0) {
                    console.warn(`[CMD] Ditolak: Sesi lama '${this.currentSessionId}' belum direkonsiliasi.`);
                    recordDedup("rejected", "Previous session not yet cleared");
                    return await this.sendAck(cmdId, cmdSessionId, "rejected", "Previous session not yet cleared");
                }

                // Tolak jika dalam kondisi fault
                if (this.state === "ERROR_SENSOR" || this.state === "OVERHEAT") {
                    console.warn(`[CMD] Ditolak: Sistem dalam kondisi fault (${this.state}).`);
                    recordDedup("rejected", `System in fault state: ${this.state}`);
                    return await this.sendAck(cmdId, cmdSessionId, "rejected", `System in fault state: ${this.state}`);
                }

                // Tolak jika safety latch aktif
                if (this.mqttSafetyLatch) {
                    console.warn("[CMD] Ditolak: Safety latch aktif. Simulator harus direstart.");
                    recordDedup("rejected", "Safety latch active. Restart required.");
                    return await this.sendAck(cmdId, cmdSessionId, "rejected", "Safety latch active. Restart required.");
                }

                // Ekstraksi target suhu (bisa dari payload.data atau payload level atas)
                const rawTarget = payload.data?.temperature_target != null
                    ? payload.data.temperature_target
                    : payload.temperature_target;

                const tempTarget = Number(rawTarget);
                if (!ALLOWED_TARGETS.includes(tempTarget)) {
                    console.warn(`[CMD] Ditolak: Target suhu tidak valid (${rawTarget}). Harus 45 atau 50.`);
                    recordDedup("rejected", "Invalid temperature_target. Must be 45 or 50");
                    return await this.sendAck(cmdId, cmdSessionId, "rejected", "Invalid temperature_target. Must be 45 or 50");
                }

                // Mulai sesi pengeringan
                this.currentSessionId = cmdSessionId.trim();
                this.temperatureTarget = tempTarget;
                this.state = "DRYING";
                this.sessionStartTime = Date.now();
                this.dryTimerActive = false;
                this.dryStartTime = null;
                this.fanOn = true;
                this.fanCooldownEnd = null;
                this.heaterOn = true;
                this.uvOn = true;
                this.uvStartTime = Date.now();

                console.log(`[CMD] start_drying DITERAPKAN: Target ${tempTarget}°C, Session ${this.currentSessionId}`);
                recordDedup("applied");
                return await this.sendAck(cmdId, this.currentSessionId, "applied");
            }

            case "stop_drying": {
                // Validasi session_id wajib ada
                if (!cmdSessionId || typeof cmdSessionId !== "string" || !cmdSessionId.trim()) {
                    console.warn("[CMD] Ditolak: stop_drying wajib menyertakan session_id.");
                    recordDedup("rejected", "Missing session_id for stop_drying");
                    return await this.sendAck(cmdId, null, "rejected", "Missing session_id for stop_drying");
                }

                // Sesi harus cocok dengan sesi aktif saat ini
                if (!this.currentSessionId || cmdSessionId.trim() !== this.currentSessionId.trim()) {
                    console.warn(`[CMD] Ditolak: session_id stop ('${cmdSessionId}') tidak cocok dengan sesi aktif ('${this.currentSessionId}').`);
                    recordDedup("rejected", "session_id mismatch");
                    return await this.sendAck(cmdId, cmdSessionId, "rejected", "session_id mismatch");
                }

                console.log(`[CMD] stop_drying DITERAPKAN: Menghentikan pemanas dan menjalankan cooldown 60s.`);
                this.finishSession(false);

                recordDedup("applied");
                return await this.sendAck(cmdId, this.currentSessionId, "applied");
            }

            case "set_mode": {
                const rawTarget = payload.data?.temperature_target != null
                    ? payload.data.temperature_target
                    : payload.temperature_target;

                const tempTarget = Number(rawTarget);
                if (!ALLOWED_TARGETS.includes(tempTarget)) {
                    console.warn(`[CMD] Ditolak: Target suhu tidak valid (${rawTarget}). Harus 45 atau 50.`);
                    recordDedup("rejected", "Invalid temperature_target. Must be 45 or 50");
                    return await this.sendAck(cmdId, cmdSessionId || this.currentSessionId, "rejected", "Invalid temperature_target. Must be 45 or 50");
                }

                this.temperatureTarget = tempTarget;
                console.log(`[CMD] set_mode DITERAPKAN: Target disesuaikan ke ${tempTarget}°C.`);

                recordDedup("applied");
                return await this.sendAck(cmdId, cmdSessionId || this.currentSessionId, "applied");
            }

            default: {
                console.warn(`[CMD] Ditolak: Tipe perintah tidak dikenal '${cmdType}'.`);
                recordDedup("rejected", `Unknown command type: ${cmdType}`);
                return await this.sendAck(cmdId, cmdSessionId, "rejected", `Unknown command type: ${cmdType}`);
            }
        }
    }

    // ---------- KONEKSI MQTT ----------
    async connect() {
        this.validateConfig();

        if (!mqtt) {
            throw new Error("MQTT library not found. Please run 'npm install' or check backend/node_modules/mqtt.");
        }

        const brokerUrl = `mqtts://${this.host}:${this.port}`;
        console.log(`[MQTT] Menghubungkan ke ${brokerUrl} (Client ID: ${this.clientId})...`);

        return new Promise((resolve, reject) => {
            const client = mqtt.connect(brokerUrl, {
                clientId: this.clientId,
                username: this.username,
                password: this.password,
                protocolVersion: 4,
                clean: true,
                connectTimeout: 10000,
                reconnectPeriod: 5000,
                keepalive: 60,
                rejectUnauthorized: true // TLS certificate verification active
            });

            this.mqttClient = client;

            client.on("connect", () => {
                console.log(`[MQTT] Berhasil terhubung ke ${this.host}:${this.port}`);
                this.isConnected = true;

                // Subscribe hanya ke topik command simulator
                client.subscribe(this.topicCommand, { qos: 1 }, (err) => {
                    if (err) {
                        console.error(`[MQTT] Gagal subscribe ke ${this.topicCommand}:`, err.message);
                    } else {
                        console.log(`[MQTT] Berhasil subscribe ke: ${this.topicCommand} (QoS 1)`);
                    }
                });

                if (this.mqttSafetyLatch) {
                    console.warn(`[SAFETY LATCH] Simulator reconnect tapi safety latch tetap aktif. Heater terkunci.`);
                }

                this.startSimulationLoop();
                resolve(client);
            });

            client.on("message", async (topic, message) => {
                if (topic !== this.topicCommand) return;

                let payload;
                try {
                    payload = JSON.parse(message.toString());
                } catch (parseErr) {
                    console.error("[CMD] Format payload bukan JSON valid:", parseErr.message);
                    return;
                }

                await this.handleCommand(payload);
            });

            client.on("close", () => {
                const wasConnected = this.isConnected;
                this.isConnected = false;

                if (wasConnected) {
                    console.warn("[MQTT] Koneksi terputus dari broker.");
                    if (this.state === "DRYING") {
                        this.abortSessionCloudDisconnect();
                    }
                }
            });

            client.on("error", (err) => {
                console.error("[MQTT] Connection error:", err.message);
                this.emit("error", err);
            });
        });
    }

    publish(topic, payload, options = { qos: 1, retain: false }) {
        return new Promise((resolve, reject) => {
            if (!this.mqttClient || !this.isConnected) {
                return reject(new Error("Cannot publish: MQTT client is not connected."));
            }
            const message = JSON.stringify(payload);
            this.mqttClient.publish(topic, message, options, (err) => {
                if (err) return reject(err);
                resolve();
            });
        });
    }

    // ---------- SIMULATION LOOP ----------
    startSimulationLoop() {
        if (this.physicsTimer) return;

        console.log(`[SIMULATOR] Memulai loop fisika (${this.sensorTickMs}ms) dan telemetri (${this.telemetryIntervalMs}ms).`);

        this.physicsTimer = setInterval(() => {
            this.tickPhysics();
        }, this.sensorTickMs);

        this.telemetryTimer = setInterval(async () => {
            await this.sendTelemetry();
        }, this.telemetryIntervalMs);
    }

    stopSimulationLoop() {
        if (this.physicsTimer) {
            clearInterval(this.physicsTimer);
            this.physicsTimer = null;
        }
        if (this.telemetryTimer) {
            clearInterval(this.telemetryTimer);
            this.telemetryTimer = null;
        }
    }

    disconnect() {
        console.log("[SIMULATOR] Mematikan aktuator dan memutuskan koneksi...");
        this.heaterOn = false;
        this.uvOn = false;
        this.fanOn = false;
        this.stopSimulationLoop();

        if (this.mqttClient) {
            this.mqttClient.end(true);
            this.mqttClient = null;
            this.isConnected = false;
        }
    }
}

// ---------- STANDALONE TEST SUITE (OFFLINE, ZERO BROKER NEEDED) ----------
async function runOfflineTests() {
    console.log("===============================================================");
    console.log(" RUNNING VIRTUAL ESP32 SHOE DRYER SIMULATOR TEST SUITE");
    console.log("===============================================================\n");

    const assert = require("assert");

    // Test 1: Instansiasi & Validasi Environment Default & Strict Isolation
    console.log("[TEST 1] Instansiasi dan konfigurasi default serta isolasi ketat");
    const sim = new VirtualShoeDryer({
        deviceId: "shoe-dryer-sim-01",
        dryHoldMs: 1000,   // dipercepat untuk tes
        cooldownMs: 500,   // dipercepat untuk tes
        sensorTickMs: 50
    });
    assert.strictEqual(sim.deviceId, "shoe-dryer-sim-01");
    assert.strictEqual(sim.clientId, "simulator-esp32-shoe-dryer-sim-01");
    assert.strictEqual(sim.topicTelemetry, "shoe-dryer/v1/shoe-dryer-sim-01/telemetry");
    assert.strictEqual(sim.topicCommand, "shoe-dryer/v1/shoe-dryer-sim-01/command");
    assert.strictEqual(sim.topicAck, "shoe-dryer/v1/shoe-dryer-sim-01/ack");

    // Verifikasi penolakan ketat jika deviceId adalah perangkat fisik atau sembarang ID
    assert.throws(() => {
        new VirtualShoeDryer({ deviceId: "shoe-dryer-01" });
    }, /\[CRITICAL ISOLATION ERROR\]/);

    assert.throws(() => {
        new VirtualShoeDryer({ deviceId: "random-fake-device" });
    }, /\[CRITICAL ISOLATION ERROR\]/);

    // Verifikasi penolakan via environment variable
    const origEnv = process.env.DEVICE_ID;
    try {
        process.env.DEVICE_ID = "shoe-dryer-01";
        assert.throws(() => {
            new VirtualShoeDryer();
        }, /\[CRITICAL ISOLATION ERROR\]/);

        process.env.DEVICE_ID = "shoe-dryer-sim-01";
        const simEnv = new VirtualShoeDryer();
        assert.strictEqual(simEnv.deviceId, "shoe-dryer-sim-01");
    } finally {
        if (origEnv !== undefined) {
            process.env.DEVICE_ID = origEnv;
        } else {
            delete process.env.DEVICE_ID;
        }
    }

    console.log("  -> PASS: Topik dan isolasi ketat DEVICE_ID tervalidasi.\n");

    // Test 2: Validasi Format Payload Telemetri Sesuai Kontrak Backend
    console.log("[TEST 2] Verifikasi skema payload telemetri");
    const tel = sim.buildTelemetryPayload();
    assert.strictEqual(tel.schema_version, 1);
    assert.strictEqual(tel.device_id, "shoe-dryer-sim-01");
    assert.ok(typeof tel.message_id === "string" && tel.message_id.startsWith("tel-"));
    assert.ok(Number.isFinite(Date.parse(tel.measured_at)));
    assert.ok(Number.isFinite(tel.sensors.temperature));
    assert.ok(Number.isFinite(tel.sensors.humidity));
    assert.ok(Number.isFinite(tel.sensors.heater_temperature));
    assert.strictEqual(typeof tel.actuators.heater, "boolean");
    assert.strictEqual(typeof tel.actuators.fan, "boolean");
    assert.strictEqual(typeof tel.actuators.uv, "boolean");
    assert.strictEqual(typeof tel.actuators.buzzer, "boolean");
    assert.strictEqual(tel.state.system, "IDLE");
    assert.strictEqual(tel.state.temperature_target, null);
    assert.strictEqual(tel.session_id, null);
    console.log("  -> PASS: Payload telemetri mematuhi skema backend 100%.\n");

    // Test 3: Penolakan Command Tanpa command_id atau Device Mismatch
    console.log("[TEST 3] Penolakan command invalid & device mismatch");
    const resNoId = await sim.handleCommand({});
    assert.strictEqual(resNoId, null);

    const resMismatch = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-1",
        device_id: "shoe-dryer-01", // Mismatch!
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-1",
        data: { temperature_target: 45 }
    });
    assert.strictEqual(resMismatch.status, "rejected");
    assert.strictEqual(resMismatch.error, "Device ID mismatch");
    console.log("  -> PASS: Device mismatch ditolak dengan status rejected.\n");

    // Test 4: Penolakan Command Kedaluwarsa
    console.log("[TEST 4] Penolakan command yang sudah kedaluwarsa");
    const resExpired = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-expired",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date(Date.now() - 30000).toISOString(),
        expires_at: new Date(Date.now() - 5000).toISOString(), // Expired!
        session_id: "sess-2",
        data: { temperature_target: 45 }
    });
    assert.strictEqual(resExpired.status, "rejected");
    assert.strictEqual(resExpired.error, "Command expired");
    console.log("  -> PASS: Command expired ditolak.\n");

    // Test 5: Penolakan Target Suhu Selain 45 atau 50
    console.log("[TEST 5] Penolakan target suhu selain 45 dan 50");
    const resBadTemp = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-bad-temp",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-3",
        data: { temperature_target: 60 } // Invalid target
    });
    assert.strictEqual(resBadTemp.status, "rejected");
    assert.ok(resBadTemp.error.includes("Invalid temperature_target"));
    console.log("  -> PASS: Target suhu 60°C ditolak.\n");

    // Test 6: Eksekusi start_drying Valid & Verifikasi Aktuator
    console.log("[TEST 6] Eksekusi start_drying terotorisasi");
    sim.isConnected = true; // Simulasikan koneksi aktif
    const resStart = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-start-valid",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-valid-01",
        data: { temperature_target: 45 }
    });
    assert.strictEqual(resStart.status, "applied");
    assert.strictEqual(resStart.session_id, "sess-valid-01");
    assert.strictEqual(sim.state, "DRYING");
    assert.strictEqual(sim.temperatureTarget, 45);
    assert.strictEqual(sim.currentSessionId, "sess-valid-01");
    assert.strictEqual(sim.fanOn, true);
    assert.strictEqual(sim.heaterOn, true);
    assert.strictEqual(sim.getActualHeater(), true);
    console.log("  -> PASS: start_drying diterapkan, aktuator heater dan fan aktif.\n");

    // Test 7: Idempotency & Deduplikasi Command
    console.log("[TEST 7] Deduplikasi command id yang sama");
    const resDuplicate = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-start-valid", // Same ID as Test 6
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-valid-01",
        data: { temperature_target: 45 }
    });
    assert.strictEqual(resDuplicate.status, "applied");
    assert.strictEqual(resDuplicate.command_id, "cmd-start-valid");
    console.log("  -> PASS: Duplicate command mengembalikan status cached tanpa re-eksekusi.\n");

    // Test 8: Penolakan Start Baru Ketika Sesi Lama Belum Selesai/Direkonsiliasi
    console.log("[TEST 8] Penolakan start saat sesi aktif belum direkonsiliasi");
    const resDoubleStart = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-start-double",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-new-attempt",
        data: { temperature_target: 50 }
    });
    assert.strictEqual(resDoubleStart.status, "rejected");
    assert.strictEqual(resDoubleStart.error, "Previous session not yet cleared");
    console.log("  -> PASS: Start baru ditolak sebelum sesi lama selesai.\n");

    // Test 9: Eksekusi stop_drying Terotorisasi & Cooldown Fan
    console.log("[TEST 9] Eksekusi stop_drying dan inisiasi fan cooldown");
    const resStop = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-stop-valid",
        device_id: "shoe-dryer-sim-01",
        type: "stop_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-valid-01",
        data: { reason: "normal" }
    });
    assert.strictEqual(resStop.status, "applied");
    assert.strictEqual(sim.state, "DONE");
    assert.strictEqual(sim.heaterOn, false);
    assert.strictEqual(sim.getActualHeater(), false);
    assert.strictEqual(sim.fanOn, true); // Fan cooldown aktif
    assert.ok(sim.fanCooldownEnd !== null);
    console.log("  -> PASS: stop_drying mematikan heater dan menjalankan cooldown kipas 60s.\n");

    // Test 10: Disconnect MQTT Saat DRYING Memicu Safety Latch
    console.log("[TEST 10] Disconnect MQTT saat DRYING -> Safety Latch");
    // Reset session untuk pengujian latch
    sim.currentSessionId = null;
    sim.state = "IDLE";
    sim.mqttSafetyLatch = false;
    sim.isConnected = true;

    await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-start-latch-test",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-latch-01",
        data: { temperature_target: 50 }
    });
    assert.strictEqual(sim.state, "DRYING");
    assert.strictEqual(sim.getActualHeater(), true);

    // Simulasikan pemutusan koneksi MQTT
    sim.isConnected = false;
    sim.abortSessionCloudDisconnect();

    assert.strictEqual(sim.mqttSafetyLatch, true);
    assert.strictEqual(sim.state, "DONE");
    assert.strictEqual(sim.heaterOn, false);
    assert.strictEqual(sim.getActualHeater(), false);
    assert.strictEqual(sim.fanOn, true); // Kipas cooldown
    console.log("  -> PASS: Disconnect saat DRYING mematikan heater dan mengaktifkan safety latch.\n");

    // Test 11: Reconnect Tidak Boleh Melanjutkan Sesi & Latch Tetap Terkunci
    console.log("[TEST 11] Reconnect MQTT mempertahankan safety latch");
    sim.isConnected = true; // Reconnected
    // Coba start lagi saat safety latch masih aktif
    sim.currentSessionId = null; // Asumsikan cloud mencoba reset
    const resBlocked = await sim.handleCommand({
        schema_version: 1,
        command_id: "cmd-start-after-latch",
        device_id: "shoe-dryer-sim-01",
        type: "start_drying",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15000).toISOString(),
        session_id: "sess-blocked",
        data: { temperature_target: 45 }
    });
    assert.strictEqual(resBlocked.status, "rejected");
    assert.ok(resBlocked.error.includes("Safety latch active"));
    assert.strictEqual(sim.getActualHeater(), false);
    console.log("  -> PASS: Safety latch mengunci heater bahkan setelah MQTT tersambung kembali.\n");

    // Test 12: Logika Penyelesaian Pengeringan (RH <= 25% selama 3 menit)
    console.log("[TEST 12] Logika penyelesaian (RH <= 25% selama waktu hold, reset pada RH 26%, & ketercapaian fisika)");
    const simDry = new VirtualShoeDryer({
        deviceId: "shoe-dryer-sim-01",
        dryHoldMs: 100, // Percepat hold time ke 100ms untuk pengujian
        cooldownMs: 200,
        sensorTickMs: 20
    });
    simDry.isConnected = true;
    simDry.state = "DRYING";
    simDry.temperatureTarget = 45;
    simDry.heaterOn = true;
    simDry.fanOn = true;

    // 12a. RH 26% tidak mengaktifkan dry timer
    simDry.humidity = 26.0;
    simDry.heaterTemperature = 44.0;
    simDry.tickPhysics(); // humidity turun ke 25.6 (> 25%)
    assert.strictEqual(simDry.dryTimerActive, false);

    // 12b. RH 25% mengaktifkan dry timer, lalu RH 26% meresetnya
    simDry.humidity = 25.0;
    simDry.heaterTemperature = 45.0; // heater mati sehingga humidity tidak turun di tick ini
    simDry.tickPhysics();
    assert.strictEqual(simDry.dryTimerActive, true);
    assert.strictEqual(simDry.state, "DRYING");

    simDry.humidity = 26.0;
    simDry.tickPhysics();
    assert.strictEqual(simDry.dryTimerActive, false);

    // 12c. RH 24% bertahan melewati dryHoldMs memicu DONE
    simDry.humidity = 24.0;
    simDry.tickPhysics();
    assert.strictEqual(simDry.dryTimerActive, true);
    assert.strictEqual(simDry.state, "DRYING");

    await new Promise((r) => setTimeout(r, 150));
    simDry.tickPhysics();

    assert.strictEqual(simDry.state, "DONE");
    assert.strictEqual(simDry.heaterOn, false);
    assert.strictEqual(simDry.fanOn, true); // Masuk fase cooldown

    // 12d. Simulasi fisika mampu turun hingga <= 25% (sampai clamp 20%)
    const simReach = new VirtualShoeDryer({
        deviceId: "shoe-dryer-sim-01",
        dryHoldMs: 60000,
        cooldownMs: 200,
        sensorTickMs: 20
    });
    simReach.isConnected = true;
    simReach.state = "DRYING";
    simReach.temperatureTarget = 45;
    simReach.heaterOn = true;
    simReach.fanOn = true;
    for (let i = 0; i < 200; i++) {
        simReach.heaterTemperature = 42.0; // pastikan heater aktif untuk menguji penurunan RH
        simReach.tickPhysics();
    }
    assert.ok(simReach.humidity <= 25.0, `Expected simulator humidity <= 25.0, got ${simReach.humidity}`);
    assert.strictEqual(simReach.humidity, 20.0);
    console.log("  -> PASS: RH <= 25% menyelesaikan sesi secara otomatis, RH 26% mereset timer, dan fisika mencapai clamp 20%.\n");

    console.log("===============================================================");
    console.log(" ALL 12 VIRTUAL SHOE DRYER SIMULATOR UNIT TESTS PASSED!");
    console.log("===============================================================\n");
}

// ---------- CLI ENTRY POINT ----------
if (require.main === module) {
    if (process.argv.includes("--test")) {
        runOfflineTests()
            .then(() => process.exit(0))
            .catch((err) => {
                console.error("Test failed:", err);
                process.exit(1);
            });
    } else {
        const simulator = new VirtualShoeDryer();

        console.log("===============================================================");
        console.log(" VIRTUAL ESP32 SHOE DRYER SIMULATOR (IoT Shoe Dryer)");
        console.log(` Device ID : ${simulator.deviceId}`);
        console.log(` Client ID : ${simulator.clientId}`);
        console.log(` Broker    : ${simulator.host || "NOT CONFIGURED"}:${simulator.port}`);
        console.log("===============================================================\n");

        process.on("SIGINT", () => {
            console.log("\nMenerima sinyal SIGINT (Ctrl+C). Mematikan simulator dengan aman...");
            simulator.disconnect();
            process.exit(0);
        });

        process.on("SIGTERM", () => {
            console.log("\nMenerima sinyal SIGTERM. Mematikan simulator dengan aman...");
            simulator.disconnect();
            process.exit(0);
        });

        simulator.connect().catch((err) => {
            console.error("\n[SIMULATOR ERROR] Gagal memulai koneksi MQTT:", err.message);
            console.error("Pastikan environment variable MQTT_HOST, MQTT_USERNAME, dan MQTT_PASSWORD sudah dikonfigurasi.");
            console.error("Untuk menjalankan test offline, gunakan: node virtualShoeDryer.js --test\n");
            process.exit(1);
        });
    }
}

module.exports = {
    VirtualShoeDryer,
    runOfflineTests
};
