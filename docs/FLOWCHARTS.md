# Flowchart & Rancangan Presentasi: IoT Shoe Dryer

Dokumen ini berisi kumpulan diagram **Mermaid** yang mencerminkan perilaku **kode aktual** di repository serta rancangan struktur slide presentasi untuk keperluan pemaparan tim.

> **Navigasi Dokumen:**
> - Ringkasan & panduan memulai cepat: [../README.md](../README.md)
> - Penjelasan teknis lengkap: [PROJECT_OVERVIEW.md](./PROJECT_OVERVIEW.md)

---

## 1. Diagram Arsitektur Sistem

Diagram ini menggambarkan komponen aktual yang beroperasi dalam ekosistem IoT Shoe Dryer, termasuk jalur komunikasi MQTT over TLS (port 8883) dan REST API dengan HTTP Polling (setiap 5 detik).

```mermaid
flowchart LR
    subgraph EDGE["Perangkat Lapangan & Simulasi"]
        ESP["ESP32 Fisik\n(shoe-dryer-01)\nDS18B20 + DHT11 + Relay + Tombol"]
        SIM["Simulator Virtual\n(shoe-dryer-sim-01)\nNode.js Docker"]
    end

    subgraph CLOUD["Broker & Cloud Backend"]
        EMQX["EMQX Cloud Broker\nMQTT over TLS :8883"]
        BE["Backend Node.js + Express\n(mqttClient + Decision Engine + REST API)"]
        DB[("MariaDB 11.4\nusers, devices, drying_sessions,\ntelemetry_logs, device_events,\npending_session_starts")]
    end

    subgraph WEB["Antarmuka Pengguna"]
        FE["Frontend React + Vite\n(Dashboard, Riwayat, Perangkat)\nHTTP Polling tiap 5 dtk"]
    end

    ESP -- "Publish: telemetry, request, ack\nSubscribe: command" --> EMQX
    SIM -- "Publish: telemetry, ack\nSubscribe: command" --> EMQX
    EMQX -- "Subscribe: +/telemetry, +/request, +/ack\nPublish: command, response" --> BE
    BE <-- "SQL Query & Transaksi" --> DB
    FE <-- "REST API /api/* + Bearer JWT" --> BE
```

---

## 2. Flowchart Alur Telemetri (ESP32 ke Database & Dashboard)

Menjelaskan alur pembacaan sensor setiap 2 detik di ESP32, pengiriman telemetri setiap 5 detik ke broker MQTT, validasi di backend, hingga penyajian di Dashboard.

```mermaid
flowchart TD
    START(["Loop ESP32: tiap 2000 ms"]) --> READ["sensorTick()\nBaca DS18B20 (GPIO 5) & DHT11 (GPIO 4)"]
    READ --> CHECK_SENS{"Pembacaan sensor\nvalid?"}
    CHECK_SENS -- "Ya" --> RESET_CNT["Reset dsFail=0 / dhtFail=0\nUpdate tempC, tempDht, rh"]
    CHECK_SENS -- "Tidak" --> INC_CNT["Naikkan dsFail / dhtFail\nJika >= 5: nilai menjadi NAN"]

    RESET_CNT --> PUB_TIME{"Interval 5000 ms\natau event transisi?"}
    INC_CNT --> PUB_TIME

    PUB_TIME -- "Tidak" --> END_ESP(["Lanjut loop berikutnya"])
    PUB_TIME -- "Ya" --> NET_OK{"MQTT terhubung &\nNTP sync?"}
    NET_OK -- "Tidak" --> END_ESP
    NET_OK -- "Ya" --> PUB_TEL["Publish JSON schema v1 ke\nshoe-dryer/v1/device_id/telemetry"]

    PUB_TEL --> BE_VAL["Backend: telemetryHandler.js\nvalidateTelemetry()"]
    BE_VAL --> IS_VALID{"Payload valid?"}
    IS_VALID -- "Tidak" --> EMIT_INV["Emit telemetry_invalid\nLog peringatan & abaikan"]
    IS_VALID -- "Ya" --> EMIT_OK["Emit telemetry_processed"]

    EMIT_OK --> SNAP["deviceState.js\nSimpan snapshot memori terbaru\n(abaikan jika measured_at lebih lama)"]
    EMIT_OK --> SESS["sessionService.js\nBuat/update/finalisasi sesi\ndi drying_sessions"]
    EMIT_OK --> TLOG["telemetryLogService.js\nAntrekan & INSERT ke telemetry_logs\n(deduplikasi device_id + message_id)"]
    EMIT_OK --> EVLOG["eventService.js\nCatat perubahan state ke device_events"]

    SNAP --> POLL["Frontend: useLive.ts\nHTTP GET /api/devices/:id/live tiap 5 dtk"]
    EVLOG --> POLL_EV["Frontend: useLive.ts\nHTTP GET /api/devices/:id/events tiap 5 dtk"]
    POLL --> UI_UPD(["Dashboard.tsx perbarui angka, grafik, & aktuator"])
```

---

## 3. Flowchart Alur Command dari Dashboard ke ESP32

Menggambarkan proses pengiriman perintah (`restart`/start, `stop`, `mode`, `uv`) dari Web Dashboard hingga validasi, eksekusi, dan konfirmasi ACK dari ESP32.

```mermaid
flowchart TD
    UI(["Admin klik kontrol di Dashboard.tsx"]) --> API["POST /api/devices/:id/restart | stop | mode | uv"]
    API --> AUTH{"JWT valid &\nrole == admin?"}
    AUTH -- "Tidak" --> HTTP_401(["HTTP 401 / 403 Ditolak"])
    AUTH -- "Ya" --> FRESH{"Perangkat ada &\nonline <= 10 dtk?"}
    FRESH -- "Tidak" --> HTTP_409A(["HTTP 404 / 409 Offline"])
    FRESH -- "Ya" --> STATE_CHK{"State layak untuk\njenis perintah?"}
    STATE_CHK -- "Tidak" --> HTTP_409B(["HTTP 409 Konflik State"])
    STATE_CHK -- "Ya" --> PREP["Jika start: buat UUID sesi &\nsimpan pending_session_starts"]

    PREP --> PUB_CMD["commandService.js\nPublish ke /command (QoS 1)\nSet timer timeout 15 dtk"]
    PUB_CMD --> PUB_OK{"Publish MQTT\nberhasil?"}
    PUB_OK -- "Tidak" --> HTTP_503(["Batalkan pending start\nHTTP 503 Gagal"])
    PUB_OK -- "Ya" --> HTTP_202["HTTP 202 Accepted\nMenunggu konfirmasi perangkat"]

    PUB_CMD --> ESP_RX["ESP32: handleMqttMessage()"]
    ESP_RX --> DEDUP{"command_id ada\ndi cache ACK?"}
    DEDUP -- "Ya" --> RESEND_ACK["Kirim ulang ACK tersimpan\ntanpa eksekusi ulang"]
    DEDUP -- "Tidak" --> VALID_CMD{"NTP sync, device_id cocok,\nbelum kedaluwarsa, & payload valid?"}
    VALID_CMD -- "Tidak" --> ACK_REJ["Publish ACK 'rejected' ke /ack"]
    VALID_CMD -- "Ya" --> EXEC_CHK{"Lolos guard lokal?\n(sensor sehat, tidak fault,\nsession_id & state sesuai)"}
    EXEC_CHK -- "Tidak" --> ACK_REJ
    EXEC_CHK -- "Ya" --> APPLY["Eksekusi aksi\n(startDrying / finishSession /\nset targetC / setUV)"]
    APPLY --> ACK_APP["Publish ACK 'applied' ke /ack\n& segera kirim telemetri"]

    ACK_APP --> BE_ACK["Backend: ackHandler.js\nUpdate status command -> applied\nHentikan timer timeout"]
    ACK_REJ --> BE_REJ["Backend: requestDecisionHandler.js\nLepas inFlightStarts & hapus pending_session_starts"]
    BE_ACK --> RECONCILE(["Telemetri berikutnya mengonfirmasi\ndan melepas in-flight guard"])
```

---

## 4. Flowchart Siklus Sesi Pengeringan

Menjelaskan siklus lengkap sesi pengeringan mulai dari permintaan (Web atau Tombol Fisik), fase `DRYING` (kontrol histeresis & pemantauan kelembapan), hingga penyelesaian atau pembatalan.

```mermaid
flowchart TD
    IDLE_ST(["Perangkat dalam status IDLE / DONE"]) --> TRIG{"Sumber pemicu mulai?"}
    TRIG -- "Dashboard Web" --> WEB_START["POST /restart -> buat pending start\n& kirim command start_drying"]
    TRIG -- "Tombol MODE Fisik (GPIO 32)" --> BTN_REQ["ESP32 kirim MQTT /request\n(start_drying, source: physical_button)"]
    BTN_REQ --> CLOUD_DEC{"requestDecisionHandler.js\nPerangkat online, IDLE/DONE,\n& sensor finite?"}
    CLOUD_DEC -- "Ditolak" --> IDLE_ST
    CLOUD_DEC -- "Disetujui" --> WEB_START

    WEB_START --> ESP_START["ESP32 terima start_drying\nBuka mqttSafetyLatch, nyalakan Fan,\nstate = DRYING, UV tetap OFF"]
    ESP_START --> TEL_DRY["ESP32 kirim telemetri DRYING\nBackend buat row 'berjalan' di drying_sessions"]

    TEL_DRY --> LOOP_DRY["Siklus DRYING (tiap 2000 ms)"]
    LOOP_DRY --> HYST["Kontrol Histeresis Pemanas:\ntempC <= targetC - 2 -> heaterOn=true\ntempC >= targetC -> heaterOn=false"]
    HYST --> UV_CHK{"UV-C aktif &\ndurasi >= 30 mnt?"}
    UV_CHK -- "Ya" --> UV_OFF["Matikan UV-C otomatis\n& kirim telemetri"]
    UV_CHK -- "Tidak" --> HUM_CHK
    UV_OFF --> HUM_CHK

    HUM_CHK{"RH <= 25%\nselama 3 menit?"}
    HUM_CHK -- "Ya" --> FIN_DRY["finishSession(true)\nstate = DONE, Heater & UV OFF,\nFan cooldown 60s, 3x Beep"]
    HUM_CHK -- "Tidak" --> MAX_CHK{"Durasi sesi\n>= 3 jam?"}
    MAX_CHK -- "Ya" --> FIN_TIME["finishSession(false)\nstate = DONE, Fan cooldown 60s, 5x Beep"]
    MAX_CHK -- "Tidak" --> STOP_CHK{"Stop manual\n(Web / Tombol RESET)?"}
    STOP_CHK -- "Ya" --> FIN_TIME
    STOP_CHK -- "Tidak" --> LOOP_DRY

    FIN_DRY --> BE_END["Backend terima telemetri DONE\nFinalisasi drying_sessions:\nstatus='selesai' (bila RH<=25 / >=3jam)\natau 'dibatalkan' (stop_manual)"]
    FIN_TIME --> BE_END
    BE_END --> COOL_DONE{"Cooldown 60s selesai &\ntelemetri terminal terkirim?"}
    COOL_DONE -- "Ya" --> BACK_IDLE(["goIdle(): kembali ke IDLE"])
```

---

## 5. Flowchart Safety Interlock & Penanganan Fault (Termasuk MQTT Disconnect)

Diagram ini memisahkan jalur proteksi keselamatan perangkat keras saat kondisi abnormal terjadi selama `DRYING` maupun saat kegagalan jaringan.

```mermaid
flowchart TD
    RUN(["Sistem berjalan di loop() / sensorTick()"]) --> NET_CHK{"Wi-Fi terhubung?"}

    NET_CHK -- "Putus" --> WIFI_DROP["handleNetwork():\nPutuskan MQTT (disconnect)\n& matikan heater segera"]
    WIFI_DROP --> MQTT_CHK

    NET_CHK -- "Terhubung" --> MQTT_CHK{"MQTT terhubung?"}
    MQTT_CHK -- "Putus (sebelumnya aktif)" --> UV_FORCE_OFF["Matikan UV-C seketika"]
    UV_FORCE_OFF --> WAS_DRY{"Sedang status\nDRYING?"}
    WAS_DRY -- "Ya" --> ABORT_MQTT["abortSessionCloudDisconnect()\nmqttSafetyLatch = true\nstate = DONE, Heater OFF\nFan cooldown 60s, 4x Beep\nPertahankan currentSessionId"]
    WAS_DRY -- "Tidak" --> RECONN["Coba reconnect MQTT\nsetiap 5 dtk (bila NTP sync)"]
    ABORT_MQTT --> RECONN

    MQTT_CHK -- "Terhubung" --> SENS_RUN{"Sedang DRYING?"}
    SENS_RUN -- "Tidak" --> APPLY_SAFE["applyOutputs():\nHeater & UV terkunci OFF"]
    SENS_RUN -- "Ya" --> FAIL_CHK{"dsFail >= 5 atau\ndhtFail >= 5?"}

    FAIL_CHK -- "Ya" --> FAULT_SENS["enterFault(ERROR_SENSOR)\nstate = ERROR_SENSOR\nHeater & UV OFF, Fan darurat 60s, 5x Beep"]
    FAIL_CHK -- "Tidak" --> OV_CHK{"tempC >= targetC + 3.0?"}
    OV_CHK -- "Ya" --> FAULT_OV["enterFault(OVERHEAT)\nstate = OVERHEAT\nHeater & UV OFF, Fan darurat 60s, 5x Beep"]
    OV_CHK -- "Tidak" --> APPLY_DRV["applyOutputs() evaluasi interlock:\nHeater = heaterOn && fanOn && DRYING &&\nwifiOk && mqttOk && !mqttSafetyLatch\nUV = uvOn && DRYING && wifiOk && mqttOk"]

    FAULT_SENS --> LATCHED["State FAULT terkunci (latched)\nKipas mati setelah 60 dtk"]
    FAULT_OV --> LATCHED
    LATCHED --> BTN_RST{"Tombol RESET (GPIO 18)\nditekan pasca-cooldown?"}
    BTN_RST -- "Belum selesai cooldown" --> REJ_RST["Tolak reset (2x Beep)"]
    BTN_RST -- "Ya" --> DO_RST(["resetAll() -> goIdle()\nReset counter & kembali ke IDLE"])
```

---

## 6. State Diagram Status Perangkat (Firmware ESP32)

Menggambarkan 5 state resmi pada `enum State` di `sepatu_dryer.ino` beserta kondisi transisi antar-state.

```mermaid
stateDiagram-v2
    [*] --> IDLE : Boot & setup() selesai

    IDLE --> DRYING : Command start_drying valid &\nisSensorHealthy() == true

    DRYING --> DONE : RH <= 25% selama 3 mnt\n(finishSession true)
    DRYING --> DONE : Durasi >= 3 jam atau Stop manual\n(finishSession false)
    DRYING --> DONE : Koneksi Wi-Fi / MQTT terputus\n(abortSessionCloudDisconnect)

    DRYING --> ERROR_SENSOR : dsFail >= 5 atau dhtFail >= 5\n(enterFault ERROR_SENSOR)
    DRYING --> OVERHEAT : tempC >= targetC + 3.0 C\n(enterFault OVERHEAT)

    DONE --> DRYING : Command start_drying baru\n(bila terminalTelemetrySent == true &\n!mqttSafetyLatch / dibuka command)
    DONE --> IDLE : Cooldown kipas 60s selesai &\ntelemetri terminal terkirim (goIdle)

    ERROR_SENSOR --> IDLE : Tombol RESET (GPIO 18)\npasca cooldown 60s (resetAll)
    OVERHEAT --> IDLE : Tombol RESET (GPIO 18)\npasca cooldown 60s (resetAll)
```

---

## 7. Rancangan untuk Slide Presentasi (10 Slide)

Struktur berikut dirancang agar presentasi berdurasi 10–15 menit mengalir logis dari permasalahan, desain arsitektur, alur kerja teknis, aspek keselamatan, hingga status pengujian aktual.

| Slide | Judul Slide | Tujuan Slide | Poin Inti yang Dijelaskan | Visual / Diagram yang Cocok |
|---|---|---|---|---|
| **1** | **Sampul: Smart Shoe Dryer IoT** | Memperkenalkan topik, judul sistem, dan anggota tim. | Nama proyek (*Full Custom Cloud-Based IoT Shoe Dryer*), pendekatan kontrol berbasis cloud tanpa Blynk, daftar anggota tim. | Foto/ilustrasi kotak pengering + badge arsitektur (ESP32, EMQX, Node.js, MariaDB, React). |
| **2** | **Latar Belakang & Masalah** | Menjelaskan urgensi sistem pengering sepatu cerdas. | Risiko pengeringan konvensional (overheat, bau tidak tuntas, boros daya), tidak adanya kontrol jarak jauh & histori sesi. | Infografis perbandingan cara konvensional vs solusi smart dryer. |
| **3** | **Tujuan & Spesifikasi Target** | Menyampaikan batasan dan target fungsional proyek. | Dua pilihan mode suhu (45 °C & 50 °C), mati otomatis ($\text{RH} \le 25\%$ selama 3 menit — perlu validasi DHT11 fisik), UV-C maks. 30 menit, cooldown 60 detik, kontrol Web + tombol fisik. | Ringkasan kartu spesifikasi hardware & target parameter. |
| **4** | **Arsitektur Sistem Cloud-First** | Menunjukkan gambaran besar komponen dan alur konektivitas. | Peran ESP32 (edge + safety), EMQX Cloud (MQTT TLS 8883), Backend Node.js (Decision Engine), MariaDB, dan React Dashboard (HTTP polling 5 detik). | **Diagram 1 (Arsitektur Sistem)**. |
| **5** | **Perangkat Keras & Aktuator** | Menjelaskan komponen fisik di dalam kotak pengering. | Pin mapping ESP32: DS18B20 (GPIO 5), DHT11 (GPIO 4), Relay Heater/Fan/UV-C (aktif LOW open-drain), tombol MODE & RESET, LED/Buzzer. | Foto wiring/prototipe + tabel ringkas pin & fungsi komponen. |
| **6** | **Alur Telemetri & Pemantauan Real-Time** | Menjelaskan bagaimana data sensor sampai ke layar pengguna & DB. | Interval baca 2s & kirim 5s, validasi JSON v1, deduplikasi `message_id`, pencatatan grafik di Dashboard. | **Diagram 2 (Flowchart Alur Telemetri)** + screenshot Dashboard grafik. |
| **7** | **Alur Otorisasi Command & Siklus Sesi** | Menjelaskan konsep *Cloud Decision Engine* dan siklus sesi. | Perbedaan request tombol fisik vs command web, peran `pending_session_starts` & ACK, alur selesai otomatis vs stop manual. | **Diagram 3 (Alur Command)** atau **Diagram 4 (Siklus Sesi)**. |
| **8** | **Safety Interlock & Keamanan Termis** | Menekankan keandalan pengamanan perangkat keras (*safety-first*). | Interlock kipas–heater, proteksi `ERROR_SENSOR` & `OVERHEAT` (latched), *safety latch* anti-auto-resume saat MQTT/Wi-Fi putus. | **Diagram 5 (Flowchart Safety)** + **Diagram 6 (State Diagram)**. |
| **9** | **Demo Antarmuka & Simulator Virtual** | Memperlihatkan hasil antarmuka web dan alat bantu uji software. | Halaman Login, Dashboard Live & Kontrol UV/Mode, Riwayat Sesi + Ekspor CSV, serta Simulator (`shoe-dryer-sim-01`) untuk uji tanpa hardware. | Screenshot Dashboard, halaman Riwayat, dan halaman Perangkat. |
| **10** | **Status Implementasi, Keterbatasan, & Rencana Lanjut** | Menyampaikan evaluasi jujur antara capaian kode dan pengujian. | Yang sudah selesai di kode & unit test mock vs yang masih perlu perbaikan (keepAlive ESP32, sinkronisasi mode tombol fisik, handler `set_uv` di simulator, validasi uji pengeringan fisik penuh). | Tabel status implementasi & roadmap perbaikan berikutnya. |
