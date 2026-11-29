
const { mqttEvents } = require("../mqttClient");

const {
    updateDeviceState
} = require("../../services/deviceState");

function handleProcessedTelemetry(telemetry) {
    const snapshot = updateDeviceState(telemetry);

    console.log(
        `Device snapshot updated: ${snapshot.device_id}`
    );

    mqttEvents.emit("device_state_updated", snapshot);
}

function registerDeviceStateHandler() {
    mqttEvents.on(
        "telemetry_processed",
        handleProcessedTelemetry
    );

    console.log("Device state handler registered.");
}

module.exports = {
    registerDeviceStateHandler,
    handleProcessedTelemetry
};
