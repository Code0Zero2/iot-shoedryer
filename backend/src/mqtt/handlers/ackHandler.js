const { mqttEvents } = require("../mqttClient");
const {
    getCommandState,
    updateCommandStatus
} = require("../../services/commandService");

const ALLOWED_ACK_STATUSES = [
    "received",
    "applied",
    "rejected",
    "failed"
];

function validateAck(payload, topic = null) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return "Invalid ACK payload.";
    }

    if (payload.schema_version !== 1) {
        return "Unsupported schema_version.";
    }

    if (typeof payload.ack_id !== "string" || !payload.ack_id) {
        return "Invalid ack_id.";
    }

    if (typeof payload.device_id !== "string" || !payload.device_id.trim()) {
        return "Invalid device_id.";
    }

    if (topic && typeof topic === "string") {
        const topicMatch = topic.match(/^shoe-dryer\/v1\/([^/]+)\/ack$/);
        if (topicMatch && topicMatch[1] !== payload.device_id.trim()) {
            return `Device ID mismatch: topic has "${topicMatch[1]}" but payload has "${payload.device_id}".`;
        }
    }

    if (typeof payload.command_id !== "string" || !payload.command_id) {
        return "Invalid command_id.";
    }

    if (!ALLOWED_ACK_STATUSES.includes(payload.status)) {
        return "Invalid ACK status.";
    }

    if (
        typeof payload.acknowledged_at !== "string" ||
        !Number.isFinite(Date.parse(payload.acknowledged_at))
    ) {
        return "Invalid acknowledged_at timestamp.";
    }

    if (
        payload.session_id !== null &&
        typeof payload.session_id !== "string"
    ) {
        return "Invalid session_id.";
    }

    if (
        payload.data !== undefined &&
        (!payload.data || typeof payload.data !== "object" || Array.isArray(payload.data))
    ) {
        return "Invalid ACK data.";
    }

    if (
        payload.error !== undefined &&
        payload.error !== null &&
        typeof payload.error !== "string" &&
        (typeof payload.error !== "object" || Array.isArray(payload.error))
    ) {
        return "Invalid ACK error.";
    }

    return null;
}

function handleAck(payload, topic = null) {
    const validationError = validateAck(payload, topic);

    if (validationError) {
        console.warn("ACK rejected:", validationError);
        return;
    }

    const command = getCommandState(payload.command_id);

    if (!command) {
        console.warn(
            `ACK ignored: unknown command ${payload.command_id}`
        );
        return;
    }

    if (command.device_id !== payload.device_id) {
        console.warn(
            `ACK ignored: device mismatch for command ${payload.command_id}`
        );
        return;
    }

    if (command.session_id !== payload.session_id) {
        console.warn(
            `ACK ignored: session mismatch for command ${payload.command_id}`
        );
        return;
    }

    const terminalStatuses = ["applied", "rejected", "failed", "timeout"];

    if (terminalStatuses.includes(command.status)) {
        console.warn(
            `ACK ignored: command ${payload.command_id} already has terminal status ${command.status}`
        );
        return;
    }

    const updatedCommand = updateCommandStatus(
        payload.command_id,
        payload.status,
        payload.acknowledged_at
    );

    if (!updatedCommand) {
        console.warn(
            `ACK ignored: command ${payload.command_id} no longer exists`
        );
        return;
    }

    console.log(
        `Command ACK received: ${payload.command_id} -> ${payload.status}`
    );

    mqttEvents.emit("command_acknowledged", {
        command: updatedCommand,
        ack: payload
    });
}

function registerAckHandler() {
    mqttEvents.on("ack", handleAck);
    console.log("ACK handler registered.");
}

module.exports = {
    registerAckHandler,
    validateAck,
    handleAck
};
