const { randomUUID } = require("crypto");
const { mqttEvents } = require("../mqttClient");
const { getDeviceState } = require("../../services/deviceState");
const {
    sendModeCommand,
    sendStartCommand,
    sendStopCommand
} = require("../../services/commandService");
const sessionService = require("../../services/sessionService");

const ONLINE_TIMEOUT_MS = 10000;
const ALLOWED_TEMPERATURE_TARGETS = [45, 50];
const ALLOWED_START_SYSTEM_STATES = ["IDLE", "DONE"];

const inFlightStarts = new Map();

function handleCommandAcknowledged({ command, ack }) {
    if (!command || !ack) return;
    const { device_id, command_id } = command;
    const guard = inFlightStarts.get(device_id);
    if (!guard) return;

    const isMatch = (guard.commandId && guard.commandId === command_id) ||
                    (!guard.commandId && guard.sessionId === command.session_id);
    if (!isMatch) return;

    if (!guard.commandId) guard.commandId = command_id;
    if (!guard.expiresAt && command.expires_at) guard.expiresAt = command.expires_at;

    guard.ackStatus = ack.status;

    switch (ack.status) {
        case "received":
            // received: pertahankan guard
            console.log(
                `In-flight start guard for ${device_id}: ACK received. Keeping guard.`
            );
            break;

        case "applied":
            // applied: pertahankan guard sampai telemetry mengonfirmasi
            guard.reconciliationStatus = "applied";
            console.log(
                `In-flight start guard for ${device_id}: ACK applied. Keeping guard until telemetry confirmation.`
            );
            break;

        case "rejected":
            // rejected: lepaskan guard dan bersihkan pending start
            console.warn(
                `In-flight start guard for ${device_id}: ACK rejected. Releasing guard.`
            );
            if (guard.sessionId) {
                sessionService.cancelPendingStart(guard.sessionId).catch(() => {});
            }
            inFlightStarts.delete(device_id);
            break;

        case "failed":
            // failed: tandai uncertain dan pertahankan guard
            guard.isUncertain = true;
            guard.reconciliationStatus = "uncertain";
            console.warn(
                `In-flight start guard for ${device_id}: ACK failed. Marking uncertain and keeping guard.`
            );
            break;
    }
}

function handleCommandTimeout(command) {
    if (!command) return;
    const { device_id, command_id } = command;
    const guard = inFlightStarts.get(device_id);
    if (!guard) return;

    const isMatch = (guard.commandId && guard.commandId === command_id) ||
                    (!guard.commandId && guard.sessionId === command.session_id);
    if (!isMatch) return;

    // Tandai guard sebagai uncertain / timeout. Jangan lepaskan guard hanya karena timeout.
    guard.isTimedOut = true;
    guard.isUncertain = true;
    guard.reconciliationStatus = "uncertain";
    if (!guard.expiresAt && command.expires_at) {
        guard.expiresAt = command.expires_at;
    }

    console.warn(
        `In-flight start guard for ${device_id}: Command timed out (${command_id}). Guard marked uncertain; awaiting telemetry reconciliation.`
    );
}

function handleDeviceStateUpdated(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const deviceId = snapshot.device_id;
    const guard = inFlightStarts.get(deviceId);
    if (!guard) return;

    const systemState = typeof snapshot.state?.system === "string"
        ? snapshot.state.system.trim().toUpperCase()
        : "";
    const snapshotSessionId = snapshot.session_id;

    // 1. Rekonsiliasi keberhasilan:
    // Jika device_id cocok, session_id cocok dengan Session ID guard, dan status DRYING atau DONE,
    // rekonsiliasi keberhasilan dan lepaskan guard.
    if (
        snapshotSessionId === guard.sessionId &&
        (systemState === "DRYING" || systemState === "DONE")
    ) {
        console.log(
            `In-flight start guard for ${deviceId}: Successfully reconciled via telemetry (system: ${systemState}, session: ${snapshotSessionId}). Releasing guard.`
        );
        inFlightStarts.delete(deviceId);
        return;
    }

    // 2. Rekonsiliasi kondisi idle pasca-timeout:
    // Jika command sudah timeout / guard berstatus uncertain, telemetry berstatus IDLE,
    // session_id === null, dan measured_at lebih baru daripada expires_at,
    // rekonsiliasi kondisi idle dan lepaskan guard.
    if (guard.isUncertain || guard.isTimedOut) {
        if (systemState === "IDLE" && snapshotSessionId === null) {
            const measuredAt = Date.parse(snapshot.measured_at);
            const expiresAt = guard.expiresAt ? Date.parse(guard.expiresAt) : null;

            // Jangan melepaskan guard berdasarkan telemetry yang lebih lama daripada expiry
            if (Number.isFinite(measuredAt) && Number.isFinite(expiresAt) && measuredAt > expiresAt) {
                console.log(
                    `In-flight start guard for ${deviceId}: Reconciled idle state post-timeout via fresh telemetry (measured: ${snapshot.measured_at} > expires: ${guard.expiresAt}). Releasing guard.`
                );
                inFlightStarts.delete(deviceId);
                return;
            } else {
                console.log(
                    `In-flight start guard for ${deviceId}: Telemetry reports IDLE but measured_at is not newer than expires_at. Keeping guard.`
                );
            }
        }
    }
}

async function handleRequestProcessed(request) {
    if (!request || typeof request !== "object") {
        console.warn("requestDecisionHandler: Received invalid request payload.");
        return;
    }

    const { device_id, type, data } = request;
    const snapshot = getDeviceState(device_id);
    const sessionId = snapshot?.session_id || null;

    console.log(
        `Cloud decision processing: received ${type} for device ${device_id}`
    );

    try {
        switch (type) {
            case "start_drying": {
                // 0. Tolak pemrosesan start jika perangkat sudah memiliki guard atau sesi aktif
                if (inFlightStarts.has(device_id) || sessionService.hasInFlightStart(device_id) || sessionService.hasActiveSession(device_id)) {
                    console.warn(
                        `start_drying rejected for ${device_id}: Start command is already in-flight or session active.`
                    );
                    return;
                }

                // 1. Pastikan snapshot perangkat tersedia
                if (!snapshot) {
                    console.warn(
                        `start_drying rejected for ${device_id}: No device snapshot available.`
                    );
                    return;
                }

                // 2. Pastikan telemetry berumur maksimal 10 detik
                const lastSeen = Date.parse(snapshot.received_at);
                if (!Number.isFinite(lastSeen) || (Date.now() - lastSeen) > ONLINE_TIMEOUT_MS) {
                    console.warn(
                        `start_drying rejected for ${device_id}: Device telemetry is stale or offline.`
                    );
                    return;
                }

                // 3. Normalisasi status sistem dan izinkan start hanya ketika IDLE atau DONE
                const rawSystemState = snapshot.state?.system;
                const systemState = typeof rawSystemState === "string" ? rawSystemState.trim().toUpperCase() : "";

                if (!ALLOWED_START_SYSTEM_STATES.includes(systemState)) {
                    console.warn(
                        `start_drying rejected for ${device_id}: Device system state "${systemState}" is not eligible for start. Allowed: IDLE, DONE.`
                    );
                    return;
                }

                // 4. Pastikan data sensor semuanya merupakan finite number (tolak null, undefined, NaN, Infinity)
                const sensors = snapshot.sensors;
                if (
                    !sensors ||
                    !Number.isFinite(sensors.temperature) ||
                    !Number.isFinite(sensors.humidity) ||
                    !Number.isFinite(sensors.heater_temperature)
                ) {
                    console.warn(
                        `start_drying rejected for ${device_id}: Sensor values invalid or missing finite numbers.`
                    );
                    return;
                }

                // 5. Validasi target suhu 45°C atau 50°C
                const target = data?.temperature_target;
                if (!ALLOWED_TEMPERATURE_TARGETS.includes(target)) {
                    console.warn(
                        `start_drying rejected for ${device_id}: Invalid temperature_target (${target}). Must be 45 or 50.`
                    );
                    return;
                }

                // 6. Buat Cloud-Generated Session ID menggunakan randomUUID()
                const newSessionId = randomUUID();

                // 7. Ambil ID akun system untuk atribusi perangkat fisik
                const systemUserId = await sessionService.resolveSystemUserId();

                // 8. Daftarkan pending start secara persisten
                await sessionService.registerPendingStart({
                    sessionUuid: newSessionId,
                    deviceId: device_id,
                    userId: systemUserId,
                    targetTemp: target,
                    source: "physical_button"
                });

                // 9. Pasang guard sebelum memanggil sendStartCommand()
                const guard = {
                    deviceId: device_id,
                    sessionId: newSessionId,
                    commandId: null,
                    expiresAt: null,
                    reconciliationStatus: "pending",
                    ackStatus: null,
                    isTimedOut: false,
                    isUncertain: false,
                    createdAt: new Date().toISOString()
                };
                inFlightStarts.set(device_id, guard);

                try {
                    console.log(
                        `start_drying approved for ${device_id}: Target ${target}°C. Session ID: ${newSessionId}. Dispatching command.`
                    );
                    const command = await sendStartCommand(device_id, target, newSessionId);

                    // Simpan command_id dan expires_at tanpa menimpa status yang mungkin sudah berubah akibat event awal
                    const activeGuard = inFlightStarts.get(device_id);
                    if (activeGuard && activeGuard.sessionId === newSessionId) {
                        if (!activeGuard.commandId && command?.command_id) {
                            activeGuard.commandId = command.command_id;
                        }
                        if (!activeGuard.expiresAt && command?.expires_at) {
                            activeGuard.expiresAt = command.expires_at;
                        }
                    }
                } catch (dispatchError) {
                    // Jika publish gagal dan sendStartCommand() melempar error: bersihkan pending start dan lepaskan guard
                    console.error(
                        `Failed to dispatch start_drying command for ${device_id}:`,
                        dispatchError.message
                    );
                    await sessionService.cancelPendingStart(newSessionId);
                    const activeGuard = inFlightStarts.get(device_id);
                    if (activeGuard && activeGuard.sessionId === newSessionId) {
                        inFlightStarts.delete(device_id);
                    }
                    throw dispatchError;
                }
                break;
            }

            case "stop_drying": {
                // Guard: pastikan ada sesi aktif yang sedang berjalan untuk dihentikan
                if (!sessionService.hasActiveSession(device_id)) {
                    console.warn(
                        `stop_drying rejected for ${device_id}: No active session in progress.`
                    );
                    return;
                }

                // Catat metadata stop_manual pada sesi aktif sebelum operasi asynchronous pertama
                sessionService.markStopping(device_id, sessionId, "stop_manual");

                console.log(
                    `stop_drying approved for ${device_id}: Dispatching stop command with reason "normal".`
                );
                await sendStopCommand(device_id, "normal", sessionId);
                break;
            }

            case "set_mode": {
                const target = data?.temperature_target;
                if (!ALLOWED_TEMPERATURE_TARGETS.includes(target)) {
                    console.warn(
                        `set_mode rejected for ${device_id}: Missing or invalid temperature_target (${target}). Must be 45 or 50.`
                    );
                    return;
                }

                console.log(
                    `set_mode approved for ${device_id}: Target ${target}°C. Dispatching command.`
                );
                await sendModeCommand(device_id, target, sessionId);
                break;
            }

            default:
                console.warn(
                    `requestDecisionHandler: Unsupported request type "${type}" from ${device_id}`
                );
        }
    } catch (error) {
        console.error(
            `Failed to execute decision for ${type} on ${device_id}:`,
            error.message
        );
    }
}

let isRegistered = false;

function registerRequestDecisionHandler() {
    if (isRegistered) {
        console.warn("requestDecisionHandler is already registered. Skipping.");
        return;
    }

    mqttEvents.on("request_processed", handleRequestProcessed);
    mqttEvents.on("command_acknowledged", handleCommandAcknowledged);
    mqttEvents.on("command_timeout", handleCommandTimeout);
    mqttEvents.on("device_state_updated", handleDeviceStateUpdated);

    isRegistered = true;
    console.log("Request decision handler registered successfully.");
}

module.exports = {
    registerRequestDecisionHandler,
    handleRequestProcessed,
    handleCommandAcknowledged,
    handleCommandTimeout,
    handleDeviceStateUpdated,
    inFlightStarts
};
