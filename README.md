# Smart Shoe Dryer IoT (Full Custom Cloud-Based)

Sistem pengering dan penghilang bau sepatu berbasis Internet of Things (IoT) dengan arsitektur *cloud-first* penuh tanpa ketergantungan pada platform pihak ketiga seperti Blynk. Keputusan utama pengeringan, otorisasi sesi, pencatatan riwayat, dan antarmuka kontrol dikelola oleh backend cloud, sedangkan mikrokontroler **ESP32** bertugas mengirim telemetri sensor, mengeksekusi perintah terotorisasi, dan menjaga *safety interlock* lokal secara ketat.

> **Dokumentasi Lengkap:**
> - Penjelasan sistem, arsitektur, database, API, MQTT, dan glosarium: [docs/PROJECT_OVERVIEW.md](./docs/PROJECT_OVERVIEW.md)
> - Kumpulan flowchart Mermaid & rancangan slide presentasi: [docs/FLOWCHARTS.md](./docs/FLOWCHARTS.md)

---

## Latar Belakang & Masalah

Pengeringan sepatu konvensional mengandalkan pemanasan terbuka atau timer tetap tanpa umpan balik suhu dan kelembapan, sehingga berisiko menyebabkan pemanasan berlebih (*overheat*), kerusakan material sepatu, pemborosan energi, serta tidak adanya catatan riwayat penggunaan atau pengawasan jarak jauh.

Proyek ini menyelesaikan masalah tersebut dengan menggabungkan pemantauan sensor ruang & elemen pemanas secara berkala, kendali terpusat melalui Cloud/Web Dashboard, serta lapisan pengaman perangkat keras lokal (*local safety interlocks*) yang memutus pemanas apabila koneksi cloud terputus, sensor gagal, atau suhu melewati batas aman.

## Tujuan Proyek

1. Membangun sistem pengering sepatu yang dapat dipantau dan dikendalikan melalui dashboard web dari jarak jauh.
2. Menerapkan otorisasi pengeringan berbasis cloud (*Cloud Decision Engine*) sehingga pemanas dan UV-C tidak menyala tanpa izin dan pencatatan sesi di cloud.
3. Menyediakan penghentian otomatis berbasis kelembapan ($\text{RH} \le 25\%$ bertahan selama 3 menit) dan batas durasi maksimum 3 jam.
4. Menjaga keselamatan termal melalui histeresis pemanas, deteksi *overheat*, validasi kesehatan sensor, pendinginan kipas pasca-sesi (*cooldown* 60 detik), dan *safety latch* saat koneksi MQTT terputus.
5. Menyediakan simulator virtual (`shoe-dryer-sim-01`) untuk pengujian software tanpa bergantung pada perangkat keras fisik.

---

## Fitur Utama yang Sudah Diterapkan (Berdasarkan Kode Aktual)

- **Telemetri Periodik & Persisten:** ESP32 memublikasikan suhu ruang & kelembapan (DHT11), suhu pemanas (DS18B20), status aktuator, dan state sistem setiap 5 detik melalui MQTT over TLS ke backend, lalu disimpan ke MariaDB (`telemetry_logs`) dengan deduplikasi `message_id`.
- **Kontrol Sesi & Mode via Web Dashboard & Tombol Fisik:**
  - Memulai sesi (`start_drying`), menghentikan sesi (`stop_drying`), dan mengubah target suhu **45 °C atau 50 °C** (`set_mode`).
  - Tombol fisik di ESP32 (GPIO 32 untuk MODE/Start, GPIO 18 untuk Stop/Reset) mengirim *request* ke cloud untuk diotorisasi, bukan menyalakan heater secara sepihak.
- **Kontrol Manual Lampu UV-C:** Pengguna dapat menyalakan/mematikan UV-C dari dashboard hanya ketika perangkat berstatus `DRYING`, dengan batas durasi otomatis maksimal 30 menit *(implementasi baru di working tree pada firmware, backend, dan frontend; belum tersedia di simulator)*.
- **Berhenti Otomatis & Cooldown:** Pengeringan berhenti otomatis ke status `DONE` saat kelembapan ruang $\text{RH} \le 25\%$ selama 3 menit berturut-turut (`DRY_HOLD_MS = 180000 ms`) atau setelah 3 jam (`SESSION_MAX_MS`), dilanjutkan *cooldown* kipas selama 60 detik.
- **Proteksi Keselamatan Lokal (Firmware):**
  - Interlock kipas–pemanas (heater dilarang menyala tanpa kipas).
  - Deteksi kegagalan sensor berulang (`ERROR_SENSOR` setelah 5 kali gagal baca berturut-turut) dan suhu berlebih (`OVERHEAT` pada `target + 3 °C`).
  - *Safety latch* saat koneksi Wi-Fi atau MQTT terputus selama `DRYING` (langsung mematikan heater & UV-C dan membatalkan sesi).
- **Dashboard Web & Riwayat Sesi:** Autentikasi JWT (role `admin`), grafik suhu & kelembapan real-time (melalui HTTP polling setiap 5 detik), log aktivitas perangkat (`device_events`), pemilih perangkat (fisik maupun simulator), riwayat sesi terpaginasi, dan ekspor CSV (RFC 4180).
- **Virtual ESP32 Simulator:** Simulasi dinamika termal/kelembapan, kontrak JSON MQTT v1, dan unit test offline pada `simulator/virtualShoeDryer.js`.

---

## Arsitektur Teknologi

| Komponen | Teknologi Aktual di Repository |
|---|---|
| **Perangkat Keras & Firmware** | ESP32 Dev Module, Arduino C++ (`PubSubClient`, `WiFiClientSecure`, `DHT`, `OneWire`, `DallasTemperature`), Sensor DS18B20 & DHT11, Relay Aktif LOW (open-drain) |
| **Message Broker** | EMQX Cloud (MQTT v3.1.1 over TLS, port `8883`, verifikasi Root CA `DigiCert Global Root G2`) |
| **Backend API & Worker** | Node.js (22 Alpine di Docker), Express 5, `mqtt` client, `mysql2`, `jsonwebtoken`, `bcryptjs` |
| **Database** | MariaDB 11.4 (`InnoDB`, `utf8mb4`) |
| **Frontend Dashboard** | React 19, TypeScript, Vite 8, Tailwind CSS v4, React Router 6, Recharts |
| **Containerization & Simulasi** | Docker Compose (`backend`, `mariadb`, `simulator`) & Node.js Virtual Simulator |

---

## Ringkasan Cara Kerja Sistem

1. **Monitoring Telemetri:** ESP32 membaca sensor DS18B20 dan DHT11 setiap 2 detik (`SENSOR_MS`) dan mengirim JSON telemetri setiap 5 detik (`TELEMETRY_MS`) ke topik `shoe-dryer/v1/{device_id}/telemetry`. Backend memvalidasi pesan, menyimpannya sebagai snapshot memori terbaru (`deviceState.js`), mencatat siklus hidup sesi (`sessionService.js`), serta menyimpannya ke tabel `telemetry_logs`. Dashboard mengambil data melalui polling `GET /api/devices/:id/live` setiap 5 detik.
2. **Otorisasi & Eksekusi Perintah:**
   - Dari **Dashboard**: Pengguna menekan tombol aksi $\rightarrow$ Frontend mengirim HTTP `POST` ke backend $\rightarrow$ Backend memvalidasi kesiapan perangkat dan mengirim JSON command ke topik `shoe-dryer/v1/{device_id}/command` $\rightarrow$ ESP32 memvalidasi waktu kedaluwarsa, tipe perintah, dan `session_id`, mengeksekusi aktuator bila aman, lalu mengirim konfirmasi ke topik `shoe-dryer/v1/{device_id}/ack`.
   - Dari **Tombol Fisik ESP32**: Penekanan tombol MODE atau STOP mengirim permintaan ke topik `shoe-dryer/v1/{device_id}/request` $\rightarrow$ Backend mengevaluasi kelayakan di `requestDecisionHandler.js` $\rightarrow$ Jika disetujui, backend mengirimkan command resmi ke topik `/command` agar dieksekusi ESP32.

---

## Prasyarat & Cara Menjalankan Proyek

> **Catatan Keamanan:** Jangan pernah mengunggah atau menuliskan isi `.env` maupun `firmware/esp32/sepatu_dryer/secrets.h` ke dokumentasi atau repositori publik.

### Prasyarat
- **Docker & Docker Compose** (untuk menjalankan `mariadb`, `backend`, dan `simulator`)
- **Node.js** (disarankan v20/v22, sesuai base image `node:22-alpine` pada Dockerfile) untuk menjalankan frontend Vite, script seed, dan unit test
- **Arduino IDE / ESP32 Board Core** (untuk kompilasi dan upload firmware ESP32, menggunakan library `PubSubClient`, `DHT sensor library`, `OneWire`, `DallasTemperature`)
- Akun/instance **EMQX Cloud** (atau broker MQTT over TLS) dan file konfigurasi environment `.env` pada root proyek *(template variabel yang dibutuhkan merujuk pada `docker-compose.yml`)*

### 1. Menjalankan Backend, MariaDB, dan Simulator via Docker Compose

1. Siapkan file `.env` di root proyek berisi variabel yang dibutuhkan oleh `docker-compose.yml`:
   `DB_HOST`, `DB_PORT`, `DB_CONNECTION_LIMIT`, `MARIADB_ROOT_PASSWORD`, `MARIADB_DATABASE`, `MARIADB_USER`, `MARIADB_PASSWORD`, `MQTT_HOST`, `MQTT_PORT`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `MQTT_DEVICE_ID` (default `shoe-dryer-01`), dan `JWT_SECRET`.
2. Jalankan layanan container:
   ```bash
   docker compose up -d --build
   ```
3. Terapkan file migrasi SQL secara berurutan ke database MariaDB (`001_initial_schema.sql` sampai `005_add_device_events.sql`) di folder `database/migrations/`, lalu jalankan script seed (`ADMIN_EMAIL` dan `ADMIN_PASSWORD` diperlukan untuk `001_seed_initial_data.js`):
   ```bash
   node database/seeds/001_seed_initial_data.js
   node database/seeds/002_seed_simulator_device.js
   ```
   *(Catatan: `backend/Dockerfile` menginstal `npm install --omit=dev`; script seed menggunakan `dotenv`, `bcryptjs`, dan `mysql2` yang dapat dijalankan dari host yang memiliki `node_modules` atau dengan env yang sesuai).*
4. Verifikasi kesehatan backend melalui endpoint:
   - `GET http://localhost:3000/health`
   - `GET http://localhost:3000/health/database`

### 2. Menjalankan Frontend Dashboard (Mode Development)

```bash
cd frontend
npm install
npm run dev
```
Frontend berjalan di `http://localhost:5173` dan meneruskan request `/api` ke `http://localhost:3000` (konfigurasi di `frontend/vite.config.ts`). Untuk membangun versi produksi statis, jalankan `npm run build` di direktori `frontend/`.

### 3. Menyiapkan Firmware ESP32

1. Salin `firmware/esp32/sepatu_dryer/secrets.example.h` menjadi `firmware/esp32/sepatu_dryer/secrets.h`.
2. Isi kredensial Wi-Fi (`WIFI_SSID`, `WIFI_PASS`) dan MQTT TLS (`MQTT_HOST`, `MQTT_PORT`, `MQTT_USER`, `MQTT_PASS`) pada `secrets.h`.
3. Buka `firmware/esp32/sepatu_dryer/sepatu_dryer.ino` di Arduino IDE, pilih board **ESP32 Dev Module**, lalu kompilasi dan unggah ke perangkat.

### 4. Menjalankan Unit Test Offline (Tanpa Broker / Tanpa Hardware)

- **Backend unit tests** (memakai mock database & in-memory Express):
  ```bash
  node backend/tests/telemetryPersistence.test.js
  node backend/tests/sessionLifecycle.test.js
  node backend/tests/historyApi.test.js
  ```
- **Simulator unit tests:**
  ```bash
  cd simulator && npm test
  ```

---

## Struktur Direktori Penting

```text
iot-shoedryer/
├── README.md                                 # Ringkasan & panduan cepat proyek
├── docker-compose.yml                        # Orkestrasi layanan backend, mariadb, simulator
├── backend/                                  # Backend Node.js + Express + MQTT worker
│   ├── Dockerfile
│   ├── package.json
│   ├── src/
│   │   ├── server.js                         # Entry point server & inisialisasi service
│   │   ├── database/db.js                    # Pool koneksi MariaDB
│   │   ├── middleware/authMiddleware.js      # Verifikasi JWT
│   │   ├── mqtt/
│   │   │   ├── mqttClient.js                 # Klien MQTT TLS & event bus (mqttEvents)
│   │   │   └── handlers/                     # Handler telemetry, ack, request, decision, state
│   │   ├── routes/                           # authRoutes.js & deviceRoutes.js (REST API)
│   │   └── services/                         # sessionService, commandService, eventService, dll.
│   └── tests/                                # Pengujian unit/integrasi berbasis mock
├── database/
│   ├── migrations/                           # Skema SQL bertahap (001 s.d. 005)
│   └── seeds/                                # Inisialisasi akun admin, device fisik, & simulator
├── docs/
│   ├── PROJECT_OVERVIEW.md                   # Dokumentasi teknis lengkap untuk tim
│   └── FLOWCHARTS.md                         # Diagram Mermaid & rancangan slide presentasi
├── firmware/
│   └── esp32/sepatu_dryer/
│       ├── sepatu_dryer.ino                  # Firmware utama ESP32 (MQTT TLS, sensor, safety)
│       ├── ca_cert.h                         # Root CA DigiCert Global Root G2
│       └── secrets.example.h                 # Template kredensial Wi-Fi & MQTT
├── frontend/                                 # Aplikasi web React + TypeScript + Vite
│   ├── vite.config.ts
│   └── src/
│       ├── pages/                            # Login, Dashboard, History, Devices
│       ├── hooks/                            # useAuth, useLive (polling 5s), useApp, useNow
│       ├── components/                       # Layout, LiveChart, ui, LoginDiagram
│       └── services/                         # api.ts, demo.ts, format.ts
└── simulator/                                # Virtual ESP32 simulator & unit test offline
    ├── Dockerfile
    ├── README.md
    └── virtualShoeDryer.js
```

---

## Status Implementasi & Keterbatasan yang Diketahui

| Area | Status Saat Ini | Keterangan / Keterbatasan |
|---|---|---|
| **Komunikasi Real-Time Dashboard** | Menggunakan **HTTP Polling** | `socket.io-client` ada di dependensi frontend, tetapi server Socket.IO belum diimplementasikan di backend; `useLive.ts` melakukan polling setiap 5 detik. |
| **Kontrol UV-C Manual** | Baru diimplementasikan (belum di simulator) | Firmware, backend (`/uv`), dan Dashboard sudah mendukung kontrol manual UV-C selama `DRYING`; `virtualShoeDryer.js` belum memiliki handler `set_uv`, dan `uvManualOff` di `liveMapper.js` masih hardcoded `false`. |
| **Sinkronisasi Mode Suhu di Dashboard** | Ada ketidaksinkronan | Perubahan mode lewat tombol fisik ESP32 saat `DRYING` tidak memperbarui `desiredMode` di backend, dan `Dashboard.tsx` memprioritaskan `live.desiredMode` di atas `sesi?.suhuTarget`. |
| **Stabilitas Koneksi MQTT ESP32** | Perlu perbaikan | Firmware memakai keepAlive default 15 detik (backend 60 detik), pembacaan DS18B20 masih blocking (~188 ms), reconnect tidak memakai backoff/diagnostic detail (`rc=-2`), dan langsung membatalkan sesi pada putus pertama. |
| **Metadata Alasan `mqtt_disconnect`** | Belum terhubung penuh di backend | Kolom ENUM `mqtt_disconnect` ada di DB (`004`) dan dicek di `sessionService.js`, tetapi flag `active.interrupted`/`mqttDisconnectDetected` belum pernah diset sehingga abort disconnect cenderung tercatat sebagai `unknown` (atau `selesai_normal` jika $\text{RH} \le 25\%$). |
| **Deployment Frontend (Nginx)** | Belum terkonfigurasi di repo | Direktori `nginx/` hanya berisi `.gitkeep` dan belum masuk ke `docker-compose.yml`. |
| **Validasi Pengujian Fisik** | Belum tervalidasi penuh | Unit test software backend dan simulator tersedia secara mock/offline; pengujian jangka panjang pada perangkat fisik (ketahanan MQTT, validasi sensor **DHT11** dan ketercapaian target $\text{RH} \le 25\%$ secara fisik) masih memerlukan verifikasi langsung di perangkat keras. |
