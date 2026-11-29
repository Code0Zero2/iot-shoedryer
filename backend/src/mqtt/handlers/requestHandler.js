const {
    mqttEvents,
    publishResponse
} = require("../mqttClient");

const DEVICE_ID = process.env.MQTT_DEVICE_ID || "shoe-dryer-01";

const ALLOWED_REQUEST_TYPES = [
    "start_drying",
    "stop_drying",
    "set_mode"
];

const ALLOWED_TEMPERATURE_TARGETS = [45, 50];

const MAX_REQUEST_AGE_MS = 30 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 1000;
const DUPLICATE_CACHE_TTL_MS = 10 * 60 * 1000;

const processedRequests = new Map();

function validateRequest(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return "Invalid request payload.";
    }

    if (payload.schema_version !== 1) {
        return "Unsupported schema_version.";
    }

    if (
        typeof payload.request_id !== "string" ||
        !payload.request_id.trim()
    ) {
        return "Invalid request_id.";
    }

    if (payload.device_id !== DEVICE_ID) {
        return "Invalid device_id.";
    }

    if (
        typeof payload.requested_at !== "string" ||
        !Number.isFinite(Date.parse(payload.requested_at))
    ) {
        return "Invalid requested_at timestamp.";
    }

    if (!ALLOWED_REQUEST_TYPES.includes(payload.type)) {
        return "Unsupported request type.";
    }

    if (
        !payload.data ||
        typeof payload.data !== "object" ||
        Array.isArray(payload.data)
    ) {
        return "Invalid request data.";
    }

    if (payload.data.source !== "physical_button") {
        return "Invalid request source.";
    }

    if (
        payload.type === "start_drying" ||
        payload.type === "set_mode"
    ) {
        if (
            !ALLOWED_TEMPERATURE_TARGETS.includes(
                payload.data.temperature_target
            )
        ) {
            return "Temperature target must be 45 or 50.";
        }
    }

    return null;
}

function cleanupProcessedRequests(now) {
    for (const [requestId, expiresAt] of processedRequests) {
        if (now >= expiresAt) {
            processedRequests.delete(requestId);
        }
    }
}

async function sendRequestResponse(payload, status, message) {
    if (
        !payload ||
        typeof payload.request_id !== "string" ||
        !payload.request_id.trim() ||
        payload.device_id !== DEVICE_ID
    ) {
        console.warn("Request response skipped: invalid request identity.");
        return;
    }

    const response = {
        schema_version: 1,
        request_id: payload.request_id,
        device_id: DEVICE_ID,
        status,
        responded_at: new Date().toISOString(),
        message
    };

    try {
        await publishResponse(response);
        console.log(
            `Request response published: ${status} (${payload.request_id})`
        );
    } catch (error) {
        console.error(
            `Failed to publish request response: ${error.message}`
        );
    }
}

async function handleRequest(payload) {
    const validationError = validateRequest(payload);

    if (validationError) {
        console.warn("Request rejected:", validationError);

        mqttEvents.emit("request_invalid", {
            request_id: payload?.request_id || null,
            device_id: payload?.device_id || null,
            error: validationError
        });

        await sendRequestResponse(
            payload,
            "rejected",
            validationError
        );

        return;
    }

    const now = Date.now();
    const requestedAt = Date.parse(payload.requested_at);
    const requestAge = now - requestedAt;

    if (requestAge > MAX_REQUEST_AGE_MS) {
        console.warn(
            `Request rejected: request ${payload.request_id} expired.`
        );

        mqttEvents.emit("request_invalid", {
            request_id: payload.request_id,
            device_id: payload.device_id,
            error: "Request expired."
        });

        await sendRequestResponse(
            payload,
            "expired",
            "Request expired."
        );

        return;
    }

    if (requestAge < -MAX_FUTURE_SKEW_MS) {
        console.warn(
            `Request rejected: request ${payload.request_id} has a future timestamp.`
        );

        mqttEvents.emit("request_invalid", {
            request_id: payload.request_id,
            device_id: payload.device_id,
            error: "Request timestamp is too far in the future."
        });

        await sendRequestResponse(
            payload,
            "rejected",
            "Request timestamp is too far in the future."
        );

        return;
    }

    cleanupProcessedRequests(now);

    if (processedRequests.has(payload.request_id)) {
        console.warn(
            `Duplicate request ignored: ${payload.request_id}`
        );

        mqttEvents.emit("request_duplicate", {
            request_id: payload.request_id,
            device_id: payload.device_id
        });

        await sendRequestResponse(
            payload,
            "duplicate",
            "Request has already been received."
        );

        return;
    }

    processedRequests.set(
        payload.request_id,
        now + DUPLICATE_CACHE_TTL_MS
    );

    const request = {
        ...payload,
        received_at: new Date(now).toISOString()
    };

    console.log(
        `Valid request received: ${request.type} from ${request.device_id}`
    );

    // Pancarkan event request_processed terlebih dahulu secara sinkron sebelum publikasi respons
    mqttEvents.emit("request_processed", request);

    // Kirim respons acknowledgment secara non-blocking agar tidak menunda pemrosesan event loop
    sendRequestResponse(
        payload,
        "accepted",
        "Request passed validation; awaiting processing."
    ).catch((error) => {
        console.error(
            `Failed to publish request response for ${payload?.request_id}:`,
            error.message
        );
    });
}

function registerRequestHandler() {
    mqttEvents.on("request", handleRequest);

    console.log("Request handler registered.");
}

module.exports = {
    registerRequestHandler,
    validateRequest,
    handleRequest
};
