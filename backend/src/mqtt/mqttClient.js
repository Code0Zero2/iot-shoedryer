const mqtt = require("mqtt");
const { EventEmitter } = require("events");

let mqttClient = null;

const mqttEvents = new EventEmitter();

// Identitas perangkat default untuk kompatibilitas backward
const DEFAULT_DEVICE_ID = process.env.MQTT_DEVICE_ID || "shoe-dryer-01";

// Wildcard topics untuk multi-device subscription
const WILDCARD_TOPICS = {
    telemetry: "shoe-dryer/v1/+/telemetry",
    request: "shoe-dryer/v1/+/request",
    ack: "shoe-dryer/v1/+/ack",
    event: "shoe-dryer/v1/+/event"
};

const SUBSCRIBE_TOPICS = [
    WILDCARD_TOPICS.telemetry,
    WILDCARD_TOPICS.request,
    WILDCARD_TOPICS.ack,
    WILDCARD_TOPICS.event
];

function connectMQTT() {
    if (mqttClient) {
        return mqttClient;
    }

    const {
        MQTT_HOST,
        MQTT_PORT,
        MQTT_USERNAME,
        MQTT_PASSWORD
    } = process.env;

    if (!MQTT_HOST || !MQTT_USERNAME || !MQTT_PASSWORD) {
        console.error("MQTT configuration is incomplete.");
        return null;
    }

    const brokerUrl = `mqtts://${MQTT_HOST}:${MQTT_PORT || 8883}`;

    mqttClient = mqtt.connect(brokerUrl, {
        username: MQTT_USERNAME,
        password: MQTT_PASSWORD,
        protocolVersion: 4,
        clean: true,
        connectTimeout: 10000,
        reconnectPeriod: 5000,
        keepalive: 60
    });

    mqttClient.on("connect", () => {
        console.log("MQTT connected successfully to EMQX Cloud.");

        mqttClient.subscribe(SUBSCRIBE_TOPICS, { qos: 1 }, (error, granted) => {
            if (error) {
                console.error("MQTT subscription failed:", error.message);
                return;
            }

            console.log("MQTT subscriptions successful (multi-device wildcards):");

            granted.forEach(subscription => {
                console.log(`- ${subscription.topic} (QoS ${subscription.qos})`);
            });

            mqttEvents.emit("connected");
        });
    });

    mqttClient.on("message", (topic, message) => {
        let payload;

        try {
            payload = JSON.parse(message.toString());

            if (
                payload === null ||
                typeof payload !== "object" ||
                Array.isArray(payload)
            ) {
                throw new Error("Payload must be a JSON object.");
            }
        } catch (error) {
            console.error(
                `Invalid MQTT message on ${topic}:`,
                error.message
            );

            mqttEvents.emit("invalid_message", {
                topic,
                message: message.toString(),
                error: error.message
            });

            return;
        }

        // Ekstraksi device_id dan tipe dari topic: shoe-dryer/v1/{device_id}/{type}
        const topicMatch = topic.match(/^shoe-dryer\/v1\/([^/]+)\/(telemetry|request|command|ack|event|response)$/);

        if (!topicMatch) {
            console.warn("Received message from unknown topic pattern:", topic);
            return;
        }

        const topicDeviceId = topicMatch[1];
        const topicType = topicMatch[2];

        // Validasi: Tolak pesan jika device ID pada topic berbeda dengan device ID pada payload
        if (
            !payload.device_id ||
            typeof payload.device_id !== "string" ||
            payload.device_id.trim() !== topicDeviceId
        ) {
            const mismatchError = `Device ID mismatch: topic has "${topicDeviceId}" but payload has "${payload.device_id}"`;
            console.warn(`MQTT message rejected on ${topic}: ${mismatchError}`);

            mqttEvents.emit("invalid_message", {
                topic,
                message: message.toString(),
                error: mismatchError
            });

            return;
        }

        console.log(`MQTT message received on ${topic}: ${topicType} from ${topicDeviceId}`);

        mqttEvents.emit(topicType, payload, topic);
        mqttEvents.emit("message", {
            type: topicType,
            topic,
            payload
        });
    });

    mqttClient.on("reconnect", () => {
        console.log("Reconnecting to MQTT broker...");
    });

    mqttClient.on("offline", () => {
        console.log("MQTT client is offline.");
        mqttEvents.emit("offline");
    });

    mqttClient.on("error", (error) => {
        console.error("MQTT connection error:", error.message);
    });

    mqttClient.on("close", () => {
        console.log("MQTT connection closed.");
        mqttEvents.emit("disconnected");
    });

    return mqttClient;
}

function getMQTTClient() {
    return mqttClient;
}

function getMQTTTopics(deviceId = DEFAULT_DEVICE_ID) {
    const cleanId = (typeof deviceId === "string" && deviceId.trim()) ? deviceId.trim() : DEFAULT_DEVICE_ID;
    const prefix = `shoe-dryer/v1/${cleanId}`;

    return {
        telemetry: `${prefix}/telemetry`,
        request: `${prefix}/request`,
        command: `${prefix}/command`,
        ack: `${prefix}/ack`,
        event: `${prefix}/event`,
        response: `${prefix}/response`
    };
}

function publishMessage(topic, payload) {
    return new Promise((resolve, reject) => {
        if (!mqttClient || !mqttClient.connected) {
            return reject(new Error("MQTT client is not connected."));
        }

        const message = JSON.stringify(payload);

        mqttClient.publish(
            topic,
            message,
            {
                qos: 1,
                retain: false
            },
            (error) => {
                if (error) {
                    return reject(error);
                }

                resolve();
            }
        );
    });
}

function publishCommand(payload) {
    if (!payload || !payload.device_id || typeof payload.device_id !== "string" || !payload.device_id.trim()) {
        return Promise.reject(new Error("Cannot publish command: payload.device_id is required and cannot be empty."));
    }

    const topic = `shoe-dryer/v1/${payload.device_id.trim()}/command`;
    return publishMessage(topic, payload);
}

function publishResponse(payload) {
    if (!payload || !payload.device_id || typeof payload.device_id !== "string" || !payload.device_id.trim()) {
        return Promise.reject(new Error("Cannot publish response: payload.device_id is required and cannot be empty."));
    }

    const topic = `shoe-dryer/v1/${payload.device_id.trim()}/response`;
    return publishMessage(topic, payload);
}

module.exports = {
    connectMQTT,
    getMQTTClient,
    getMQTTTopics,
    publishCommand,
    publishResponse,
    mqttEvents
};
