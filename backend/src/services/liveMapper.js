const ONLINE_TIMEOUT_MS = 10000;
const DRY_HUMIDITY_LIMIT = 25;

function mapDeviceStateToLive(snapshot, desiredMode = null) {
    if (!snapshot) {
        return null;
    }

    const lastSeen = Date.parse(snapshot.received_at);

    const online =
        Number.isFinite(lastSeen) &&
        Date.now() - lastSeen <= ONLINE_TIMEOUT_MS;

    return {
        id: snapshot.device_id,

        online,
        lastSeen: Number.isFinite(lastSeen) ? lastSeen : null,

        suhu: snapshot.sensors.temperature,
        kelembapan: snapshot.sensors.humidity,
        suhuPemanas: snapshot.sensors.heater_temperature,

        // Satu target suhu yang dikelola backend.
        // switchMode hanya alias sementara untuk kompatibilitas frontend.
        switchMode: desiredMode,
        desiredMode,

        // Metadata sesi bernilai null sampai sessionService resmi diimplementasikan.
        sesi: null,

        aktuator: {
            pemanas: snapshot.actuators.heater,
            uv: snapshot.actuators.uv,
            kipas: snapshot.actuators.fan,
            buzzer: snapshot.actuators.buzzer
        },

        // Sementara default; sumber nilai sebenarnya perlu ditambahkan
        // ke kontrak telemetry atau state perangkat.
        uvManualOff: false,

        batasKering: DRY_HUMIDITY_LIMIT
    };
}

module.exports = {
    mapDeviceStateToLive
};
