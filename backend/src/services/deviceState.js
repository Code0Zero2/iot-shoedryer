const deviceStates = new Map();

function updateDeviceState(telemetry) {
    if (!telemetry || !telemetry.device_id || typeof telemetry.device_id !== "string" || !telemetry.device_id.trim()) {
        return null;
    }

    const deviceId = telemetry.device_id.trim();
    const existingState = deviceStates.get(deviceId);

    const measuredAt = Date.parse(telemetry.measured_at);

    // Hindari telemetry lama menimpa data yang lebih baru untuk perangkat yang sama.
    if (
        existingState &&
        Number.isFinite(measuredAt) &&
        measuredAt < Date.parse(existingState.measured_at)
    ) {
        console.warn(
            `Older telemetry ignored for ${deviceId}.`
        );

        return existingState;
    }

    const snapshot = {
        device_id: deviceId,
        measured_at: telemetry.measured_at,
        received_at: telemetry.received_at,
        session_id: telemetry.session_id,
        sensors: { ...telemetry.sensors },
        actuators: { ...telemetry.actuators },
        state: { ...telemetry.state }
    };

    deviceStates.set(deviceId, snapshot);

    return snapshot;
}

function getDeviceState(deviceId) {
    if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
        return null;
    }
    return deviceStates.get(deviceId.trim()) || null;
}

function getAllDeviceStates() {
    return Array.from(deviceStates.values());
}

function clearDeviceState(deviceId) {
    if (deviceId && typeof deviceId === "string") {
        deviceStates.delete(deviceId.trim());
    } else {
        deviceStates.clear();
    }
}

module.exports = {
    updateDeviceState,
    getDeviceState,
    getAllDeviceStates,
    clearDeviceState
};
