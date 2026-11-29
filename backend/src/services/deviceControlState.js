const deviceControlStates = new Map();

const ALLOWED_TEMPERATURE_TARGETS = [45, 50];

function getDeviceControlState(deviceId) {
    if (!deviceControlStates.has(deviceId)) {
        deviceControlStates.set(deviceId, {
            device_id: deviceId,
            desiredMode: null,
            updatedAt: null
        });
    }

    return deviceControlStates.get(deviceId);
}

function setDesiredMode(deviceId, temperatureTarget) {
    if (!deviceId || typeof deviceId !== "string") {
        throw new Error("Invalid device_id.");
    }

    if (!ALLOWED_TEMPERATURE_TARGETS.includes(temperatureTarget)) {
        throw new Error("Temperature target must be 45 or 50.");
    }

    const currentState = getDeviceControlState(deviceId);

    const updatedState = {
        ...currentState,
        desiredMode: temperatureTarget,
        updatedAt: new Date().toISOString()
    };

    deviceControlStates.set(deviceId, updatedState);

    return updatedState;
}

module.exports = {
    getDeviceControlState,
    setDesiredMode
};
