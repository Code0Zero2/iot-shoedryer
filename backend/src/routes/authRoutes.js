const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("../database/db");
const { authenticateJWT } = require("../middleware/authMiddleware");

const router = express.Router();

/**
 * POST /api/auth/login
 * Body: { email, password }
 * Response 200: { token, user: { id, email, nama } }
 * Response 400/401: { error: "Email atau kata sandi salah" }
 */
router.post("/login", async (req, res) => {
    const { email, password } = req.body || {};

    if (!email || !password || typeof email !== "string" || typeof password !== "string") {
        return res.status(400).json({
            error: "Email atau kata sandi salah"
        });
    }

    try {
        const [rows] = await db.query(
            "SELECT id, email, password_hash, nama, role FROM users WHERE email = ? LIMIT 1",
            [email.trim().toLowerCase()]
        );

        if (!rows || rows.length === 0) {
            return res.status(401).json({
                error: "Email atau kata sandi salah"
            });
        }

        const user = rows[0];

        // Validasi password hash menggunakan bcryptjs
        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({
                error: "Email atau kata sandi salah"
            });
        }

        // Hanya role admin yang diizinkan login melalui website dashboard
        if (user.role !== "admin") {
            return res.status(401).json({
                error: "Email atau kata sandi salah"
            });
        }

        const secret = process.env.JWT_SECRET;
        if (!secret) {
            console.error("JWT_SECRET is not configured");
            return res.status(500).json({
                error: "Konfigurasi server bermasalah"
            });
        }

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                nama: user.nama,
                role: user.role
            },
            secret,
            { expiresIn: "24h" }
        );

        return res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                nama: user.nama
            }
        });
    } catch (error) {
        console.error("Login error:", error.message);
        return res.status(500).json({
            error: "Terjadi kesalahan pada server saat memproses login"
        });
    }
});

/**
 * GET /api/auth/me
 * Headers: Authorization: Bearer <token>
 * Response 200: { id, email, nama }
 * Response 401: { error: "Token tidak valid atau telah kedaluwarsa" }
 */
router.get("/me", authenticateJWT, async (req, res) => {
    try {
        const [rows] = await db.query(
            "SELECT id, email, nama, role FROM users WHERE id = ? LIMIT 1",
            [req.user.id]
        );

        if (!rows || rows.length === 0) {
            return res.status(404).json({
                error: "Pengguna tidak ditemukan"
            });
        }

        const user = rows[0];

        return res.json({
            id: user.id,
            email: user.email,
            nama: user.nama
        });
    } catch (error) {
        console.error("Get user profile error:", error.message);
        return res.status(500).json({
            error: "Terjadi kesalahan pada server"
        });
    }
});

module.exports = router;
