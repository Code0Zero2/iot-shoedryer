const { mqttEvents } = require("../mqttClient");

function isValidNumberOrNull(value) {
    return value === null ||
        (typeof value === "number" && Number.isFinite(value));
}

function validateTelemetry(payload, topic = null) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return "Invalid telemetry payload.";
    }

    if (payload.schema_version !== 1) {
        return "Unsupported schema_version.";
    }

    if (typeof payload.message_id !== "string" || !payload.message_id) {
        return "Invalid message_id.";
    }

    if (typeof payload.device_id !== "string" || !payload.device_id.trim()) {
        return "Invalid device_id.";
    }

    if (topic && typeof topic === "string") {
        const topicMatch = topic.match(/^shoe-dryer\/v1\/([^/]+)\/telemetry$/);
        if (topicMatch && topicMatch[1] !== payload.device_id.trim()) {
            return `Device ID mismatch: topic has "${topicMatch[1]}" but payload has "${payload.device_id}".`;
        }
    }

    if (!Number.isFinite(Date.parse(payload.measured_at))) {
        return "Invalid measured_at timestamp.";
    }

    if (
        !payload.sensors ||
        typeof payload.sensors !== "object" ||
        Array.isArray(payload.sensors)
    ) {
        return "Invalid sensors object.";
    }

    const sensorFields = [
        "temperature",
        "humidity",
        "heater_temperature"
    ];

    for (const field of sensorFields) {
        if (!isValidNumberOrNull(payload.sensors[field])) {
            return `Invalid sensor value: ${field}.`;
        }
    }

    if (
        !payload.actuators ||
        typeof payload.actuators !== "object" ||
        Array.isArray(payload.actuators)
    ) {
        return "Invalid actuators object.";
    }

    const actuatorFields = [
        "heater",
        "fan",
        "uv",
        "buzzer"
    ];

    for (const field of actuatorFields) {
        if (typeof payload.actuators[field] !== "boolean") {
            return `Invalid actuator value: ${field}.`;
        }
    }

    if (
        !payload.state ||
        typeof payload.state !== "object" ||
        Array.isArray(payload.state)
    ) {
        return "Invalid state object.";
    }

    if (typeof payload.state.system !== "string") {
        return "Invalid system state.";
    }

    if (
        payload.state.temperature_target !== null &&
        typeof payload.state.temperature_target !== "number"
    ) {
        return "Invalid temperature_target.";
    }

    if (
        payload.session_id !== null &&
        typeof payload.session_id !== "string"
    ) {
        return "Invalid session_id.";
    }

    return null;
}

function handleTelemetry(payload, topic = null) {
    const validationError = validateTelemetry(payload, topic);

    if (validationError) {
        console.warn("Telemetry rejected:", validationError);

        mqttEvents.emit("telemetry_invalid", {
            device_id: payload?.device_id || null,
            message_id: payload?.message_id || null,
            error: validationError
        });

        return;
    }

    const telemetry = {
        ...payload,
        received_at: new Date().toISOString()
    };

    console.log(
        `Valid telemetry received from ${telemetry.device_id}`
    );

    mqttEvents.emit("telemetry_processed", telemetry);
}

function registerTelemetryHandler() {
    mqttEvents.on("telemetry", handleTelemetry);

    console.log("Telemetry handler registered.");
}

module.exports = {
    registerTelemetryHandler,
    validateTelemetry,
    handleTelemetry
};
