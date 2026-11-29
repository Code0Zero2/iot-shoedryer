const { randomUUID } = require("crypto");
const { publishCommand, mqttEvents } = require("../mqtt/mqttClient");

const COMMAND_EXPIRY_MS = 15 * 1000;
const ALLOWED_TEMPERATURE_TARGETS = [45, 50];

const commandStates = new Map();
const commandTimers = new Map();

const TERMINAL_STATUSES = [
    "applied",
    "rejected",
    "failed",
    "timeout"
];

async function dispatchCommand(command, expiresAt) {
    if (!command || !command.device_id || typeof command.device_id !== "string" || !command.device_id.trim()) {
        throw new Error("Cannot dispatch command: device_id is missing or empty.");
    }

    commandStates.set(command.command_id, {
        ...command,
        status: "pending",
        sent_at: null,
        acknowledged_at: null
    });

    // Timeout dihitung dari issued_at, bukan dari waktu publish selesai.
    const timeoutDelay = Math.max(0, expiresAt.getTime() - Date.now());

    const timer = setTimeout(() => {
        const currentCommand = commandStates.get(command.command_id);

        if (!currentCommand || TERMINAL_STATUSES.includes(currentCommand.status)) {
            return;
        }

        const timedOutCommand = updateCommandStatus(
            command.command_id,
            "timeout"
        );

        if (timedOutCommand) {
            console.warn(
                `Command timed out: ${command.command_id} (${command.type})`
            );

            mqttEvents.emit("command_timeout", timedOutCommand);
        }
    }, timeoutDelay);

    timer.unref();
    commandTimers.set(command.command_id, timer);

    try {
        await publishCommand(command);

        const currentCommand = commandStates.get(command.command_id);

        // Jangan menimpa ACK jika perangkat merespons sangat cepat.
        if (currentCommand && currentCommand.status === "pending") {
            commandStates.set(command.command_id, {
                ...currentCommand,
                status: "sent",
                sent_at: new Date().toISOString()
            });
        }

        console.log(
            `Command published to ${command.device_id}: ${command.command_id} (${command.type})`
        );

        return commandStates.get(command.command_id);
    } catch (error) {
        updateCommandStatus(command.command_id, "failed");

        console.error(
            `Failed to publish ${command.type} command for ${command.device_id}:`,
            error.message
        );

        throw error;
    }
}

async function sendModeCommand(deviceId, temperatureTarget, sessionId = null) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid device_id.");
    }

    const cleanDeviceId = deviceId.trim();

    if (!ALLOWED_TEMPERATURE_TARGETS.includes(temperatureTarget)) {
        throw new Error("Temperature target must be 45 or 50.");
    }

    const issuedAt = new Date();
    const expiresAt = new Date(
        issuedAt.getTime() + COMMAND_EXPIRY_MS
    );

    const command = {
        schema_version: 1,
        command_id: randomUUID(),
        device_id: cleanDeviceId,
        type: "set_mode",
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        session_id: sessionId,
        data: {
            temperature_target: temperatureTarget
        }
    };

    return dispatchCommand(command, expiresAt);
}

async function sendStartCommand(deviceId, temperatureTarget = 45, sessionId = null) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid device_id.");
    }

    const cleanDeviceId = deviceId.trim();

    if (!ALLOWED_TEMPERATURE_TARGETS.includes(temperatureTarget)) {
        throw new Error("Temperature target must be 45 or 50.");
    }

    const issuedAt = new Date();
    const expiresAt = new Date(
        issuedAt.getTime() + COMMAND_EXPIRY_MS
    );

    const command = {
        schema_version: 1,
        command_id: randomUUID(),
        device_id: cleanDeviceId,
        type: "start_drying",
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        session_id: sessionId,
        data: {
            temperature_target: temperatureTarget
        }
    };

    return dispatchCommand(command, expiresAt);
}

async function sendStopCommand(deviceId, reason = "normal", sessionId = null) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid device_id.");
    }

    const cleanDeviceId = deviceId.trim();

    const issuedAt = new Date();
    const expiresAt = new Date(
        issuedAt.getTime() + COMMAND_EXPIRY_MS
    );

    const command = {
        schema_version: 1,
        command_id: randomUUID(),
        device_id: cleanDeviceId,
        type: "stop_drying",
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        session_id: sessionId,
        data: {
            reason
        }
    };

    return dispatchCommand(command, expiresAt);
}

async function sendUvCommand(deviceId, enabled, sessionId = null) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        throw new Error("Invalid device_id.");
    }

    const cleanDeviceId = deviceId.trim();

    if (typeof enabled !== "boolean") {
        throw new Error("UV enabled must be a boolean.");
    }

    const issuedAt = new Date();
    const expiresAt = new Date(
        issuedAt.getTime() + COMMAND_EXPIRY_MS
    );

    const command = {
        schema_version: 1,
        command_id: randomUUID(),
        device_id: cleanDeviceId,
        type: "set_uv",
        issued_at: issuedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        session_id: sessionId,
        data: {
            enabled: Boolean(enabled)
        }
    };

    return dispatchCommand(command, expiresAt);
}

function getCommandState(commandId) {
    return commandStates.get(commandId) || null;
}

function updateCommandStatus(commandId, status, acknowledgedAt = null) {
    const command = commandStates.get(commandId);

    if (!command) {
        return null;
    }

    // Status akhir tidak boleh ditimpa oleh ACK atau proses berikutnya.
    if (TERMINAL_STATUSES.includes(command.status)) {
        return command;
    }

    const updatedCommand = {
        ...command,
        status,
        acknowledged_at: acknowledgedAt || command.acknowledged_at
    };

    commandStates.set(commandId, updatedCommand);

    if (TERMINAL_STATUSES.includes(status)) {
        const timer = commandTimers.get(commandId);

        if (timer) {
            clearTimeout(timer);
            commandTimers.delete(commandId);
        }
    }

    return updatedCommand;
}

module.exports = {
    sendModeCommand,
    sendStartCommand,
    sendStopCommand,
    sendUvCommand,
    getCommandState,
    updateCommandStatus
};
