# Virtual ESP32 Shoe Dryer Simulator

Simulator perangkat ESP32 virtual berbasis Node.js untuk ekosistem **IoT Shoe Dryer**. Simulator ini mengimplementasikan kontrak MQTT, simulasi fisika termal/kelembapan, state machine, dan interlock keselamatan yang identik dengan firmware fisik ESP32 (`firmware/esp32/sepatu_dryer/sepatu_dryer.ino`).

Simulator ini berjalan secara independen dengan identitas:
- **Device ID:** `shoe-dryer-sim-01`
- **MQTT Client ID:** `simulator-esp32-shoe-dryer-sim-01`

Simulator ini **tidak** berkomunikasi dengan atau memengaruhi perangkat fisik (`shoe-dryer-01`).

---

## 1. Fitur Utama

1. **Kontrak MQTT Sepenuhnya Kompatibel:**
   - Menggunakan format JSON schema version 1 yang dikenali oleh backend.
   - QoS 1 dan `retain: false` untuk seluruh pesan (telemetri, command, ACK).
   - Pengiriman telemetri periodik setiap 5 detik.
   - Penanganan perintah `start_drying`, `stop_drying`, dan `set_mode`.
   - Pengiriman balasan ACK status `received`, `applied`, `rejected`, atau `failed`.
   - Deduplikasi perintah (idempotent): command ID yang sama tidak akan dieksekusi ulang.

2. **Simulasi Dinamika Fisika & Sensor:**
   - **DS18B20:** Mengukur suhu elemen pemanas (`heater_temperature`).
   - **DHT11:** Mengukur suhu ruang sepatu (`temperature`) dan kelembapan relatif (`humidity`).
   - **Histeresis Kontrol Suhu:** Pemanas menyala jika suhu <= target - 2°C, dan mati jika suhu >= target.
   - **Aturan Selesai Pengeringan Sesuai Firmware:** Sesi dinyatakan selesai (`DONE`) hanya bila kelembapan berada pada atau di bawah **25% (RH <= 25%) selama 3 menit berturut-turut** (`DRY_HOLD_MS = 180.000 ms`). Jika kelembapan naik kembali di atas 25%, timer di-reset. (Model fisika simulator mencapai batas bawah `20.0%` saat pemanas aktif; pada perangkat keras fisik target `25%` tetap memerlukan validasi sensor DHT11.)
   - **Cooldown Kipas 60 Detik:** Kipas pendingin tetap aktif selama 60 detik pasca sesi selesai atau dihentikan untuk mendinginkan elemen pemanas.
   - **UV-C Sanitizer:** Berjalan selama sesi pengeringan dengan batas durasi maksimum 30 menit.

3. **Safety Interlock & Proteksi Keamanan:**
   - **Koneksi TLS Ketat:** Menggunakan `mqtts://` port 8883 dengan verifikasi sertifikat SSL/TLS aktif (`rejectUnauthorized: true`).
   - **Safety Latch saat MQTT Disconnect:** Jika koneksi MQTT terputus ketika status sedang `DRYING`, heater dan UV langsung dimatikan seketika, kipas menjalankan cooldown, status beralih ke `DONE`, dan `mqttSafetyLatch` diaktifkan.
   - **Anti-Auto-Resume:** Saat koneksi MQTT tersambung kembali, sesi pemanasan tidak dilanjutkan secara otomatis. Safety latch tetap terkunci hingga simulator direstart.
   - **Safe Process Shutdown:** Menangani sinyal `SIGINT` (Ctrl+C) dan `SIGTERM` dengan mematikan seluruh aktuator sebelum proses berakhir.

---

## 2. Topik MQTT

Semua komunikasi simulator terisolasi pada topik khusus simulator:

| Arah | Topik | Deskripsi |
|---|---|---|
| Publish | `shoe-dryer/v1/shoe-dryer-sim-01/telemetry` | Telemetri sensor & status aktuator setiap 5 detik |
| Subscribe | `shoe-dryer/v1/shoe-dryer-sim-01/command` | Menerima perintah start, stop, set_mode dari backend |
| Publish | `shoe-dryer/v1/shoe-dryer-sim-01/ack` | Mengirim konfirmasi ACK penerimaan & eksekusi command |

---

## 3. Konfigurasi Environment Variables

Simulator dikonfigurasi melalui variabel lingkungan tanpa hardcoded credential:

| Variabel | Tipe | Default | Keterangan |
|---|---|---|---|
| `MQTT_HOST` | String | *(Wajib saat online)* | Hostname broker EMQX Cloud |
| `MQTT_PORT` | Number | `8883` | Port TLS MQTT |
| `MQTT_USERNAME` | String | *(Wajib saat online)* | Username akun MQTT broker |
| `MQTT_PASSWORD` | String | *(Wajib saat online)* | Password akun MQTT broker |
| `DEVICE_ID` | String | `shoe-dryer-sim-01` | Identifier unik simulator |
| `MQTT_CLIENT_ID` | String | `simulator-esp32-shoe-dryer-sim-01` | Client ID koneksi MQTT |

---

## 4. Cara Menjalankan

### A. Menjalankan Unit Test Offline (Tanpa Broker)
Untuk memverifikasi seluruh logika state machine, validasi command, skema telemetri, deduplikasi, dan safety interlock tanpa memerlukan koneksi jaringan ke EMQX Cloud:

```bash
# Melalui npm:
npm test

# Atau langsung menggunakan Node.js:
node virtualShoeDryer.js --test
```

### B. Menjalankan Simulator dengan Node.js Lokal
Pastikan dependencies terpasang dan environment variables disiapkan:

```bash
export MQTT_HOST="your-broker.emqx.cloud"
export MQTT_PORT=8883
export MQTT_USERNAME="your-username"
export MQTT_PASSWORD="your-password"
export DEVICE_ID="shoe-dryer-sim-01"
export MQTT_CLIENT_ID="simulator-esp32-shoe-dryer-sim-01"

node virtualShoeDryer.js
```

### C. Menjalankan Melalui Docker Compose
Simulator sudah terintegrasi ke dalam `docker-compose.yml`:
```bash
docker compose up -d simulator
```

### D. Menjalankan Melalui Docker Standalone Container
```bash
docker run --rm -it \
  -v $(pwd):/app -w /app \
  -e MQTT_HOST="your-broker.emqx.cloud" \
  -e MQTT_PORT=8883 \
  -e MQTT_USERNAME="your-username" \
  -e MQTT_PASSWORD="your-password" \
  -e DEVICE_ID="shoe-dryer-sim-01" \
  -e MQTT_CLIENT_ID="simulator-esp32-shoe-dryer-sim-01" \
  node:22-alpine node simulator/virtualShoeDryer.js
```

---

## 5. Struktur Format Pesan

### Telemetry Payload
```json
{
  "schema_version": 1,
  "message_id": "tel-1763200000-1",
  "device_id": "shoe-dryer-sim-01",
  "measured_at": "2026-11-15T10:15:30.000Z",
  "sensors": {
    "temperature": 27.2,
    "humidity": 64.5,
    "heater_temperature": 28.0
  },
  "actuators": {
    "heater": false,
    "fan": false,
    "uv": false,
    "buzzer": false
  },
  "state": {
    "system": "IDLE",
    "temperature_target": null
  },
  "session_id": null
}
```

### ACK Payload
```json
{
  "schema_version": 1,
  "ack_id": "ack-1763200010-1",
  "device_id": "shoe-dryer-sim-01",
  "command_id": "3f8b7201-4475-47e9-a477-96a84eb8a614",
  "status": "applied",
  "acknowledged_at": "2026-11-15T10:15:35.000Z",
  "session_id": "8b9e6f32-6a58-47c3-b09e-17387d894e62"
}
```
