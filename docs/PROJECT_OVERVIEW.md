# Dokumentasi Teknis Proyek: IoT Shoe Dryer (Full Custom Cloud-Based)

Dokumen ini disusun sebagai referensi utama bagi seluruh anggota tim (baik pengembang firmware, backend, frontend, maupun penyusun presentasi) untuk memahami cara kerja sistem **Smart Shoe Dryer** secara menyeluruh berdasarkan implementasi kode aktual di repository.

> **Navigasi Dokumen:**
> - Ringkasan & panduan memulai cepat: [../README.md](../README.md)
> - Kumpulan flowchart Mermaid & panduan slide presentasi: [FLOWCHARTS.md](./FLOWCHARTS.md)

---

## 1. Gambaran Umum Sistem

**IoT Shoe Dryer** adalah sistem pengering dan sanitasi sepatu cerdas berbasis mikrokontroler **ESP32** yang terhubung ke cloud menggunakan protokol **MQTT over TLS**. Tidak seperti proyek IoT sederhana yang seluruh keputusannya ditanam lokal atau bergantung pada platform pihak ketiga (seperti Blynk), proyek ini menggunakan arsitektur *full custom cloud-based*:

- **Cloud (Backend Node.js + MariaDB)** bertindak sebagai **Decision Engine** dan pencatat riwayat resmi (otorisasi sesi mulai/berhenti/ubah mode, pencatatan log telemetri, pencatatan aktivitas, dan antarmuka API untuk web).
- **ESP32 (Firmware)** bertindak sebagai **Edge Node** yang membaca sensor secara berkala, mengirim telemetri, mengeksekusi perintah terotorisasi dari cloud, dan menjaga **Safety Interlock lokal** agar elemen pemanas maupun lampu UV-C tidak pernah membahayakan pengguna jika jaringan putus atau sensor rusak.
- **Dashboard Web (React)** bertindak sebagai antarmuka pemantauan suhu/kelembapan secara berkala, kontrol jarak jauh, dan peninjau riwayat sesi pengeringan.

---

## 2. Masalah, Tujuan, dan Ruang Lingkup

### Masalah yang Diselesaikan
1. Mengeringkan sepatu secara manual tanpa kontrol suhu berisiko merusak lem/bahan sepatu atau memicu bahaya panas berlebih (*overheat*).
2. Pengering bertimer statis sering berhenti terlalu cepat (sepatu masih lembap dan berbau) atau menyala terlalu lama (boros listrik).
3. Pengguna tidak dapat memantau kemajuan pengeringan atau menghentikan alat dari jarak jauh, dan tidak memiliki catatan riwayat penggunaan.

### Tujuan & Ruang Lingkup Sistem
- **Kontrol Terotorisasi:** Setiap proses pengeringan (baik dari tombol fisik maupun dari web) harus melewati persetujuan Cloud Backend dan memiliki `session_id` unik (UUID).
- **Mode Pengeringan Dua Tingkat:** Target suhu pemanas dapat diatur pada **45 °C** atau **50 °C**.
- **Deteksi Kering Otomatis:** Sesi otomatis selesai apabila kelembapan relatif ruang sepatu berada pada $\text{RH} \le 25\%$ secara terus-menerus selama **3 menit** (`DRY_HOLD_MS = 180.000 ms`), dengan batas maksimal sesi **3 jam** (`SESSION_MAX_MS = 10.800.000 ms`). *(Target $\text{RH} \le 25\%$ masih memerlukan validasi fisik terhadap karakteristik sensor DHT11 dan ketercapaian kelembapan ruang.)*
- **Sanitasi UV-C Terkontrol:** Lampu UV-C dapat dinyalakan/dimatikan secara manual melalui dashboard **hanya selama status `DRYING`** dengan batas nyala maksimal **30 menit** (`UV_MAX_MS = 1.800.000 ms`).
- **Di Luar Ruang Lingkup Saat Ini:** Tidak menggunakan Blynk, tidak ada aplikasi mobile native (web bersifat responsif), dan belum ada kontrol kecepatan kipas PWM (kipas dikendalikan relay ON/OFF).

---

## 3. Arsitektur Sistem & Tanggung Jawab Tiap Komponen

```text
[Perangkat Fisik ESP32] ──(MQTT over TLS :8883)──> [EMQX Cloud Broker] <──(MQTT over TLS :8883)── [Backend Node.js/Express]
[Simulator Virtual]     ──(MQTT over TLS :8883)──┘                                                       │         ▲
                                                                                                         ▼         │ (REST API + JWT
                                                                                                    [MariaDB]      │  Polling tiap 5 dtk)
                                                                                                             [Frontend React]
```

| Komponen | Lokasi Utama di Repo | Tanggung Jawab Utama |
|---|---|---|
| **Firmware ESP32** | `firmware/esp32/sepatu_dryer/sepatu_dryer.ino` | Membaca DS18B20 & DHT11, mengirim telemetri, memproses tombol fisik menjadi MQTT `request`, mengeksekusi MQTT `command` (dengan validasi & ACK), mengendalikan relay heater/fan/UV-C, menjalankan proteksi keselamatan lokal. |
| **Broker MQTT** | EMQX Cloud (eksternal, konfigurasi via env & `ca_cert.h`) | Perantara pesan publish/subscribe terenkripsi TLS pada port `8883` antara perangkat (`shoe-dryer-01` / simulator) dan backend. |
| **Backend Server** | `backend/src/server.js`, `backend/src/` | Memvalidasi pesan MQTT masuk, mengambil keputusan otorisasi `request`, menerbitkan `command` & memantau timeout ACK (15 dtk), mengelola siklus sesi di MariaDB, serta melayani REST API berproteksi JWT. |
| **Database** | `database/migrations/001..005.sql` | Menyimpan akun pengguna (`users`), daftar alat (`devices`), sesi pengeringan (`drying_sessions`), antrean otorisasi mulai (`pending_session_starts`), log sensor (`telemetry_logs`), dan log aktivitas (`device_events`). |
| **Frontend Web** | `frontend/src/` | Menyediakan halaman Login, Dashboard (metrik live, grafik Recharts, kontrol mode/UV/sesi, status aktuator, aktivitas), Riwayat Sesi + ekspor CSV, dan Pemilihan Perangkat. |
| **Virtual Simulator** | `simulator/virtualShoeDryer.js` | Meniru perilaku fisik ESP32 (`shoe-dryer-sim-01`) termasuk fisika suhu/kelembapan, state machine, validasi command, dan proteksi safety latch untuk pengujian tanpa perangkat keras. |

---

## 4. Peran Detail Masing-Masing Bagian

### A. ESP32 Firmware (`sepatu_dryer.ino`)
- Menggunakan `WiFiClientSecure` dengan Root CA `DigiCert Global Root G2` (`ca_cert.h`) dan library `PubSubClient` (buffer `1024` byte).
- Melakukan sinkronisasi waktu UTC via NTP (`pool.ntp.org` dan `time.google.com`) di `handleNetwork()`; tanpa waktu yang tersinkronisasi (`isTimeSynced()`), ESP32 menolak mengirim request, telemetri, maupun mengeksekusi command karena validasi `issued_at`/`expires_at` berbasis UTC.
- Tidak pernah menyalakan pemanas langsung dari tombol lokal: tombol fisik hanya mengirim `request` ke Cloud, lalu menunggu balasan `command` resmi.

### B. Backend Node.js & Layanan MQTT (`backend/src/`)
Saat `server.js` berjalan, sistem melakukan urutan startup penting:
1. Mendaftarkan handler MQTT internal melalui EventEmitter `mqttEvents`: `registerTelemetryHandler()`, `registerDeviceStateHandler()`, `registerTelemetryLogHandler()`, `registerEventHandler()`, `registerAckHandler()`, `registerRequestHandler()`, `registerRequestDecisionHandler()`.
2. Menjalankan `initSessionService()` (dengan retry hingga 5 kali jika MariaDB belum siap): memulihkan `pending_session_starts` yang belum kedaluwarsa dan menandai sesi `berjalan` lama di database akibat restart backend (`recoveredFromRestart`).
3. Mendaftarkan `registerTelemetryLifecycleHandler()` dan menghubungkan klien MQTT (`connectMQTT()`).

> **Catatan Arsitektur Penting:** Walaupun `frontend/package.json` mencantumkan `socket.io-client` dan `frontend/vite.config.ts` memiliki proxy `/socket.io`, **backend saat ini tidak menggunakan Socket.IO**. Seluruh pembaruan data live di dashboard menggunakan **HTTP Polling** berkala setiap 5 detik.

### C. Database MariaDB (`database/`)
Skema database dibangun oleh 5 file migrasi SQL (`001` hingga `005`) dengan total 6 tabel utama (`users`, `devices`, `drying_sessions`, `telemetry_logs`, `pending_session_starts`, `device_events`).

### D. Frontend React (`frontend/src/`)
- Menggunakan `AuthProvider.tsx` untuk mengelola token JWT di `localStorage`. Hanya pengguna dengan `role = 'admin'` yang diizinkan login (`authRoutes.js`).
- Memiliki **Mode Demo** (`frontend/src/services/demo.ts`) ketika variabel build `VITE_DEMO` aktif; pada mode produksi/normal, seluruh pemanggilan diarahkan ke `/api/*` melalui `frontend/src/services/api.ts`.

### E. Simulator (`simulator/virtualShoeDryer.js`)
- Berjalan sebagai container terpisah (`iot-shoedryer-simulator` di `docker-compose.yml`) dengan `DEVICE_ID = shoe-dryer-sim-01` dan `MQTT_CLIENT_ID = simulator-esp32-shoe-dryer-sim-01`.
- Memiliki proteksi keras (`throw Error`) jika dikonfigurasi memakai ID perangkat fisik `"shoe-dryer-01"` agar tidak pernah mengganggu alat fisik di broker yang sama.

---

## 5. Alur Data Telemetri (ESP32 $\rightarrow$ Database & Dashboard)

1. **Pembacaan Sensor (`sensorTick()`, `sepatu_dryer.ino`):** Setiap `2000 ms`, ESP32 membaca suhu pemanas (DS18B20) dan suhu/kelembapan ruang (DHT11).
2. **Publikasi MQTT (`sendTelemetry()`, `sepatu_dryer.ino`):** Setiap `5000 ms` (atau segera saat event transisi state seperti `start_drying`, `stop_drying`, `finishSession`, `enterFault`, `set_uv`, atau UV timeout 30 menit), ESP32 memublikasikan JSON schema v1 ke `shoe-dryer/v1/{device_id}/telemetry`.
3. **Validasi Schema (`validateTelemetry()`, `telemetryHandler.js`):** Backend memeriksa `schema_version === 1`, kecocokan `device_id` topik vs payload, keabsahan `measured_at`, tipe angka finite atau `null` pada ketiga sensor, tipe boolean pada keempat aktuator, objek `state`, serta `session_id`. Jika lolos, backend memancarkan event `telemetry_processed`.
4. **Distribusi Event `telemetry_processed` secara Paralel di Backend:**
   - **Snapshot Live Memori (`deviceStateHandler.js` $\rightarrow$ `deviceState.js`):** Menyimpan snapshot terbaru di `Map` (menolak telemetri yang `measured_at`-nya lebih lama dari snapshot terakhir) lalu memancarkan `device_state_updated`.
   - **Siklus Hidup Sesi (`sessionService.js`):** Memeriksa `state.system` (`DRYING`, `DONE`, `ERROR_SENSOR`, `OVERHEAT`, `IDLE`) untuk membuat baris sesi baru di `drying_sessions` saat telemetri `DRYING` pertama datang, atau memfinalisasi sesi saat `DONE`/`ERROR_SENSOR`/`OVERHEAT`.
   - **Persisten Log Sensor (`telemetryLogService.js`):** Memasukkan data ke antrean per perangkat (maksimal 100 item/device) untuk `INSERT` ke tabel `telemetry_logs`. Duplikasi pesan QoS 1 dicegah melalui cache memori 10 menit dan *unique constraint* `(device_id, message_id)` di MariaDB.
   - **Aktivitas Perangkat (`eventService.js`):** Mendeteksi transisi status perangkat (misal mulai sesi, putus/sambung, selesai, fault) dan mencatatnya ke tabel `device_events`.
5. **Konsumsi oleh Frontend (`useLive.ts`):** Hook `useLive` memanggil `GET /api/devices/:id/live` dan `GET /api/devices/:id/events` setiap **5000 ms**. Endpoint `/live` memetakan snapshot memori lewat `liveMapper.js` (`online = true` bila `received_at` berusia $\le 10$ detik).

---

## 6. Alur Command & Acknowledgement

Terdapat dua jalur asal perintah: **dari Dashboard Web** dan **dari Tombol Fisik ESP32**.

### Jalur 1: Perintah dari Dashboard Web
1. Admin menekan tombol di `Dashboard.tsx` (misalnya *Mulai sesi*, *Hentikan sesi*, ubah *Mode suhu*, atau toggle *Lampu UV-C*), yang memanggil `runCommand()` ke REST API (`POST /api/devices/:id/restart`, `/stop`, `/mode`, atau `/uv`).
2. `deviceRoutes.js` memeriksa otentikasi admin (`requireAdmin`), eksistensi perangkat, kesegaran telemetri ($\le 10$ detik), dan kelayakan state (misalnya `restart` ditolak bila `DRYING`/fault/in-flight; `uv: true` ditolak bila bukan `DRYING`).
3. Untuk `restart` (mulai sesi), backend membuat `session_uuid` baru via `randomUUID()`, menyimpannya ke `pending_session_starts`, lalu memanggil `commandService.sendStartCommand()`.
4. `commandService.js` membuat objek command (`command_id`, `issued_at`, `expires_at` = +15 detik), mencatat status `"pending"` di memori, memasang timer timeout 15 detik, dan memublikasikan JSON ke topik `shoe-dryer/v1/{device_id}/command` (QoS 1). API mengembalikan **HTTP 202 Accepted** (bukan jaminan aktuator sudah menyala, melainkan perintah sudah masuk antrean MQTT).
5. **Eksekusi di ESP32 (`handleMqttMessage()`, `sepatu_dryer.ino`):**
   - Memeriksa topik, ukuran payload ($< 1024$ byte), `command_id`, dan **cache deduplikasi 8 entri** (`findCachedAck()`). Jika duplikat, ACK lama dikirim ulang tanpa mengeksekusi ulang perintah.
   - Memvalidasi NTP sync (`isTimeSynced()`), `schema_version == 1`, `device_id`, `issued_at` (toleransi selisih masa depan maks. 5 detik), dan `expires_at` (`nowTime <= expiryTime`).
   - Mengeksekusi validasi spesifik perintah (`start_drying`, `stop_drying`, `set_mode`, atau `set_uv`).
   - Mengirim balasan ke topik `shoe-dryer/v1/{device_id}/ack` berstatus `applied`, `rejected`, atau `failed`, lalu segera memicu `sendTelemetry()` (pada `start_drying`, `stop_drying`, `set_uv`).
6. **Pemrosesan ACK di Backend (`ackHandler.js` & `requestDecisionHandler.js`):**
   - `ackHandler.js` memvalidasi `command_id`, `device_id`, dan `session_id`, lalu mengubah status command di `commandService.js` (dan membatalkan timer timeout).
   - Jika command `start_drying` dibalas `rejected`, `requestDecisionHandler.js` langsung melepaskan `inFlightStarts` guard dan menghapus baris di `pending_session_starts`. Jika `timeout` atau `failed`, guard ditandai `uncertain` hingga telemetri berikutnya memastikan apakah ESP32 jadi `DRYING` atau tetap `IDLE`.

### Jalur 2: Perintah dari Tombol Fisik ESP32
1. Penekanan tombol `PIN_BTN_MODE` (GPIO 32) atau `PIN_BTN_RESET` (GPIO 18) pada kondisi valid memanggil `sendButtonRequest()` atau `sendStopRequest()` (dengan anti-spam cooldown 2 detik untuk tombol MODE).
2. ESP32 memublikasikan payload ke topik `shoe-dryer/v1/{device_id}/request` dengan `data.source = "physical_button"`.
3. `requestHandler.js` memvalidasi usia request ($\le 30$ detik), deduplikasi 10 menit, dan memancarkan `request_processed` (juga membalas ke topik `/response`, meski firmware tidak men-subscribe `/response`).
4. `requestDecisionHandler.js` menilai kelayakan (`start_drying`, `stop_drying`, atau `set_mode`). Jika disetujui, backend mengatribusikan sesi ke akun sistem (`device-system@shoedryer.id`) dan memicu `sendStartCommand` / `sendStopCommand` / `sendModeCommand` ke topik `/command` seperti Jalur 1.

---

## 7. Siklus Hidup Sesi Pengeringan

```text
Pending Start ──(Command start_drying + Telemetri DRYING)──> Berjalan ('berjalan')
                                                                  │
          ┌───────────────────────┬───────────────────────────────┼───────────────────────┐
          ▼                       ▼                               ▼                       ▼
   RH <= 25% (3 mnt)       Batas 3 Jam                    Stop Manual (Web/Btn)    Fault / MQTT Putus
     (Telemetri DONE)     (Telemetri DONE)                   (Telemetri DONE)     (ERROR_SENSOR / OVERHEAT / DONE)
          │                       │                               │                       │
          ▼                       ▼                               ▼                       ▼
  selesai (selesai_normal)  selesai (selesai_normal)    dibatalkan (stop_manual)   dibatalkan (sensor_fault / overheat / unknown*)
```
*\*Lihat Bagian 13 mengenai catatan khusus bug flag `mqttDisconnectDetected` pada pembatalan akibat putus MQTT.*

### Penjelasan Detail Tiap Tahap
1. **Mulai Sesi:** Backend mendaftarkan `pending_session_starts` dengan masa berlaku 30 detik (`PENDING_EXPIRY_MS`). Rekaman resmi di tabel `drying_sessions` dengan status `'berjalan'` **baru dibuat** ketika telemetri pertama dengan `state.system === "DRYING"` dan `session_id` yang cocok benar-benar diterima oleh `sessionService.handleDryingTelemetry()`. Telemetri yang tiba lebih dulu di-backfill `session_id`-nya dalam transaksi database atomik.
2. **Perubahan Mode Suhu (45 °C $\leftrightarrow$ 50 °C):**
   - Melalui Web: Memanggil `POST /api/devices/:id/mode`, mengirim command `set_mode`, dan memperbarui `deviceControlState.desiredMode`.
   - Melalui Tombol Fisik saat `DRYING`: Mengirim request `set_mode` ke backend, lalu backend mengirim balik command `set_mode` ke ESP32. `targetC` di ESP32 diperbarui tanpa mereset sesi maupun `mqttSafetyLatch`.
3. **Selesai Normal:**
   - Otomatis kering: `rh <= 25.0` bertahan selama `180.000 ms` (3 menit) $\rightarrow$ firmware memanggil `finishSession(true)` $\rightarrow$ `state = DONE`, kipas cooldown 60 detik, bunyi 3x beep, telemetri `DONE` dikirim segera. Backend mengecek `currentHum <= 25` dan menandai `'selesai'` (`alasan_akhir = 'selesai_normal'`).
   - Batas waktu 3 jam (`SESSION_MAX_MS`): firmware memanggil `finishSession(false)` (5x beep). Backend mengecek `durationSec >= 10800` dan menandai `'selesai'` (`selesai_normal`).
4. **Pembatalan Manual:** Dari tombol fisik Stop/Reset saat `DRYING` atau tombol *Hentikan Sesi* di dashboard. Backend menandai `stoppingReason = "stop_manual"` lalu mengirim command `stop_drying`.
5. **Fault Lokal:** Jika sensor gagal 5 kali berturut-turut atau suhu pemanas $\ge \text{target} + 3^\circ\text{C}$, ESP32 masuk ke `ERROR_SENSOR` atau `OVERHEAT`, dan backend menutup sesi sebagai `'dibatalkan'` (`sensor_fault` atau `overheat`).
6. **Putus Koneksi / Restart:**
   - Jika MQTT putus saat `DRYING` di ESP32, `abortSessionCloudDisconnect()` langsung mematikan pemanas & UV-C, menjalankan cooldown kipas, menyetel `mqttSafetyLatch = true`, dan berpindah ke `DONE` dengan mempertahankan `currentSessionId` untuk rekonsiliasi saat tersambung kembali.
   - Jika backend restart di tengah sesi `berjalan`, `initSessionService()` menandai sesi dengan `recoveredFromRestart = true`.

---

## 8. Penjelasan Sensor dan Aktuator

| Komponen | Pin ESP32 | Fungsi & Perilaku Aktual di Kode |
|---|---|---|
| **Sensor DS18B20** | GPIO 5 (`PIN_DS18B20`) | Mengukur suhu elemen pemanas (`heater_temperature`, `tempC`) dengan resolusi 10-bit. Nilai dianggap tidak valid bila `DEVICE_DISCONNECTED_C` (-127), `85.0` (nilai reset DS18B20), atau di luar rentang `(-40, 120)` °C. |
| **Sensor DHT11** | GPIO 4 (`PIN_DHT`) | Mengukur suhu ruang (`temperature`, `tempDht`) dan kelembapan relatif (`humidity`, `rh`). Nilai dianggap tidak valid bila `NaN`/`Inf` atau RH di luar `[0, 100]`%. |
| **Relay Heater (Nikrom)** | GPIO 26 (`PIN_HEATER`) | Aktif LOW (`RELAY_ACTIVE_HIGH = false`, dikendalikan open-drain: ON = `OUTPUT LOW`, OFF = `INPUT` floating). Menggunakan kontrol histeresis: menyala bila `tempC <= targetC - 2.0`, mati bila `tempC >= targetC`. |
| **Relay Kipas (Fan)** | GPIO 27 (`PIN_FAN`) | Aktif LOW (open-drain). Selalu ON selama `DRYING` dan tetap menyala **60 detik (`COOLDOWN_MS`)** setelah sesi selesai (`DONE`) maupun saat terjadi fault (`ERROR_SENSOR`/`OVERHEAT`) untuk pendinginan termal. |
| **Relay Lampu UV-C** | GPIO 25 (`PIN_UV`) | Aktif LOW (open-drain). **Tidak otomatis ON** saat sesi dimulai. Hanya bisa dinyalakan/dimatikan secara manual melalui perintah `set_uv` dari dashboard saat `state == DRYING`, dengan batas waktu nyala maksimal **30 menit** (`UV_MAX_MS`). Timer memakai *rising-edge* (`on && !uvOn`) sehingga perintah ON berulang tidak mereset batas 30 menit. |
| **LED Status** | GPIO 13 (`PIN_LED`) | Mati saat `IDLE`, menyala terus saat `DRYING`, berkedip lambat (800 ms) saat `DONE`, berkedip cepat (150 ms) saat `ERROR_SENSOR`/`OVERHEAT`. |
| **Buzzer** | GPIO 14 (`PIN_BUZZER`) | Non-blocking: 1x beep (mulai/reset), 2x beep (tombol ditolak), 3x beep (selesai kering/start ditolak sensor tak sehat), 4x beep (putus MQTT), 5x beep (batas 3 jam habis atau fault). |
| **Tombol MODE** | GPIO 32 (`PIN_BTN_MODE`) | `INPUT_PULLUP` (aktif LOW, debounce 50 ms). Saat `IDLE`: mengirim request `start_drying` (bergantian 45/50 °C untuk request berikutnya). Saat `DRYING`: mengirim request `set_mode` untuk men-toggle target 45 $\leftrightarrow$ 50 °C. |
| **Tombol STOP/RESET** | GPIO 18 (`PIN_BTN_RESET`) | `INPUT_PULLUP` (aktif LOW). Saat `DRYING`: mengirim `stop_drying` & menjalankan `finishSession(false)`. Saat pasca-cooldown (`!fanOn && fanOffAt == 0`): memanggil `resetAll()` untuk mereset counter fault dan kembali ke `IDLE`. Ditolak selama kipas cooldown masih menyala. |

---

## 9. Safety Interlock & Perilaku saat Koneksi Cloud Terputus

Keselamatan perangkat keras dikunci berlapis di dalam firmware (`applyOutputs()`, `sensorTick()`, `startDrying()`, `handleNetwork()`, `handleMqtt()`):

1. **Interlock Output (`applyOutputs()`, `sepatu_dryer.ino#L236-L251`):**
   - Kondisi aktual relay heater: `h = heaterOn && fanOn && (state == DRYING) && wifiOk && mqttOk && !mqttSafetyLatch`
   - Kondisi aktual relay UV-C: `actualUv = uvOn && (state == DRYING) && wifiOk && mqttOk`
   - **Artinya:** Pemanas tidak akan pernah menyala tanpa kipas, di luar status `DRYING`, saat Wi-Fi putus, saat MQTT putus, atau saat `mqttSafetyLatch` aktif.
2. **Validasi Kesehatan Sensor Pra-Start (`isSensorHealthy()`):**
   - `startDrying()` ([L309](../firmware/esp32/sepatu_dryer/sepatu_dryer.ino#L309)) dan `handleCommand("start_drying")` ([L1252](../firmware/esp32/sepatu_dryer/sepatu_dryer.ino#L1252)) menolak menyalakan pemanas jika salah satu sensor menghasilkan `NaN`/nilai tidak valid atau counter kegagalan mencapai `SENSOR_FAIL_MAX` (5).
3. **Proteksi Overheat & Kegagalan Sensor Berjalan:**
   - Saat `DRYING`, 5 kali kegagalan baca berturut-turut pada DS18B20 atau DHT11 memicu `enterFault(ERROR_SENSOR)`.
   - Suhu pemanas $\ge \text{targetC} + 3.0^\circ\text{C}$ memicu `enterFault(OVERHEAT)`.
   - Kedua fault bersifat **latched** (terkunci) — tidak otomatis kembali ke `IDLE` walau sensor/suhu kembali normal; harus direset manual dengan tombol RESET setelah cooldown 60 detik selesai (atau reboot perangkat).
4. **Perilaku saat Putus Wi-Fi / MQTT (`handleNetwork()` & `handleMqtt()`):**
   - Jika Wi-Fi terputus: `mqttClient.disconnect()` dan heater langsung dimatikan (`L805-L814`).
   - Jika MQTT terputus saat `DRYING`: `abortSessionCloudDisconnect()` (`L333`) membatalkan sesi ke `DONE`, menyetel `mqttSafetyLatch = true`, mematikan heater & UV-C, serta menyalakan kipas cooldown 60 detik.
   - **Anti-Auto-Resume:** Saat MQTT berhasil reconnect, `mqttSafetyLatch` tetap aktif (`L846-L848`). Pemanas tidak akan menyala kembali secara otomatis sampai ada command `start_drying` baru yang terotorisasi dari Cloud (`L1271`).

---

## 10. State Machine & Transisi Status

Firmware memiliki 5 state utama pada `enum State`: `IDLE`, `DRYING`, `DONE`, `ERROR_SENSOR`, `OVERHEAT`.

| State Asal | Kondisi / Pemicu Transisi | State Tujuan | Aksi Utama pada Transisi |
|---|---|---|---|
| *(Boot)* | `setup()` selesai | `IDLE` | Seluruh relay dipastikan OFF (`relayWrite(..., false)`). |
| `IDLE` / `DONE` | Command `start_drying` valid & sensor sehat | `DRYING` | Buka `mqttSafetyLatch`, set `targetC`, `fanOn = true`, `heaterOn` sesuai suhu, UV tetap OFF, kirim ACK `applied` + telemetri segera. |
| `DRYING` | $\text{RH} \le 25\%$ selama 3 menit | `DONE` | `finishSession(true)`: `heaterOn = false`, UV OFF, `fanOn = true` (cooldown 60s), 3x beep, kirim telemetri `DONE`. |
| `DRYING` | Durasi $\ge 3$ jam / Tombol Stop / Command `stop_drying` | `DONE` | `finishSession(false)`: `heaterOn = false`, UV OFF, `fanOn = true` (cooldown 60s), 5x beep, kirim telemetri `DONE`. |
| `DRYING` | Koneksi Wi-Fi atau MQTT terputus | `DONE` | `abortSessionCloudDisconnect()`: `mqttSafetyLatch = true`, heater & UV OFF, kipas cooldown 60s, pertahankan `currentSessionId`, 4x beep. |
| `DRYING` | `dsFail >= 5` atau `dhtFail >= 5` | `ERROR_SENSOR` | `enterFault(ERROR_SENSOR)`: heater & UV OFF, kipas darurat 60s, 5x beep, kirim telemetri fault. |
| `DRYING` | `tempC >= targetC + 3.0` | `OVERHEAT` | `enterFault(OVERHEAT)`: heater & UV OFF, kipas darurat 60s, 5x beep, kirim telemetri fault. |
| `DONE` | Cooldown 60s selesai **DAN** (`terminalTelemetrySent` atau `currentSessionId` kosong) | `IDLE` | `goIdle()`: `fanOn = false`, bersihkan `currentSessionId`, reset `idleSelectedTarget = 45`. |
| `ERROR_SENSOR` / `OVERHEAT` | Tombol RESET (GPIO 18) ditekan **setelah** cooldown 60s selesai | `IDLE` | `resetAll()` $\rightarrow$ reset `dsFail = 0`, `dhtFail = 0`, panggil `goIdle()`. |

---

## 11. Struktur Data, Endpoint API, dan MQTT Topic

### A. Struktur Tabel Database (MariaDB)

| Tabel | Migrasi Sumber | Kolom Kunci & Kegunaan |
|---|---|---|
| `users` | `001`, `002` | `id`, `email` (UNIQUE), `password_hash`, `nama`, `role` (`'admin'` atau `'device_system'`). |
| `devices` | `001` | `id` (VARCHAR 64 PK, mis. `'shoe-dryer-01'`, `'shoe-dryer-sim-01'`), `nama`, `created_at`. |
| `drying_sessions` | `001`, `003`, `004` | `id` (PK), `id_pengguna` (FK `users`), `device_id` (FK `devices`), `session_uuid` (UNIQUE), `suhu_target`, `status_akhir` (`'berjalan'`, `'selesai'`, `'dibatalkan'`), `alasan_akhir` (`'selesai_normal'`, `'stop_manual'`, `'sensor_fault'`, `'overheat'`, `'mqtt_disconnect'`, `'backend_restart'`, `'unknown'`), `mulai`, `selesai`, `kelembapan_awal`, `kelembapan_akhir`, `sempat_terputus`, `durasi_detik`. |
| `telemetry_logs` | `001`, `003` | `id`, `device_id`, `message_id`, `session_id` (FK `drying_sessions`), `session_uuid`, `waktu`, `suhu_ruang`, `kelembapan`, `suhu_pemanas`. Memiliki unique key `(device_id, message_id)`. |
| `pending_session_starts` | `004` | `session_uuid` (PK), `device_id`, `id_pengguna`, `suhu_target`, `source` (`'web'` / `'physical_button'`), `requested_at`, `expires_at`. |
| `device_events` | `005` | `id`, `device_id`, `event_key` (unique per `device_id`), `session_uuid`, `jenis` (`'mulai'`, `'pemanas'`, `'selesai'`, `'putus'`, `'sambung'`, `'restart'`), `teks`, `waktu`. |

### B. Endpoint REST API Backend

Seluruh endpoint `/api/devices/*` wajib menyertakan header `Authorization: Bearer <JWT>`. Endpoint aksi kontrol (`POST`) juga wajib memiliki `role === 'admin'`.

| Method & Path | Sumber Kode | Deskripsi & Respons |
|---|---|---|
| `GET /`, `GET /health`, `GET /health/database` | `server.js` | Status layanan backend & pengecekan koneksi MariaDB (`SELECT 1`). |
| `POST /api/auth/login` | `authRoutes.js` | Autentikasi email + password (`bcrypt`), khusus `role = 'admin'`, mengembalikan JWT (berlaku 24 jam) & info user. |
| `GET /api/auth/me` | `authRoutes.js` | Mengembalikan profil `{ id, email, nama }` dari token JWT aktif. |
| `GET /api/devices` | `deviceRoutes.js` | Daftar perangkat di tabel `devices` beserta status `online` ($\le 10$ detik). |
| `GET /api/devices/:id/live` | `deviceRoutes.js` | Snapshot live (suhu, kelembapan, aktuator, `desiredMode`, `sesi` bila `DRYING`) dari `liveMapper.js`. |
| `POST /api/devices/:id/restart` | `deviceRoutes.js` | Memulai sesi baru dengan `{ suhu: 45 \| 50 }`. Mengembalikan HTTP `202` jika command `start_drying` terkirim ke MQTT. |
| `POST /api/devices/:id/stop` | `deviceRoutes.js` | Menghentikan sesi `DRYING` aktif melalui command `stop_drying` (HTTP `202`). |
| `POST /api/devices/:id/mode` | `deviceRoutes.js` | Mengubah target suhu `{ suhu: 45 \| 50 }` melalui command `set_mode` (HTTP `202`). |
| `POST /api/devices/:id/uv` | `deviceRoutes.js` | Mengatur lampu UV-C `{ enabled: boolean }` melalui command `set_uv`; `enabled: true` hanya diizinkan saat `DRYING` (HTTP `202`). |
| `GET /api/devices/:id/sessions` | `deviceRoutes.js` | Riwayat sesi terpaginasi (`?page=1&limit=8&status=berjalan\|selesai\|dibatalkan`). |
| `GET /api/devices/:id/sessions.csv` | `deviceRoutes.js` | Ekspor riwayat sesi ke file CSV RFC 4180 (maks. 5000 baris). |
| `GET /api/devices/:id/sessions/:sid/log` | `deviceRoutes.js` | Log telemetri historis (`waktu`, `suhu_ruang`, `kelembapan`, `suhu_pemanas`) berdasarkan `id` integer atau `session_uuid`. |
| `GET /api/devices/:id/events` | `deviceRoutes.js` | Daftar aktivitas terbaru perangkat (`?limit=20`, maks. 100). |

### C. Topik & Kontrak Pesan MQTT (`schema_version: 1`)

| Topik | Arah & QoS Aktual | Kegunaan |
|---|---|---|
| `shoe-dryer/v1/{device_id}/telemetry` | ESP32/Sim $\rightarrow$ Backend (ESP32: QoS 0 via `PubSubClient`, Sim: QoS 1) | Payload sensor (`temperature`, `humidity`, `heater_temperature`), aktuator (`heater`, `fan`, `uv`, `buzzer`), state (`system`, `temperature_target`), dan `session_id`. |
| `shoe-dryer/v1/{device_id}/request` | ESP32 $\rightarrow$ Backend (ESP32: QoS 0) | Permintaan dari tombol fisik (`start_drying`, `stop_drying`, `set_mode`) dengan `data.source: "physical_button"`. |
| `shoe-dryer/v1/{device_id}/command` | Backend $\rightarrow$ ESP32/Sim (Publish QoS 1, Subscribe QoS 1) | Perintah terotorisasi (`start_drying`, `stop_drying`, `set_mode`, `set_uv`) dengan `command_id`, `issued_at`, `expires_at` (+15s), `session_id`. |
| `shoe-dryer/v1/{device_id}/ack` | ESP32/Sim $\rightarrow$ Backend (ESP32: QoS 0, Sim: QoS 1) | Status eksekusi command (`received`, `applied`, `rejected`, `failed`) dan `error` bila ditolak/gagal. |
| `shoe-dryer/v1/{device_id}/response` | Backend $\rightarrow$ *(di-publish QoS 1)* | Respons validasi `request` (`accepted`, `rejected`, `expired`, `duplicate`). Saat ini firmware ESP32 **belum men-subscribe** topik ini. |
| `shoe-dryer/v1/+/event` | Backend Subscribe (QoS 1) | Disiapkan oleh `mqttClient.js` untuk wildcard event; saat ini belum ada publisher ke topik ini (event dibuat di `eventService.js`). |

---

## 12. Cara Menjalankan & Menguji Sistem

1. **Lingkungan Backend, Database, & Simulator:** Gunakan `docker compose up -d --build` setelah melengkapi `.env` sesuai `docker-compose.yml`, terapkan file `database/migrations/001..005.sql`, lalu jalankan script seed `database/seeds/001_seed_initial_data.js` dan `002_seed_simulator_device.js`.
2. **Pengujian Software Otomatis (Sudah Tersedia & Dapat Dijalankan Tanpa Alat Fisik):**
   - `node backend/tests/telemetryPersistence.test.js` (uji antrean, validasi, deduplikasi log telemetri).
   - `node backend/tests/sessionLifecycle.test.js` (uji siklus mulai, out-of-order, finish, fault, restart recovery dengan mock DB).
   - `node backend/tests/historyApi.test.js` (uji endpoint sesi, CSV, log, dan events dengan mock DB).
   - `cd simulator && npm test` (uji state machine, histeresis, safety latch, dan validasi command simulator secara offline).
3. **Frontend Lokal:** Jalankan `cd frontend && npm install && npm run dev` (akses di `http://localhost:5173`).

---

## 13. Status Implementasi: Terverifikasi Kode vs Belum Selesai / Belum Diuji Fisik

### A. Sudah Terverifikasi di Kode (Software)
- Seluruh pipeline MQTT telemetry $\rightarrow$ validasi $\rightarrow$ `deviceState` $\rightarrow$ `drying_sessions` $\rightarrow$ `telemetry_logs` $\rightarrow$ `device_events` $\rightarrow$ REST API & Dashboard UI.
- Kontrol sesi (`restart`, `stop`, `mode`), proteksi in-flight start, dan deduplikasi command/telemetri.
- Kontrol manual UV-C (`POST /api/devices/:id/uv`, `sendUvCommand`, `set_uv` di firmware ESP32, dan tombol segmen UV-C di `Dashboard.tsx`).
- Seluruh safety interlock lokal di `sepatu_dryer.ino` (validasi sensor pra-start, fan-heater interlock, error counter, overheat, 3h limit, safety latch disconnect).

### B. Baru Diuji Secara Software / Belum Tervalidasi Penuh pada Perangkat Fisik
- Pengujian otomatis pada `backend/tests/*.test.js` dan `simulator/virtualShoeDryer.js --test` menggunakan **mock database / simulasi offline**, bukan pengujian terhadap MariaDB atau ESP32 fisik secara end-to-end.
- Siklus pengeringan sepatu fisik penuh hingga kelembapan $\text{RH} \le 25\%$ selama 3 menit (termasuk validasi akurasi pembacaan **DHT11** di rentang rendah 20–25% dan ketercapaian RH aktual), stabilitas jangka panjang koneksi MQTT over TLS pada ESP32 selama relay beban AC beroperasi, dan kalibrasi termal kawat nikrom fisik **belum memiliki bukti pengujian fisik yang tercatat di repository**.

### C. Keterbatasan, Inkonsistensi, & Pekerjaan Belum Selesai
1. **Tidak Ada Socket.IO di Backend:** `frontend/package.json` dan `vite.config.ts` masih menyisakan referensi `socket.io-client`/`/socket.io`, padahal komunikasi aktual memakai HTTP polling 5 detik (`useLive.ts`).
2. **Simulator Belum Mendukung `set_uv`:** `simulator/virtualShoeDryer.js` masih menyalakan UV-C otomatis saat `start_drying` dan akan menolak command `set_uv` sebagai *unknown command type*.
3. **Sinkronisasi Mode Suhu (`Dashboard.tsx` & `requestDecisionHandler.js`):**
   - Tombol fisik MODE yang mengirim `set_mode` saat `DRYING` tidak memperbarui `deviceControlState.desiredMode` di backend, sedangkan `Dashboard.tsx` (`live.desiredMode ?? sesi?.suhuTarget ?? live.switchMode`) memprioritaskan `desiredMode` di atas telemetri sesi.
   - Saat `IDLE`, firmware mengirim `temperature_target: null` sehingga pilihan mode lokal saat `IDLE` tidak tampil di dashboard.
4. **Stabilitas & Diagnostik MQTT di Firmware ESP32:**
   - KeepAlive default `PubSubClient` masih 15 detik (berbeda dengan 60 detik di backend); `ds.requestTemperatures()` masih blocking (~188 ms tiap 2 dtk); reconnect tidak memiliki backoff dan belum mencatat `mqttClient.state()` saat putus maupun `tlsClient.lastError()` saat gagal `rc=-2`.
   - Sesi langsung dibatalkan saat deteksi putus MQTT pertama tanpa grace period singkat.
5. **Tracking Alasan `mqtt_disconnect` di Backend:** `sessionService.js` memeriksa `active.interrupted || active.mqttDisconnectDetected`, namun kedua properti tersebut belum diset di mana pun, sehingga abort akibat putus MQTT cenderung dicatat sebagai `unknown` (atau `selesai_normal` bila RH kebetulan $\le 25\%$).
6. **Infrastruktur Deployment Frontend:** Direktori `nginx/` hanya berisi `.gitkeep` dan layanan frontend belum didefinisikan di `docker-compose.yml`.

---

## 14. Glosarium Istilah Teknis

| Istilah | Penjelasan Sederhana |
|---|---|
| **Telemetry** | Data pembacaan sensor dan status perangkat yang dikirim secara berkala oleh ESP32 ke server cloud. |
| **Command & ACK** | *Command* adalah perintah resmi dari cloud ke ESP32; *ACK (Acknowledgement)* adalah pesan balasan dari ESP32 untuk memberi tahu apakah perintah berhasil diterapkan (`applied`) atau ditolak (`rejected`). |
| **MQTT over TLS** | Protokol komunikasi pesan ringan (*publish–subscribe*) yang terenkripsi SSL/TLS pada port 8883 agar aman di internet publik. |
| **QoS (Quality of Service)** | Tingkat jaminan pengiriman pesan MQTT. QoS 0 = kirim sekali tanpa konfirmasi broker; QoS 1 = dijamin sampai minimal sekali (*at least once*). |
| **Safety Interlock** | Aturan pengaman keras di dalam mikrokontroler yang mengunci aktuator (mis. pemanas tidak boleh menyala jika kipas mati atau sensor rusak), terlepas dari perintah cloud. |
| **Safety Latch** | Mekanisme "penguncian darurat" di ESP32 saat koneksi cloud terputus di tengah sesi; pemanas tetap terkunci mati meskipun koneksi pulih sampai ada perintah mulai baru yang sah. |
| **Histeresis** | Rentang jeda suhu untuk menyalakan/mematikan pemanas (`target - 2 °C` untuk ON, `>= target` untuk OFF) agar relay tidak berbunyi cetak-cetek terlalu cepat. |
| **Cooldown** | Masa pendinginan kipas selama 60 detik setelah pemanas dimatikan untuk membuang sisa panas dari elemen nikrom. |
| **Deduplikasi / Idempotent** | Mekanisme mencegah pesan/perintah yang terkirim dua kali (akibat jaringan/QoS 1) dieksekusi atau disimpan lebih dari sekali, menggunakan `message_id` / `command_id` / `event_key`. |
| **In-Flight Guard** | Penjaga sementara di backend agar tombol mulai tidak bisa memicu dua sesi ganda sebelum telemetri pertama dari ESP32 mengonfirmasi sesi sudah berjalan. |
| **Pending Start** | Catatan sementara di database (`pending_session_starts`) untuk menyimpan siapa pengguna dan target suhu yang diminta sebelum sesi resmi terbentuk di `drying_sessions`. |
| **Polling** | Teknik frontend meminta data terbaru ke server secara berulang pada interval waktu tetap (dalam proyek ini setiap 5 detik). |
