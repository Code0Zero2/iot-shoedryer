require("dotenv").config();

const express = require("express");
const cors = require("cors");
const db = require("./database/db");
const authRoutes = require("./routes/authRoutes");
const deviceRoutes = require("./routes/deviceRoutes");
const { connectMQTT } = require("./mqtt/mqttClient");
const {
    registerTelemetryHandler
} = require("./mqtt/handlers/telemetryHandler");
const {
    registerDeviceStateHandler
} = require("./mqtt/handlers/deviceStateHandler");
const {
    registerAckHandler
} = require("./mqtt/handlers/ackHandler");
const {
    registerRequestHandler
} = require("./mqtt/handlers/requestHandler");
const {
    registerRequestDecisionHandler
} = require("./mqtt/handlers/requestDecisionHandler");
const {
    registerTelemetryLogHandler
} = require("./services/telemetryLogService");
const {
    registerEventHandler
} = require("./services/eventService");
const {
    initSessionService,
    registerTelemetryLifecycleHandler
} = require("./services/sessionService");

const app = express();

const PORT = process.env.PORT || 3000;

// Database connection pool
// (imported from ./database/db)

app.use(cors());
app.use(express.json());

// Auth routes
app.use("/api/auth", authRoutes);

// Device routes (protected by authenticateJWT)
app.use("/api/devices", deviceRoutes);

// Root endpoint
app.get("/", (req, res) => {
    res.json({
        project: "IoT Shoe Dryer",
        message: "Backend API is running",
        status: "OK"
    });
});

// Backend health check
app.get("/health", (req, res) => {
    res.json({
        status: "healthy",
        service: "iot-shoedryer-backend",
        timestamp: new Date().toISOString()
    });
});

// Database connection health check
app.get("/health/database", async (req, res) => {
    try {
        await db.query("SELECT 1 AS result");

        res.json({
            status: "healthy",
            service: "mariadb",
            database: process.env.DB_DATABASE,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error("Database health check failed:", error.message);

        res.status(503).json({
            status: "unhealthy",
            service: "mariadb",
            message: "Database connection failed"
        });
    }
});

app.listen(PORT, "0.0.0.0", async () => {
    console.log(`IoT Shoe Dryer Backend running on port ${PORT}`);

    registerTelemetryHandler();
    registerDeviceStateHandler();
    registerTelemetryLogHandler();
    registerEventHandler();
    registerAckHandler();
    registerRequestHandler();
    registerRequestDecisionHandler();

    const MAX_RETRIES = 5;
    const RETRY_DELAY_MS = 2000;
    let initialized = false;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            await initSessionService();
            initialized = true;
            console.log("[Startup] Session service initialized successfully.");
            break;
        } catch (err) {
            console.error(`[Startup] Failed to initialize session service (attempt ${attempt}/${MAX_RETRIES}):`, err.message);
            if (attempt < MAX_RETRIES) {
                console.log(`[Startup] Retrying session service initialization in ${RETRY_DELAY_MS / 1000}s...`);
                await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
            }
        }
    }

    if (!initialized) {
        console.error("[Startup] CRITICAL: Session service failed to initialize after maximum retries. Aborting startup to prevent uninitialized session lifecycle.");
        process.exit(1);
    }

    registerTelemetryLifecycleHandler();
    connectMQTT();
});
