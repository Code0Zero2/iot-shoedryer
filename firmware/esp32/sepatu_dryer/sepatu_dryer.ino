/*
  Kotak Pengering Sepatu IoT (ESP32)
  -----------------------------------
  Fase 2A: Integrasi MQTT over TLS (EMQX Cloud)
  Status   : IDLE, DRYING, DONE, ERROR_SENSOR, OVERHEAT
  Tombol   : BTN_MODE = toggle 45/50 C, BTN_RESET = stop/reset
  Hardware :
    - DS18B20 (suhu pemanas) : GPIO 5
    - DHT11 (suhu & RH ruang): GPIO 4
    - Relay Heater (nikrom)  : GPIO 26
    - Relay Kipas (Fan)      : GPIO 27
    - Relay UV-C             : GPIO 25
    - LED Status (merah)     : GPIO 13
    - Buzzer                 : GPIO 14
    - Tombol Fisik           : GPIO 32 (MODE toggle 45/50 C), GPIO 18 (Stop/Reset)

  Catatan Keamanan Fase 2A:
    - Seluruh dependensi Blynk telah dihapus.
    - MQTT aktif sebatas koneksi broker over TLS (belum ada publish/subscribe).
    - Tombol fisik dan perintah serial untuk memulai pemanasan dinonaktifkan secara lokal
      karena otorisasi berada di Cloud Decision Engine.
    - Proteksi keselamatan lokal (overheat, sensor fail, fan-heater interlock, cooldown)
      tetap aktif sepenuhnya. Seluruh aktuator heater & UV-C terkunci OFF.

  Board: ESP32 Dev Module
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <time.h>
#include <DHT.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include "secrets.h"
#include "ca_cert.h"

// ---------- Pin Hardware (Pertahankan konfigurasi asli) ----------
const int PIN_DHT     = 4;
const int PIN_DS18B20 = 5;
const int PIN_HEATER  = 26;  // relay/SSR kawat nikrom
const int PIN_FAN     = 27;  // relay kipas
const int PIN_UV      = 25;  // relay lampu UV-C
const int PIN_LED     = 13;  // LED merah
const int PIN_BUZZER  = 14;
const int PIN_BTN_MODE  = 32;  // Tombol MODE: toggle target 45 C / 50 C (ke GND saat ditekan, INPUT_PULLUP)
const int PIN_BTN_RESET = 18;  // Tombol STOP/RESET (ke GND saat ditekan, INPUT_PULLUP)

// Polaritas modul relay:
//   true  = aktif HIGH (HIGH -> relay ON)
//   false = aktif LOW  (LOW -> relay ON). Dikendalikan open-drain: ON = OUTPUT LOW,
//           OFF = INPUT (floating). Diperlukan karena modul aktif LOW 5 V sering
//           tidak bisa dimatikan oleh sinyal HIGH 3,3 V ESP32.
const bool RELAY_ACTIVE_HIGH = false;

void relayWrite(int pin, bool on) {
  if (RELAY_ACTIVE_HIGH) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, on ? HIGH : LOW);
  } else {
    if (on) {
      pinMode(pin, OUTPUT);
      digitalWrite(pin, LOW);
    } else {
      pinMode(pin, INPUT);
    }
  }
}

// ---------- Parameter Operasional & Batas Keselamatan ----------
const float HYST_ON_OFFSET     = 2.0;   // heater ON saat suhu <= target - 2
const float OVERHEAT_OFFSET    = 3.0;   // OVERHEAT saat suhu >= target + 3
const float RH_DRY             = 25.0;  // kering bila RH <= 25%
const unsigned long DRY_HOLD_MS    = 3UL * 60UL * 1000UL;   // 3 menit
const unsigned long COOLDOWN_MS    = 60UL * 1000UL;         // kipas 1 menit
const unsigned long SESSION_MAX_MS = 3UL * 60UL * 60UL * 1000UL; // 3 jam
const unsigned long UV_MAX_MS      = 30UL * 60UL * 1000UL;  // 30 menit
const unsigned long SENSOR_MS      = 2000;  // interval baca sensor
const unsigned long TELEMETRY_MS   = 5000;  // interval telemetri
const int SENSOR_FAIL_MAX          = 5;

// ---------- Konfigurasi NTP ----------
const char* NTP_SERVER_PRIMARY   = "pool.ntp.org";
const char* NTP_SERVER_SECONDARY = "time.google.com";
const long  GMT_OFFSET_SEC       = 0;  // Standar UTC
const int   DAYLIGHT_OFFSET_SEC  = 0;

// ---------- Objek Sensor ----------
DHT dht(PIN_DHT, DHT11);
OneWire oneWire(PIN_DS18B20);
DallasTemperature ds(&oneWire);

// ---------- Objek Jaringan TLS & MQTT Client ----------
WiFiClientSecure tlsClient;
PubSubClient mqttClient(tlsClient);

const char* MQTT_CLIENT_ID = "shoe-dryer-01";
unsigned long lastMqttTry = 0;
const unsigned long MQTT_RETRY_INTERVAL = 5000; // coba reconnect MQTT tiap 5 detik
bool mqttWasConnected = false;

// Safety latch: mengunci heater jika koneksi MQTT terputus saat sesi berjalan
bool mqttSafetyLatch = false;

// ---------- Topic MQTT & Deduplikasi Command ----------
char mqttTopicTelemetry[64];
char mqttTopicCommand[64];
char mqttTopicAck[64];
char mqttTopicRequest[64];
unsigned long telemetrySeq = 0;
unsigned long ackSeq = 0;
unsigned long requestSeq = 0;
char currentSessionId[40] = "";
bool terminalTelemetrySent = false;

// Forward declarations untuk prototipe fungsi
void sendTelemetry();
void goIdle();
bool sendButtonRequest(int targetTemp);
bool sendStopRequest();
void handleStopReset();
void handleModeButton();

// Deduplikasi command: cache circular buffer untuk menyimpan beberapa command_id terakhir dan status ACK-nya
const int DEDUP_CACHE_SIZE = 8;
struct CommandAckCacheEntry {
  char command_id[48];
  char ack_status[16];
};
CommandAckCacheEntry commandAckCache[DEDUP_CACHE_SIZE];
int commandAckCacheIndex = 0;

void recordCommandAck(const char* cmdId, const char* status) {
  if (!cmdId || strlen(cmdId) == 0 || !status) return;
  strncpy(commandAckCache[commandAckCacheIndex].command_id, cmdId, sizeof(commandAckCache[0].command_id) - 1);
  commandAckCache[commandAckCacheIndex].command_id[sizeof(commandAckCache[0].command_id) - 1] = '\0';
  strncpy(commandAckCache[commandAckCacheIndex].ack_status, status, sizeof(commandAckCache[0].ack_status) - 1);
  commandAckCache[commandAckCacheIndex].ack_status[sizeof(commandAckCache[0].ack_status) - 1] = '\0';
  commandAckCacheIndex = (commandAckCacheIndex + 1) % DEDUP_CACHE_SIZE;
}

const char* findCachedAck(const char* cmdId) {
  if (!cmdId || strlen(cmdId) == 0) return nullptr;
  for (int i = 0; i < DEDUP_CACHE_SIZE; i++) {
    if (strcmp(commandAckCache[i].command_id, cmdId) == 0 && strlen(commandAckCache[i].ack_status) > 0) {
      return commandAckCache[i].ack_status;
    }
  }
  return nullptr;
}

// ---------- State Machine ----------
enum State { IDLE, DRYING, DONE, ERROR_SENSOR, OVERHEAT };
State state = IDLE;
const char* STATE_NAME[] = {"IDLE", "DRYING", "DONE", "ERROR_SENSOR", "OVERHEAT"};

float targetC = 0;
int idleSelectedTarget = 45;  // Target awal pemilihan suhu pada mode IDLE (45 C)
float tempC = NAN;     // DS18B20 (suhu pemanas / kontrol)
float tempDht = NAN;   // DHT11
float rh = NAN;
int dsFail = 0, dhtFail = 0;

bool isSensorHealthy() {
  bool dsValid = !isnan(tempC) && !isinf(tempC) &&
                 (tempC != DEVICE_DISCONNECTED_C) &&
                 (tempC > -40.0f) && (tempC < 120.0f) && (tempC != 85.0f);
  bool dhtValid = !isnan(tempDht) && !isinf(tempDht) &&
                  !isnan(rh) && !isinf(rh) &&
                  (rh >= 0.0f) && (rh <= 100.0f);
  bool countersOk = (dsFail < SENSOR_FAIL_MAX) && (dhtFail < SENSOR_FAIL_MAX);

  return dsValid && dhtValid && countersOk;
}

bool heaterOn = false, fanOn = false, uvOn = false;
bool doneFlag = false;
bool dryTimerActive = false;
unsigned long dryStart = 0, sessionStart = 0;
unsigned long fanOffAt = 0, uvStart = 0;

unsigned long lastSensor = 0, lastTelemetry = 0;

// ---------- Manajemen Jaringan & NTP ----------
struct WifiCredential {
  const char* ssid;
  const char* pass;
};

const WifiCredential WIFI_LIST[] = {
#ifdef WIFI_NETWORKS
  WIFI_NETWORKS
#else
  { WIFI_SSID, WIFI_PASS }
#endif
};
const int WIFI_COUNT = (int)(sizeof(WIFI_LIST) / sizeof(WIFI_LIST[0]));

unsigned long lastNetTry = 0;
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 15000; // timeout 15 detik per Wi-Fi
const unsigned long WIFI_ALL_FAIL_WAIT_MS   = 5000;  // jeda 5 detik jika semua Wi-Fi gagal
bool wifiWasConnected = false;
bool ntpWasSynced = false;
int wifiIndex = 0;
bool wifiInCooldown = false;

bool isTimeSynced() {
  time_t now = time(nullptr);
  return (now > 1700000000UL); // Valid jika setelah November 2023
}

bool getIsoTimestamp(char* buffer, size_t maxLen) {
  if (!buffer || maxLen < 21) return false;
  time_t now = time(nullptr);
  if (now < 1700000000UL) {
    snprintf(buffer, maxLen, "%s", "UNSYNCHRONIZED");
    return false;
  }
  struct tm timeinfo;
  gmtime_r(&now, &timeinfo);
  strftime(buffer, maxLen, "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
  return true;
}

// ---------- Buzzer non-blocking ----------
int beepsLeft = 0;
bool buzOn = false;
unsigned long buzT = 0;

void startBeeps(int n) {
  beepsLeft = n;
  buzOn = false;
  buzT = millis() - 1000;
}

void updateBuzzer() {
  if (!buzOn && beepsLeft <= 0) return;
  if (buzOn) {
    if (millis() - buzT >= 200) {
      buzOn = false;
      digitalWrite(PIN_BUZZER, LOW);
      buzT = millis();
      beepsLeft--;
    }
  } else if (millis() - buzT >= 200) {
    buzOn = true;
    digitalWrite(PIN_BUZZER, HIGH);
    buzT = millis();
  }
}

// ---------- Output & Interlock Keselamatan ----------
void applyOutputs() {
  // Safety rule:
  // 1. Heater tidak pernah ON tanpa kipas aktif.
  // 2. Heater hanya boleh ON pada status DRYING.
  // 3. Heater tidak boleh ON jika koneksi Wi-Fi terputus.
  // 4. Heater tidak boleh ON jika koneksi MQTT terputus.
  // 5. Heater tidak boleh ON jika safety latch aktif.
  // 6. UV-C hanya boleh ON pada status DRYING serta koneksi Wi-Fi & MQTT aktif.
  bool wifiOk = (WiFi.status() == WL_CONNECTED);
  bool mqttOk = mqttClient.connected();
  bool h = heaterOn && fanOn && (state == DRYING) && wifiOk && mqttOk && !mqttSafetyLatch;
  bool actualUv = uvOn && (state == DRYING) && wifiOk && mqttOk;
  relayWrite(PIN_HEATER, h);
  relayWrite(PIN_FAN, fanOn);
  relayWrite(PIN_UV, actualUv);
}

void updateLed() {
  static unsigned long t = 0;
  static bool lv = false;
  unsigned long period = 0;
  switch (state) {
    case IDLE:   digitalWrite(PIN_LED, LOW);  return;
    case DRYING: digitalWrite(PIN_LED, HIGH); return;
    case DONE:   period = 800; break;
    default:     period = 150; break;  // error / overheat
  }
  if (millis() - t >= period) {
    t = millis();
    lv = !lv;
    digitalWrite(PIN_LED, lv);
  }
}

// ---------- UV-C ----------
void setUV(bool on) {
  // UV-C dilarang ON di luar status DRYING atau saat kondisi error
  if (on && (state != DRYING || state == ERROR_SENSOR || state == OVERHEAT)) {
    on = false;
  }
  // Hanya catat waktu mulai pada rising edge (transisi OFF -> ON) agar timer 30 menit tidak ter-reset berulang
  if (on && !uvOn) {
    uvStart = millis();
  } else if (!on) {
    uvStart = 0;
  }
  uvOn = on;
  applyOutputs();
}

// ---------- Transisi State ----------
void goIdle() {
  state = IDLE;
  heaterOn = false;
  fanOn = false;
  fanOffAt = 0;
  doneFlag = false;
  dryTimerActive = false;
  setUV(false); // Pastikan UV-C mati saat IDLE
  currentSessionId[0] = '\0';
  terminalTelemetrySent = false;
  idleSelectedTarget = 45; // Reset pilihan target awal ke 45 C saat sistem IDLE
  applyOutputs();
  Serial.println(F("-> IDLE"));
}

void startDrying(float target) {
  if (state == ERROR_SENSOR || state == OVERHEAT || mqttSafetyLatch) {
    startBeeps(1);  // harus reset dulu atau menunggu otorisasi cloud baru
    return;
  }

  // Validasi kesehatan sensor sebelum mengaktifkan aktuator
  if (!isSensorHealthy()) {
    heaterOn = false;
    uvOn = false;
    applyOutputs();
    startBeeps(3);
    Serial.printf("[SAFETY] startDrying ditolak: Sensor belum sehat (dsFail=%d/%d, dhtFail=%d/%d, tempC=%.1f, tempDht=%.1f, rh=%.1f)\n",
                  dsFail, SENSOR_FAIL_MAX, dhtFail, SENSOR_FAIL_MAX, tempC, tempDht, rh);
    return;
  }

  targetC = target;
  state = DRYING;
  doneFlag = false;
  dryTimerActive = false;
  sessionStart = millis();
  fanOn = true;
  fanOffAt = 0;
  heaterOn = (!isnan(tempC) && tempC < targetC);
  applyOutputs();
  startBeeps(1);
  Serial.printf("-> DRYING, target %.0f C\n", targetC);
}

// ---------- Pembatalan Sesi Akibat Putus Koneksi Cloud ----------
void abortSessionCloudDisconnect() {
  mqttSafetyLatch = true;
  state = DONE;
  heaterOn = false;
  fanOn = true;                      // jalankan cooldown kipas 1 menit
  fanOffAt = millis() + COOLDOWN_MS;
  dryTimerActive = false;
  setUV(false);                      // matikan UV
  terminalTelemetrySent = false;
  // CATATAN: currentSessionId TIDAK dikosongkan agar saat MQTT tersambung kembali,
  // ESP32 dapat melaporkan UUID sesi terakhir yang dibatalkan ke Cloud Backend.
  applyOutputs();
  startBeeps(4);
  Serial.println(F("[SAFETY LATCH] Sesi dibatalkan karena koneksi MQTT terputus!"));
  Serial.printf("[SAFETY LATCH] Sesi ID '%s' dipertahankan untuk rekonsiliasi Cloud.\n", currentSessionId);
  Serial.println(F("[SAFETY LATCH] Heater terkunci OFF. Menjalankan cooldown kipas."));
}

void finishSession(bool dry) {
  state = DONE;
  heaterOn = false;
  fanOn = true;                      // kipas tetap menyala 1 menit
  fanOffAt = millis() + COOLDOWN_MS;
  setUV(false);                      // Pastikan UV-C mati saat sesi selesai
  applyOutputs();
  terminalTelemetrySent = false;
  sendTelemetry();                   // kirim segera telemetri terminal jika online
  if (dry) {
    doneFlag = true;
    startBeeps(3);
    Serial.println(F("-> DONE (kering)"));
  } else {
    startBeeps(5);
    Serial.println(F("-> DONE (batas waktu 3 jam habis)"));
  }
}

// Parameter bertipe int (bukan State) agar prototipe otomatis Arduino IDE tidak error
void enterFault(int s) {
  state = (State)s;
  heaterOn = false;
  fanOn = true;                      // pendinginan darurat
  fanOffAt = millis() + COOLDOWN_MS;
  uvOn = false;
  uvStart = 0;
  applyOutputs();
  terminalTelemetrySent = false;
  sendTelemetry();
  startBeeps(5);
  Serial.printf("-> FAULT: %s\n", STATE_NAME[s]);
}

void resetAll() {
  if (fanOn || fanOffAt != 0) {
    Serial.println(F("[SAFETY] resetAll() ditolak: Kipas pendingin masih aktif (cooldown)."));
    return;
  }
  dsFail = 0;
  dhtFail = 0;
  setUV(false);
  goIdle();
  startBeeps(1);
}

// ---------- Serial Monitor & Status ----------
void printStatus(bool dsOk, bool dhtOk) {
  char isoTime[32];
  getIsoTimestamp(isoTime, sizeof(isoTime));

  Serial.println(F("=============================="));
  Serial.printf("Waktu UTC: %s (NTP: %s)\n", isoTime, isTimeSynced() ? "SYNCED" : "UNSYNCED");
  Serial.printf("Status   : %s", STATE_NAME[state]);
  if (state == DRYING) Serial.printf(" (target %.0f C)", targetC);
  Serial.println();
  Serial.printf("DS18B20  : %.1f C | %s (gagal %d/%d)\n", tempC, dsOk ? "OK" : "GAGAL", dsFail, SENSOR_FAIL_MAX);
  Serial.printf("DHT11    : %.1f C | RH %.0f %% | %s (gagal %d/%d)\n", tempDht, rh, dhtOk ? "OK" : "GAGAL", dhtFail, SENSOR_FAIL_MAX);
  Serial.printf("Pemanas  : %s | Kipas : %s | UV-C : %s\n",
                (heaterOn && fanOn && state == DRYING && WiFi.status() == WL_CONNECTED) ? "ON" : "OFF",
                fanOn ? "ON" : "OFF",
                uvOn ? "ON" : "OFF");
  if (state == DRYING) {
    Serial.printf("Sesi     : %lu menit berjalan (maks %lu)\n",
                  (millis() - sessionStart) / 60000UL, SESSION_MAX_MS / 60000UL);
    if (dryTimerActive)
      Serial.printf("Kering   : RH <= %.0f %% sudah %lu / %lu detik\n",
                    RH_DRY, (millis() - dryStart) / 1000UL, DRY_HOLD_MS / 1000UL);
    else
      Serial.printf("Kering   : menunggu RH <= %.0f %%\n", RH_DRY);
  }
  if (uvOn)
    Serial.printf("UV-C     : sisa %lu menit\n", (UV_MAX_MS - (millis() - uvStart)) / 60000UL);
  Serial.printf("WiFi     : %s (%s, RSSI: %d dBm)\n",
                WiFi.status() == WL_CONNECTED ? "terhubung" : "putus",
                WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString().c_str() : "-",
                WiFi.status() == WL_CONNECTED ? (int)WiFi.RSSI() : 0);
  Serial.printf("MQTT TLS : %s (Broker: %s:%d)\n",
                mqttClient.connected() ? "terhubung" : "terputus",
                MQTT_HOST, MQTT_PORT);
  Serial.println(F("Cloud    : Tahap 2A (MQTT over TLS). Kontrol aktuator tetap terkunci OFF."));
}

void printHelp() {
  Serial.println(F("--- Perintah Serial Monitor (Fase 2A: MQTT over TLS) ---"));
  Serial.println(F("m = simulasi tombol MODE (toggle 45/50 C)"));
  Serial.println(F("1 = request mulai 45 C via Cloud     | 2 = request mulai 50 C via Cloud"));
  Serial.println(F("r = stop/reset                       | s = tampilkan status & waktu NTP"));
  Serial.println(F("? = bantuan"));
  Serial.println(F("(set Serial Monitor ke 115200 baud)"));
}

void handleSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == 'm' || c == 'M') {
      Serial.println(F("[CMD] Serial 'm': Simulasi tombol MODE fisik"));
      handleModeButton();
    } else if (c == '1') {
      Serial.println(F("[CMD] Serial '1': Mengirim request 45 C ke Cloud"));
      sendButtonRequest(45);
    } else if (c == '2') {
      Serial.println(F("[CMD] Serial '2': Mengirim request 50 C ke Cloud"));
      sendButtonRequest(50);
    } else if (c == 'r' || c == 'R') {
      Serial.println(F("[CMD] Serial 'r': Perintah Stop/Reset"));
      handleStopReset();
    } else if (c == 'u' || c == 'U') {
      Serial.println(F("[CMD] Kontrol manual UV-C via serial dinonaktifkan (hanya melalui Dashboard)."));
    } else if (c == 's' || c == 'S') {
      printStatus(dsFail == 0, dhtFail == 0);
    } else if (c == '?') {
      printHelp();
    }
  }
}

// ---------- Sensor + Logika Kontrol Lokal ----------
void sensorTick() {
  ds.requestTemperatures();
  float t = ds.getTempCByIndex(0);
  float h = dht.readHumidity();
  float td = dht.readTemperature();

  bool dsOk  = (t != DEVICE_DISCONNECTED_C) && (t > -40.0) && (t < 120.0) && (t != 85.0);
  bool dhtOk = !isnan(h) && !isnan(td);

  if (dsOk) {
    tempC = t;
    dsFail = 0;
  } else {
    dsFail++;
    if (dsFail >= SENSOR_FAIL_MAX) {
      dsFail = SENSOR_FAIL_MAX;
      tempC = NAN;
    }
  }

  if (dhtOk) {
    rh = h;
    tempDht = td;
    dhtFail = 0;
  } else {
    dhtFail++;
    if (dhtFail >= SENSOR_FAIL_MAX) {
      dhtFail = SENSOR_FAIL_MAX;
      tempDht = NAN;
      rh = NAN;
    }
  }

  printStatus(dsOk, dhtOk);

  if (state != DRYING) {
    applyOutputs();
    return;
  }

  // Pengaman sensor lokal
  if (dsFail >= SENSOR_FAIL_MAX || dhtFail >= SENSOR_FAIL_MAX) {
    enterFault(ERROR_SENSOR);
    return;
  }
  if (!dsOk) return;  // tunggu pembacaan valid

  // Pengaman overheat lokal
  if (tempC >= targetC + OVERHEAT_OFFSET) {
    enterFault(OVERHEAT);
    return;
  }

  // Histeresis pemanas lokal
  if (tempC >= targetC) heaterOn = false;
  else if (tempC <= targetC - HYST_ON_OFFSET) heaterOn = true;

  // Deteksi kering: RH <= 25% selama 3 menit berturut-turut
  if (dhtOk) {
    if (rh <= RH_DRY) {
      if (!dryTimerActive) { dryTimerActive = true; dryStart = millis(); }
      else if (millis() - dryStart >= DRY_HOLD_MS) { finishSession(true); return; }
    } else {
      dryTimerActive = false;
    }
  }
  applyOutputs();
}

// ---------- Tombol Fisik & Request Cloud ----------
struct Button {
  int pin;
  bool stable;
  bool lastRead;
  unsigned long t;
};
Button btns[2] = {
  {PIN_BTN_MODE,  HIGH, HIGH, 0},
  {PIN_BTN_RESET, HIGH, HIGH, 0}
};

bool sendButtonRequest(int targetTemp) {
  // 1. Cooldown anti-spam (minimal jeda 2 detik antar request tombol)
  static unsigned long lastBtnReqTime = 0;
  unsigned long now = millis();
  if (now - lastBtnReqTime < 2000) {
    Serial.println(F("[TOMBOL] Permintaan diabaikan: Cooldown anti-spam aktif (jeda minimal 2 detik)."));
    return false;
  }

  // 2. Pemeriksaan konektivitas Wi-Fi dan MQTT TLS
  if (WiFi.status() != WL_CONNECTED || !mqttClient.connected()) {
    Serial.println(F("[TOMBOL] Permintaan gagal: Koneksi Wi-Fi/MQTT terputus."));
    Serial.println(F("[SAFETY] Pemanas TIDAK dinyalakan tanpa otorisasi Cloud!"));
    startBeeps(2);
    return false;
  }

  // 3. Validasi sinkronisasi waktu NTP
  if (!isTimeSynced()) {
    Serial.println(F("[TOMBOL] Permintaan gagal: Waktu sistem NTP belum tersinkronisasi."));
    startBeeps(2);
    return false;
  }

  // 4. Pemeriksaan status fault sensor / overheat lokal dan kesehatan sensor
  if (state == ERROR_SENSOR || state == OVERHEAT || !isSensorHealthy()) {
    Serial.printf("[TOMBOL] Permintaan ditolak: Sensor tidak sehat atau sistem dalam status fault (%s, dsFail=%d/%d, dhtFail=%d/%d).\n",
                  STATE_NAME[state], dsFail, SENSOR_FAIL_MAX, dhtFail, SENSOR_FAIL_MAX);
    startBeeps(2);
    return false;
  }

  // 5. Pemeriksaan status cooldown pasca sesi
  if (state == DONE && (fanOn || fanOffAt != 0)) {
    Serial.println(F("[TOMBOL] Permintaan ditolak: Cooldown kipas sedang berlangsung."));
    startBeeps(2);
    return false;
  }

  // 6. Tentukan tipe request
  const char* reqType = "start_drying";
  if (state == DRYING) {
    if ((int)round(targetC) == targetTemp) {
      Serial.printf("[TOMBOL] Pengeringan sudah berjalan pada target %d C.\n", targetTemp);
      return false;
    }
    reqType = "set_mode";
  }

  char isoTime[32];
  if (!getIsoTimestamp(isoTime, sizeof(isoTime))) {
    Serial.println(F("[TOMBOL] Permintaan gagal: Gagal mengambil ISO timestamp."));
    startBeeps(2);
    return false;
  }

  requestSeq++;
  char reqId[48];
  snprintf(reqId, sizeof(reqId), "req-%lu-%lu", (unsigned long)time(nullptr), requestSeq);

  char payload[256];
  int len = snprintf(
    payload,
    sizeof(payload),
    "{\"schema_version\":1,\"request_id\":\"%s\",\"device_id\":\"%s\",\"requested_at\":\"%s\","
    "\"type\":\"%s\",\"data\":{\"source\":\"physical_button\",\"temperature_target\":%d}}",
    reqId,
    MQTT_CLIENT_ID,
    isoTime,
    reqType,
    targetTemp
  );

  if (len > 0 && len < (int)sizeof(payload)) {
    bool ok = mqttClient.publish(mqttTopicRequest, (const uint8_t*)payload, (unsigned int)len, false);
    if (ok) {
      lastBtnReqTime = now;
      Serial.printf("[TOMBOL] Request '%s' (%d C) berhasil dipublikasikan ke %s (ID: %s)\n", reqType, targetTemp, mqttTopicRequest, reqId);
      Serial.println(F("[TOMBOL] Menunggu perintah otorisasi dari Cloud. Pemanas tetap OFF."));
      startBeeps(1);
      return true;
    } else {
      Serial.println(F("[TOMBOL] Gagal memublikasikan request ke broker MQTT."));
      Serial.println(F("[SAFETY] Pemanas TIDAK dinyalakan karena publish gagal!"));
      startBeeps(2);
      return false;
    }
  } else {
    Serial.println(F("[TOMBOL] Error: Buffer payload request terpotong"));
    startBeeps(2);
    return false;
  }
}

bool sendStopRequest() {
  if (WiFi.status() != WL_CONNECTED || !mqttClient.connected() || !isTimeSynced()) {
    Serial.println(F("[STOP] Koneksi MQTT/WiFi terputus atau NTP belum sinkron, stop command cloud dilewati."));
    return false;
  }
  char isoTime[32];
  if (!getIsoTimestamp(isoTime, sizeof(isoTime))) {
    return false;
  }
  requestSeq++;
  char reqId[48];
  snprintf(reqId, sizeof(reqId), "req-%lu-%lu", (unsigned long)time(nullptr), requestSeq);

  char payload[256];
  int len = snprintf(
    payload,
    sizeof(payload),
    "{\"schema_version\":1,\"request_id\":\"%s\",\"device_id\":\"%s\",\"requested_at\":\"%s\","
    "\"type\":\"stop_drying\",\"data\":{\"source\":\"physical_button\"}}",
    reqId,
    MQTT_CLIENT_ID,
    isoTime
  );

  if (len > 0 && len < (int)sizeof(payload)) {
    bool ok = mqttClient.publish(mqttTopicRequest, (const uint8_t*)payload, (unsigned int)len, false);
    if (ok) {
      Serial.printf("[TOMBOL] Request 'stop_drying' terkirim ke %s (ID: %s)\n", mqttTopicRequest, reqId);
      return true;
    } else {
      Serial.println(F("[TOMBOL] Gagal memublikasikan request stop_drying ke broker MQTT."));
    }
  }
  return false;
}

void handleModeButton() {
  // 1. Ketika DONE dengan cooldown aktif, FAULT, atau sensor tidak sehat, tombol MODE diabaikan
  if (state == ERROR_SENSOR || state == OVERHEAT || !isSensorHealthy()) {
    Serial.printf("[TOMBOL MODE] Diabaikan: Sensor tidak sehat atau sistem dalam status fault (%s, dsFail=%d/%d, dhtFail=%d/%d).\n",
                  STATE_NAME[state], dsFail, SENSOR_FAIL_MAX, dhtFail, SENSOR_FAIL_MAX);
    startBeeps(2);
    return;
  }
  if (state == DONE && (fanOn || fanOffAt != 0)) {
    Serial.println(F("[TOMBOL MODE] Diabaikan: Cooldown kipas sedang berlangsung."));
    startBeeps(2);
    return;
  }

  // 2. Tentukan target suhu
  int targetToSend = 45;
  if (state == DRYING) {
    // Ketika DRYING pada 45 C -> minta 50 C. Ketika DRYING pada 50 C -> minta 45 C.
    // Konsisten dengan targetC yang terkonfirmasi dari Cloud
    if ((int)round(targetC) == 45) {
      targetToSend = 50;
    } else {
      targetToSend = 45;
    }
  } else {
    // Kondisi IDLE:
    // Tekanan MODE pertama ketika IDLE mengirim request start_drying dengan target 45 C.
    // Tekanan berikutnya ketika IDLE bergantian antara 50 C dan 45 C.
    targetToSend = idleSelectedTarget;
  }

  // 3. Kirim request ke Cloud via MQTT
  bool success = sendButtonRequest(targetToSend);

  // 4. Jika di IDLE dan request berhasil terkirim, toggle target IDLE berikutnya
  if (success && state != DRYING) {
    idleSelectedTarget = (idleSelectedTarget == 45) ? 50 : 45;
    Serial.printf("[TOMBOL MODE] Target IDLE berikutnya disetel ke %d C\n", idleSelectedTarget);
  }
}

void handleStopReset() {
  // Kasus 1: Sedang dalam proses pengeringan aktif (DRYING)
  if (state == DRYING) {
    Serial.println(F("[STOP/RESET] Penghentian manual saat DRYING."));
    Serial.println(F("[STOP/RESET] Memublikasikan stop_drying ke Cloud & menjalankan cooldown kipas 60s."));

    // Kirim request stop ke Cloud agar Backend menandai sesi dengan alasan 'stop_manual'
    sendStopRequest();

    // Hentikan pemanas seketika dan pertahankan kipas selama cooldown 60 detik
    finishSession(false);
    return;
  }

  // Kasus 2: Sedang dalam fase cooldown (baik pasca sesi DONE maupun FAULT)
  if (fanOn || fanOffAt != 0) {
    Serial.println(F("[STOP/RESET] Ditolak: Kipas pendingin masih aktif (cooldown)."));
    Serial.println(F("[SAFETY] Demi keselamatan termal, kipas dilarang dimatikan paksa hingga pendinginan selesai."));
    startBeeps(2);
    return;
  }

  // Kasus 3: Kondisi aman (pendinginan telah selesai atau sistem sudah IDLE)
  Serial.println(F("[STOP/RESET] Kondisi aman. Menjalankan reset ke status IDLE."));
  resetAll();
}

void onButton(int i) {
  if (i == 0) {
    Serial.println(F("[TOMBOL] Tombol MODE ditekan"));
    handleModeButton();
  } else if (i == 1) {
    Serial.println(F("[TOMBOL] Tombol Stop/Reset fisik ditekan"));
    handleStopReset();
  }
}

void readButtons() {
  for (int i = 0; i < 2; i++) {
    bool r = digitalRead(btns[i].pin);
    if (r != btns[i].lastRead) { btns[i].lastRead = r; btns[i].t = millis(); }
    if (millis() - btns[i].t > 50 && r != btns[i].stable) {
      btns[i].stable = r;
      if (r == LOW) onButton(i);   // ditekan
    }
  }
}

// ---------- Manajemen Jaringan Wi-Fi & NTP (Non-Blocking) ----------
void startWifiAttempt(int idx, unsigned long now) {
  if (WIFI_COUNT <= 0) return;
  if (idx < 0 || idx >= WIFI_COUNT) idx = 0;
  wifiIndex = idx;
  wifiInCooldown = false;
  lastNetTry = now;
  WiFi.disconnect(false);
  WiFi.begin(WIFI_LIST[wifiIndex].ssid, WIFI_LIST[wifiIndex].pass);
  Serial.printf("[WIFI] Mencoba prioritas %d/%d (indeks %d, timeout %lu ms)...\n",
                wifiIndex + 1, WIFI_COUNT, wifiIndex, WIFI_CONNECT_TIMEOUT_MS);
}

void handleNetwork() {
  bool isConnected = (WiFi.status() == WL_CONNECTED);

  if (isConnected) {
    if (!wifiWasConnected) {
      wifiWasConnected = true;
      wifiInCooldown = false;
      Serial.println(F("--------------------------------------------------"));
      Serial.printf("[WIFI] Berhasil terhubung (prioritas %d/%d, indeks %d)\n",
                    wifiIndex + 1, WIFI_COUNT, wifiIndex);
      Serial.print(F("[WIFI] IP Address: "));
      Serial.println(WiFi.localIP());
      Serial.print(F("[WIFI] RSSI      : "));
      Serial.print(WiFi.RSSI());
      Serial.println(F(" dBm"));
      Serial.println(F("--------------------------------------------------"));

      // Konfigurasi dan sinkronisasi NTP UTC
      configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER_PRIMARY, NTP_SERVER_SECONDARY);
      Serial.println(F("[NTP] Memulai sinkronisasi waktu UTC..."));
    }

    // Periksa status sinkronisasi waktu NTP jika sebelumnya belum tersinkron
    if (!ntpWasSynced && isTimeSynced()) {
      ntpWasSynced = true;
      char isoBuf[32];
      getIsoTimestamp(isoBuf, sizeof(isoBuf));
      Serial.print(F("[NTP] Waktu UTC tersinkronisasi: "));
      Serial.println(isoBuf);
    }
    return;
  }

  unsigned long now = millis();

  // Safety disconnect diproses terlebih dahulu sebelum percobaan reconnect apa pun
  if (wifiWasConnected) {
    wifiWasConnected = false;
    Serial.println(F("--------------------------------------------------"));
    Serial.printf("[WIFI] Koneksi terputus (status=%d, prioritas sebelumnya %d/%d)\n",
                  (int)WiFi.status(), wifiIndex + 1, WIFI_COUNT);
    Serial.println(F("--------------------------------------------------"));

    if (mqttClient.connected()) {
      mqttClient.disconnect();
    }

    // Safety rule: jika Wi-Fi terputus, heater dan UV harus segera dimatikan
    if (heaterOn || uvOn) {
      Serial.println(F("[SAFETY] Wi-Fi terputus saat heater/UV aktif -> Mematikan segera!"));
      heaterOn = false;
      setUV(false);
    } else {
      applyOutputs();
    }

    // Setelah safety diproses, mulai failover dari prioritas tertinggi (indeks 0)
    startWifiAttempt(0, now);
    return;
  }

  // Jika seluruh jaringan gagal, tunggu jeda 5 detik sebelum mengulang dari indeks 0
  if (wifiInCooldown) {
    if (now - lastNetTry >= WIFI_ALL_FAIL_WAIT_MS) {
      startWifiAttempt(0, now);
    }
    return;
  }

  // Timeout tetap 15 detik per Wi-Fi (termasuk WL_NO_SSID_AVAIL dan WL_CONNECT_FAILED)
  if (now - lastNetTry >= WIFI_CONNECT_TIMEOUT_MS) {
    Serial.printf("[WIFI] Timeout prioritas %d/%d (indeks %d, status=%d, durasi=%lu ms)\n",
                  wifiIndex + 1, WIFI_COUNT, wifiIndex, (int)WiFi.status(), now - lastNetTry);

    if (wifiIndex + 1 < WIFI_COUNT) {
      startWifiAttempt(wifiIndex + 1, now);
    } else {
      WiFi.disconnect(false);
      wifiInCooldown = true;
      lastNetTry = now;
      Serial.printf("[WIFI] Seluruh %d jaringan gagal. Menunggu %lu ms sebelum mengulang dari indeks 0...\n",
                    WIFI_COUNT, WIFI_ALL_FAIL_WAIT_MS);
    }
  }
}

// ---------- Manajemen Koneksi MQTT over TLS (Non-Blocking) ----------
void handleMqtt() {
  bool isConnected = mqttClient.connected();

  if (isConnected) {
    if (!mqttWasConnected) {
      mqttWasConnected = true;
      Serial.println(F("--------------------------------------------------"));
      Serial.println(F("[MQTT] Berhasil terhubung ke EMQX Cloud!"));
      Serial.printf("[MQTT] Client ID: %s | Broker: %s:%d\n", MQTT_CLIENT_ID, MQTT_HOST, MQTT_PORT);

      // Subscribe ke topic command MQTT dengan QoS 1
      if (mqttClient.subscribe(mqttTopicCommand, 1)) {
        Serial.printf("[MQTT] Berhasil subscribe ke: %s (QoS 1)\n", mqttTopicCommand);
      } else {
        Serial.printf("[MQTT] Gagal subscribe ke: %s\n", mqttTopicCommand);
      }

      if (mqttSafetyLatch) {
        Serial.println(F("[SAFETY LATCH] Latch aktif: Heater tetap terkunci OFF menunggu otorisasi cloud baru."));
      }
      Serial.println(F("--------------------------------------------------"));
    }
    mqttClient.loop();
    return;
  }

  // Jika koneksi MQTT terputus
  if (mqttWasConnected) {
    mqttWasConnected = false;
    Serial.println(F("--------------------------------------------------"));
    Serial.println(F("[MQTT] Koneksi terputus dari broker!"));
    Serial.println(F("--------------------------------------------------"));

    // Matikan UV-C seketika dan reset state agar tidak auto-ON saat reconnect
    setUV(false);

    // Jika sedang dalam status DRYING, segera aktifkan safety latch dan batalkan sesi
    if (state == DRYING) {
      abortSessionCloudDisconnect();
    }
  }

  // Hanya coba reconnect jika Wi-Fi terhubung dan NTP telah tersinkron
  if (WiFi.status() != WL_CONNECTED || !isTimeSynced()) {
    return;
  }

  unsigned long now = millis();
  if (now - lastMqttTry >= MQTT_RETRY_INTERVAL) {
    lastMqttTry = now;
    Serial.println(F("[MQTT] Mencoba menghubungkan ke EMQX Cloud (TLS)..."));

    // Menghubungkan menggunakan Client ID stabil, username dan password dari secrets.h
    if (mqttClient.connect(MQTT_CLIENT_ID, MQTT_USER, MQTT_PASS)) {
      // Event koneksi akan ditangani pada putaran loop berikutnya melalui edge check !mqttWasConnected
    } else {
      Serial.printf("[MQTT] Gagal terhubung, rc=%d. Mencoba lagi nanti...\n", mqttClient.state());
    }
  }
}

// ---------- Parser Sederhana & Waktu untuk MQTT Command ----------
bool extractJsonString(const char* json, const char* key, char* outVal, size_t maxLen) {
  if (!json || !key || !outVal || maxLen == 0) return false;
  size_t keyLen = strlen(key);
  const char* p = json;

  while (*p) {
    if (*p == '\"') {
      const char* keyStart = p + 1;
      const char* keyEnd = strchr(keyStart, '\"');
      if (!keyEnd) return false;
      size_t foundKeyLen = keyEnd - keyStart;
      if (foundKeyLen == keyLen && strncmp(keyStart, key, keyLen) == 0) {
        // Cocok dengan exact key. Sekarang cari ':'
        const char* colon = keyEnd + 1;
        while (*colon == ' ' || *colon == '\t' || *colon == '\r' || *colon == '\n') colon++;
        if (*colon == ':') {
          const char* valStart = colon + 1;
          while (*valStart == ' ' || *valStart == '\t' || *valStart == '\r' || *valStart == '\n') valStart++;
          if (*valStart == '\"') {
            valStart++; // Lewati kutip pembuka nilai string
            size_t i = 0;
            while (*valStart && *valStart != '\"' && i < maxLen - 1) {
              if (*valStart == '\\' && *(valStart + 1)) valStart++; // Lewati karakter escape
              outVal[i++] = *valStart++;
            }
            outVal[i] = '\0';
            return (*valStart == '\"');
          }
        }
      }
      p = keyEnd + 1;
    } else {
      p++;
    }
  }
  return false;
}

bool extractJsonInt(const char* json, const char* key, int* outVal) {
  if (!json || !key || !outVal) return false;
  size_t keyLen = strlen(key);
  const char* p = json;

  while (*p) {
    if (*p == '\"') {
      const char* keyStart = p + 1;
      const char* keyEnd = strchr(keyStart, '\"');
      if (!keyEnd) return false;
      size_t foundKeyLen = keyEnd - keyStart;
      if (foundKeyLen == keyLen && strncmp(keyStart, key, keyLen) == 0) {
        const char* colon = keyEnd + 1;
        while (*colon == ' ' || *colon == '\t' || *colon == '\r' || *colon == '\n') colon++;
        if (*colon == ':') {
          const char* valStart = colon + 1;
          while (*valStart == ' ' || *valStart == '\t' || *valStart == '\r' || *valStart == '\n') valStart++;
          if (*valStart == '\"') return false; // nilai adalah string, bukan integer
          char* endp = nullptr;
          long val = strtol(valStart, &endp, 10);
          if (endp == valStart) return false;
          *outVal = (int)val;
          return true;
        }
      }
      p = keyEnd + 1;
    } else {
      p++;
    }
  }
  return false;
}

bool extractJsonBool(const char* json, const char* key, bool* outVal) {
  if (!json || !key || !outVal) return false;
  size_t keyLen = strlen(key);
  const char* p = json;

  while (*p) {
    if (*p == '\"') {
      const char* keyStart = p + 1;
      const char* keyEnd = strchr(keyStart, '\"');
      if (!keyEnd) return false;
      size_t foundKeyLen = keyEnd - keyStart;
      if (foundKeyLen == keyLen && strncmp(keyStart, key, keyLen) == 0) {
        const char* colon = keyEnd + 1;
        while (*colon == ' ' || *colon == '\t' || *colon == '\r' || *colon == '\n') colon++;
        if (*colon == ':') {
          const char* valStart = colon + 1;
          while (*valStart == ' ' || *valStart == '\t' || *valStart == '\r' || *valStart == '\n') valStart++;
          if (strncmp(valStart, "true", 4) == 0) {
            *outVal = true;
            return true;
          } else if (strncmp(valStart, "false", 5) == 0) {
            *outVal = false;
            return true;
          }
          return false;
        }
      }
      p = keyEnd + 1;
    } else {
      p++;
    }
  }
  return false;
}

time_t parseIsoTimestamp(const char* isoStr) {
  if (!isoStr || strlen(isoStr) < 19) return 0;
  int year, month, day, hour, min, sec;
  if (sscanf(isoStr, "%d-%d-%dT%d:%d:%d", &year, &month, &day, &hour, &min, &sec) < 6) {
    return 0;
  }
  if (year < 2024 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 ||
      hour < 0 || hour > 23 || min < 0 || min > 59 || sec < 0 || sec > 60) {
    return 0;
  }

  // Validasi jumlah hari sesuai bulan dan tahun kabisat
  bool isLeap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
  int maxDay = 31;
  if (month == 4 || month == 6 || month == 9 || month == 11) {
    maxDay = 30;
  } else if (month == 2) {
    maxDay = isLeap ? 29 : 28;
  }
  if (day > maxDay) {
    return 0;
  }

  // Konversi UTC ke Unix epoch (detik sejak 1970-01-01 00:00:00 UTC) tanpa dependensi timegm() / mktime()
  long leapDaysBeforeYear = ((year - 1) / 4) - ((year - 1) / 100) + ((year - 1) / 400) - 477;
  long days = (long)(year - 1970) * 365L + leapDaysBeforeYear;

  static const int daysBeforeMonth[12] = {
    0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334
  };
  days += daysBeforeMonth[month - 1];
  if (month > 2 && isLeap) {
    days += 1;
  }
  days += (day - 1);

  return (time_t)((int64_t)days * 86400LL + (int64_t)hour * 3600LL + (int64_t)min * 60LL + (int64_t)sec);
}

// ---------- Pengiriman ACK MQTT (Fase 2B-2) ----------
bool sendAck(const char* commandId, const char* sessionId, const char* status, const char* errorMsg = nullptr) {
  if (!mqttClient.connected() || !commandId || strlen(commandId) == 0) {
    Serial.println(F("[ACK] Gagal mengirim: MQTT tidak terhubung atau commandId kosong"));
    return false;
  }

  char isoTime[32];
  if (!getIsoTimestamp(isoTime, sizeof(isoTime))) {
    Serial.println(F("[ACK] Gagal mengirim: Timestamp waktu UTC belum tersinkronisasi"));
    return false;
  }

  ackSeq++;
  char ackId[48];
  snprintf(ackId, sizeof(ackId), "ack-%lu-%lu", (unsigned long)time(nullptr), ackSeq);

  char sSession[48];
  if (sessionId && strlen(sessionId) > 0 && strcmp(sessionId, "null") != 0) {
    snprintf(sSession, sizeof(sSession), "\"%s\"", sessionId);
  } else {
    snprintf(sSession, sizeof(sSession), "null");
  }

  char payload[512];
  int len = 0;
  if (errorMsg && strlen(errorMsg) > 0) {
    len = snprintf(
      payload,
      sizeof(payload),
      "{\"schema_version\":1,\"ack_id\":\"%s\",\"device_id\":\"%s\",\"command_id\":\"%s\","
      "\"status\":\"%s\",\"acknowledged_at\":\"%s\",\"session_id\":%s,\"error\":\"%s\"}",
      ackId,
      MQTT_CLIENT_ID,
      commandId,
      status,
      isoTime,
      sSession,
      errorMsg
    );
  } else {
    len = snprintf(
      payload,
      sizeof(payload),
      "{\"schema_version\":1,\"ack_id\":\"%s\",\"device_id\":\"%s\",\"command_id\":\"%s\","
      "\"status\":\"%s\",\"acknowledged_at\":\"%s\",\"session_id\":%s}",
      ackId,
      MQTT_CLIENT_ID,
      commandId,
      status,
      isoTime,
      sSession
    );
  }

  if (len > 0 && len < (int)sizeof(payload)) {
    // Publish ACK dengan retain false (PubSubClient publish menggunakan QoS 0)
    bool published = mqttClient.publish(mqttTopicAck, (const uint8_t*)payload, (unsigned int)len, false);
    if (published) {
      Serial.printf("[ACK] Terkirim (%d bytes) status: %s | cmd: %s\n", len, status, commandId);
      return true;
    } else {
      Serial.printf("[ACK] Gagal mengirim paket MQTT untuk cmd: %s (publish error)\n", commandId);
      return false;
    }
  } else {
    Serial.printf("[ACK] Error: Buffer payload terpotong untuk cmd: %s\n", commandId);
    return false;
  }
}

// ---------- Callback Penanganan Command MQTT Masuk ----------
void handleMqttMessage(char* topic, byte* payloadBytes, unsigned int length) {
  if (!topic || strcmp(topic, mqttTopicCommand) != 0 || length == 0) {
    return;
  }

  // Siapkan string null-terminated dari payload
  char json[1024];
  if (length >= sizeof(json)) {
    Serial.println(F("[CMD] Payload terlalu besar, diabaikan"));
    return;
  }
  memcpy(json, payloadBytes, length);
  json[length] = '\0';

  Serial.println(F("=================================================="));
  Serial.print(F("[CMD] Command MQTT diterima: "));
  Serial.println(json);

  // 1. Ekstraksi command_id
  char cmdId[48];
  if (!extractJsonString(json, "command_id", cmdId, sizeof(cmdId)) || strlen(cmdId) == 0) {
    Serial.println(F("[CMD] Ditolak: command_id tidak valid"));
    return; // Tanpa command_id valid, ACK tidak dapat dikaitkan
  }

  // 2. Ekstraksi session_id
  char cmdSessionId[48] = "";
  bool hasSessionId = extractJsonString(json, "session_id", cmdSessionId, sizeof(cmdSessionId));

  // 3. Cek deduplikasi command melalui cache buffer multi-entry
  const char* cachedStatus = findCachedAck(cmdId);
  if (cachedStatus != nullptr) {
    Serial.printf("[CMD] Duplikat terdeteksi (%s), mengirim ulang ACK status: %s\n", cmdId, cachedStatus);
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, cachedStatus);
    return;
  }

  // 4. Validasi sinkronisasi waktu NTP
  if (!isTimeSynced()) {
    Serial.println(F("[CMD] Ditolak: Waktu sistem NTP belum tersinkronisasi"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "NTP time not synchronized");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  // 5. Validasi schema_version
  int schemaVer = 0;
  if (!extractJsonInt(json, "schema_version", &schemaVer) || schemaVer != 1) {
    Serial.println(F("[CMD] Ditolak: schema_version tidak didukung"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Unsupported schema_version");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  // 6. Validasi device_id
  char devId[48];
  if (!extractJsonString(json, "device_id", devId, sizeof(devId)) || strcmp(devId, MQTT_CLIENT_ID) != 0) {
    Serial.println(F("[CMD] Ditolak: device_id tidak cocok"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Device ID mismatch");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  // 7. Validasi issued_at dan expires_at
  char issuedAtStr[32];
  if (!extractJsonString(json, "issued_at", issuedAtStr, sizeof(issuedAtStr))) {
    Serial.println(F("[CMD] Ditolak: issued_at tidak ada"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Missing issued_at");
    recordCommandAck(cmdId, "rejected");
    return;
  }
  time_t issueTime = parseIsoTimestamp(issuedAtStr);
  time_t nowTime = time(nullptr);
  if (issueTime == 0) {
    Serial.println(F("[CMD] Ditolak: issued_at tidak valid"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Invalid issued_at timestamp");
    recordCommandAck(cmdId, "rejected");
    return;
  }
  // Toleransi kemajuan waktu di masa depan maksimal 5 detik
  if (issueTime > nowTime + 5) {
    Serial.println(F("[CMD] Ditolak: issued_at terlalu jauh di masa depan"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "issued_at is too far in future");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  char expiresAtStr[32];
  if (!extractJsonString(json, "expires_at", expiresAtStr, sizeof(expiresAtStr))) {
    Serial.println(F("[CMD] Ditolak: expires_at tidak ada"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Missing expires_at");
    recordCommandAck(cmdId, "rejected");
    return;
  }
  time_t expiryTime = parseIsoTimestamp(expiresAtStr);
  if (expiryTime == 0) {
    Serial.println(F("[CMD] Ditolak: expires_at tidak valid"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Invalid expires_at timestamp");
    recordCommandAck(cmdId, "rejected");
    return;
  }
  if (nowTime > expiryTime) {
    Serial.println(F("[CMD] Ditolak: Command sudah kedaluwarsa"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Command expired");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  // 8. Ekstraksi type
  char cmdType[32];
  if (!extractJsonString(json, "type", cmdType, sizeof(cmdType))) {
    Serial.println(F("[CMD] Ditolak: type tidak ada"));
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Missing type");
    recordCommandAck(cmdId, "rejected");
    return;
  }

  // 9. Penanganan Eksekusi Command
  if (strcmp(cmdType, "start_drying") == 0) {
    // Validasi session_id wajib untuk start_drying
    if (!hasSessionId || strlen(cmdSessionId) == 0) {
      Serial.println(F("[CMD] Ditolak: start_drying wajib menyertakan session_id valid"));
      sendAck(cmdId, nullptr, "rejected", "Missing session_id for start_drying");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Proteksi anti-start ganda: tolak jika proses pengeringan sedang aktif
    if (state == DRYING) {
      Serial.println(F("[CMD] Ditolak: Sesi pengeringan sedang berjalan"));
      sendAck(cmdId, cmdSessionId, "rejected", "Drying session already in progress");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Proteksi rekonsiliasi: tolak jika masih ada sesi lama yang belum sempat mengirimkan telemetri terminal
    if (state == DONE && strlen(currentSessionId) > 0 && !terminalTelemetrySent) {
      Serial.printf("[CMD] Ditolak: Sesi lama '%s' belum direkonsiliasi oleh Cloud (telemetri terminal belum terkirim)\n", currentSessionId);
      sendAck(cmdId, cmdSessionId, "rejected", "Previous session terminal telemetry not yet sent");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Validasi proteksi sensor error, overheat, dan kesehatan sensor lokal
    if (state == ERROR_SENSOR || state == OVERHEAT || !isSensorHealthy()) {
      Serial.printf("[CMD] Ditolak: Sensor tidak sehat atau sistem dalam kondisi fault (state=%s, dsFail=%d/%d, dhtFail=%d/%d)\n",
                    STATE_NAME[state], dsFail, SENSOR_FAIL_MAX, dhtFail, SENSOR_FAIL_MAX);
      sendAck(cmdId, cmdSessionId, "rejected", "Sensors not healthy or system in fault state");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Validasi target suhu
    int tempTarget = 0;
    if (!extractJsonInt(json, "temperature_target", &tempTarget) || (tempTarget != 45 && tempTarget != 50)) {
      Serial.printf("[CMD] Ditolak: Target suhu tidak valid (%d)\n", tempTarget);
      sendAck(cmdId, cmdSessionId, "rejected", "Invalid temperature_target. Must be 45 or 50");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Jalankan startDrying() dan verifikasi hasilnya
    // Latch hanya boleh dibuka sementara untuk eksekusi startDrying terotorisasi
    mqttSafetyLatch = false;
    startDrying((float)tempTarget);

    if (state == DRYING) {
      // Sesi berhasil berjalan: tetapkan session ID baru
      strncpy(currentSessionId, cmdSessionId, sizeof(currentSessionId) - 1);
      currentSessionId[sizeof(currentSessionId) - 1] = '\0';
      terminalTelemetrySent = false;
      Serial.printf("[CMD] start_drying BERHASIL: Target %d C, Session: %s\n", tempTarget, currentSessionId);
      sendAck(cmdId, currentSessionId, "applied");
      recordCommandAck(cmdId, "applied");
      sendTelemetry(); // Segera kirim snapshot telemetri awal
    } else {
      // Start gagal (misal tertahan oleh fault lokal): pasang kembali latch dan kirim failed
      mqttSafetyLatch = true;
      heaterOn = false;
      applyOutputs();
      Serial.println(F("[CMD] start_drying GAGAL: State tidak bertransisi ke DRYING"));
      sendAck(cmdId, cmdSessionId, "failed", "startDrying execution failed");
      recordCommandAck(cmdId, "failed");
    }

  } else if (strcmp(cmdType, "stop_drying") == 0) {
    // Validasi session_id untuk stop_drying
    if (!hasSessionId || strlen(cmdSessionId) == 0) {
      Serial.println(F("[CMD] Ditolak: stop_drying wajib menyertakan session_id"));
      sendAck(cmdId, nullptr, "rejected", "Missing session_id for stop_drying");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Session ID harus cocok dengan sesi aktif saat ini
    if (strlen(currentSessionId) == 0 || strcmp(cmdSessionId, currentSessionId) != 0) {
      Serial.printf("[CMD] Ditolak: session_id stop ('%s') tidak cocok dengan sesi aktif ('%s')\n", cmdSessionId, currentSessionId);
      sendAck(cmdId, cmdSessionId, "rejected", "session_id mismatch");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Stop terotorisasi: matikan pemanas dan jalankan cooldown kipas
    Serial.println(F("[CMD] stop_drying DITERAPKAN: Menghentikan pemanas dan menjalankan cooldown"));
    finishSession(false);

    sendAck(cmdId, currentSessionId, "applied");
    recordCommandAck(cmdId, "applied");
    sendTelemetry(); // Segera kirim status DONE ke Cloud

  } else if (strcmp(cmdType, "set_mode") == 0) {
    // Catatan: set_mode TIDAK membuka mqttSafetyLatch
    int tempTarget = 0;
    if (!extractJsonInt(json, "temperature_target", &tempTarget) || (tempTarget != 45 && tempTarget != 50)) {
      Serial.printf("[CMD] Ditolak: Target suhu tidak valid (%d)\n", tempTarget);
      sendAck(cmdId, hasSessionId ? cmdSessionId : currentSessionId, "rejected", "Invalid temperature_target");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    targetC = (float)tempTarget;
    Serial.printf("[CMD] set_mode DITERAPKAN: Target disesuaikan ke %d C\n", tempTarget);
    sendAck(cmdId, hasSessionId ? cmdSessionId : currentSessionId, "applied");
    recordCommandAck(cmdId, "applied");

  } else if (strcmp(cmdType, "set_uv") == 0) {
    // Validasi data.enabled sebagai boolean
    bool uvTarget = false;
    if (!extractJsonBool(json, "enabled", &uvTarget)) {
      Serial.println(F("[CMD] Ditolak: data.enabled (boolean) tidak ditemukan"));
      sendAck(cmdId, hasSessionId ? cmdSessionId : currentSessionId, "rejected", "Missing or invalid enabled field");
      recordCommandAck(cmdId, "rejected");
      return;
    }

    // Jika perintah meminta ON (enabled == true):
    if (uvTarget) {
      // 1. Validasi: UV-C hanya boleh ON pada status DRYING
      if (state != DRYING) {
        Serial.printf("[CMD] Ditolak: UV-C hanya dapat dinyalakan pada status DRYING (state saat ini: %s)\n", STATE_NAME[state]);
        sendAck(cmdId, hasSessionId ? cmdSessionId : currentSessionId, "rejected", "UV-C can only be turned ON during DRYING state");
        recordCommandAck(cmdId, "rejected");
        return;
      }

      // 2. Validasi session_id harus ada dan cocok dengan sesi aktif saat ini
      if (!hasSessionId || strlen(cmdSessionId) == 0 || strlen(currentSessionId) == 0 || strcmp(cmdSessionId, currentSessionId) != 0) {
        Serial.printf("[CMD] Ditolak: session_id set_uv ('%s') tidak cocok dengan sesi aktif ('%s')\n", cmdSessionId, currentSessionId);
        sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "session_id mismatch");
        recordCommandAck(cmdId, "rejected");
        return;
      }
    } else {
      // Jika perintah meminta OFF: jika menyertakan session_id dan ada sesi aktif, pastikan tidak bentrok
      if (hasSessionId && strlen(cmdSessionId) > 0 && strlen(currentSessionId) > 0 && strcmp(cmdSessionId, currentSessionId) != 0) {
        Serial.printf("[CMD] Ditolak: session_id set_uv ('%s') tidak cocok dengan sesi aktif ('%s')\n", cmdSessionId, currentSessionId);
        sendAck(cmdId, cmdSessionId, "rejected", "session_id mismatch");
        recordCommandAck(cmdId, "rejected");
        return;
      }
    }

    // Terapkan perintah UV-C
    setUV(uvTarget);
    Serial.printf("[CMD] set_uv DITERAPKAN: Lampu UV-C %s\n", uvTarget ? "ON" : "OFF");
    sendAck(cmdId, hasSessionId ? cmdSessionId : currentSessionId, "applied");
    recordCommandAck(cmdId, "applied");
    sendTelemetry(); // Segera kirim snapshot telemetri terupdate

  } else {
    Serial.printf("[CMD] Ditolak: Tipe perintah tidak dikenal '%s'\n", cmdType);
    sendAck(cmdId, hasSessionId ? cmdSessionId : nullptr, "rejected", "Unknown command type");
    recordCommandAck(cmdId, "rejected");
  }
}

// ---------- Pengiriman Telemetry MQTT (Fase 2B-1) ----------
void sendTelemetry() {
  if (!mqttClient.connected() || !isTimeSynced()) {
    return;
  }

  char isoTime[32];
  if (!getIsoTimestamp(isoTime, sizeof(isoTime))) {
    return;
  }

  telemetrySeq++;
  char messageId[48];
  snprintf(messageId, sizeof(messageId), "tel-%lu-%lu", (unsigned long)time(nullptr), telemetrySeq);

  // Format sensor: pastikan nilai invalid/NaN dikirim sebagai null, bukan NaN/Infinity
  char sTemp[16];
  if (isnan(tempDht) || isinf(tempDht)) {
    snprintf(sTemp, sizeof(sTemp), "null");
  } else {
    snprintf(sTemp, sizeof(sTemp), "%.1f", tempDht);
  }

  char sRh[16];
  if (isnan(rh) || isinf(rh)) {
    snprintf(sRh, sizeof(sRh), "null");
  } else {
    snprintf(sRh, sizeof(sRh), "%.1f", rh);
  }

  char sHeaterTemp[16];
  if (isnan(tempC) || isinf(tempC)) {
    snprintf(sHeaterTemp, sizeof(sHeaterTemp), "null");
  } else {
    snprintf(sHeaterTemp, sizeof(sHeaterTemp), "%.1f", tempC);
  }

  // Format status aktuator sebenarnya (sesuai safety rule di applyOutputs)
  bool wifiOk = (WiFi.status() == WL_CONNECTED);
  bool mqttOk = mqttClient.connected();
  bool actualHeater = heaterOn && fanOn && (state == DRYING) && wifiOk && mqttOk && !mqttSafetyLatch;
  bool actualUv = uvOn && (state == DRYING) && wifiOk && mqttOk;

  // Format target suhu: angka 45/50 atau null
  char sTarget[16];
  if (state == DRYING && targetC > 0) {
    snprintf(sTarget, sizeof(sTarget), "%.0f", targetC);
  } else {
    snprintf(sTarget, sizeof(sTarget), "null");
  }

  // Format session_id: "UUID" atau null
  char sSession[48];
  if (strlen(currentSessionId) > 0) {
    snprintf(sSession, sizeof(sSession), "\"%s\"", currentSessionId);
  } else {
    snprintf(sSession, sizeof(sSession), "null");
  }

  // Rakit payload JSON v1
  char payload[512];
  int len = snprintf(
    payload,
    sizeof(payload),
    "{\"schema_version\":1,\"message_id\":\"%s\",\"device_id\":\"%s\",\"measured_at\":\"%s\","
    "\"sensors\":{\"temperature\":%s,\"humidity\":%s,\"heater_temperature\":%s},"
    "\"actuators\":{\"heater\":%s,\"fan\":%s,\"uv\":%s,\"buzzer\":%s},"
    "\"state\":{\"system\":\"%s\",\"temperature_target\":%s},"
    "\"session_id\":%s}",
    messageId,
    MQTT_CLIENT_ID,
    isoTime,
    sTemp,
    sRh,
    sHeaterTemp,
    actualHeater ? "true" : "false",
    fanOn ? "true" : "false",
    actualUv ? "true" : "false",
    (buzOn || beepsLeft > 0) ? "true" : "false",
    STATE_NAME[state],
    sTarget,
    sSession
  );

  if (len > 0 && len < (int)sizeof(payload)) {
    // Publish dengan QoS 1 dan retain false
    bool published = mqttClient.publish(mqttTopicTelemetry, (const uint8_t*)payload, (unsigned int)len, false);
    if (published) {
      Serial.printf("[TELEMETRY] Terkirim (%d bytes) ke %s\n", len, mqttTopicTelemetry);
      if (state == DONE && strlen(currentSessionId) > 0) {
        terminalTelemetrySent = true;
        // Jika cooldown kipas sudah selesai saat telemetri terminal terkirim, kita bisa transisi ke IDLE
        if (fanOffAt == 0 && !fanOn) {
          goIdle();
        }
      }
    } else {
      Serial.println(F("[TELEMETRY] Gagal mengirim paket MQTT (publish error)"));
    }
  } else {
    Serial.println(F("[TELEMETRY] Error: Buffer payload terpotong"));
  }
}

// ---------- Setup & Loop ----------
void setup() {
  Serial.begin(115200);

  // 1. Pastikan seluruh relay berada pada kondisi OFF saat awal startup
  relayWrite(PIN_HEATER, false);
  relayWrite(PIN_FAN, false);
  relayWrite(PIN_UV, false);

  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  digitalWrite(PIN_LED, LOW);
  digitalWrite(PIN_BUZZER, LOW);

  pinMode(PIN_BTN_MODE, INPUT_PULLUP);
  pinMode(PIN_BTN_RESET, INPUT_PULLUP);

  dht.begin();
  ds.begin();
  ds.setResolution(10);

  // 2. Inisialisasi Wi-Fi Station non-blocking (kredensial dari secrets.h)
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  startWifiAttempt(0, millis());

  // 3. Konfigurasi TLS Client dengan Root CA & Pengaturan MQTT Client
  tlsClient.setCACert(ROOT_CA_CERT);
  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setBufferSize(1024); // Alokasi buffer paket MQTT minimal 1024 byte
  mqttClient.setCallback(handleMqttMessage); // Pasang callback penanganan command masuk

  // Format topic MQTT (telemetry, command, ack, request)
  snprintf(mqttTopicTelemetry, sizeof(mqttTopicTelemetry), "shoe-dryer/v1/%s/telemetry", MQTT_CLIENT_ID);
  snprintf(mqttTopicCommand, sizeof(mqttTopicCommand), "shoe-dryer/v1/%s/command", MQTT_CLIENT_ID);
  snprintf(mqttTopicAck, sizeof(mqttTopicAck), "shoe-dryer/v1/%s/ack", MQTT_CLIENT_ID);
  snprintf(mqttTopicRequest, sizeof(mqttTopicRequest), "shoe-dryer/v1/%s/request", MQTT_CLIENT_ID);

  delay(1500);       // DHT11 butuh waktu awal untuk stabil
  sensorTick();      // Pembacaan sensor pertama kali

  Serial.println(F("=================================================="));
  Serial.println(F(" IoT Shoe Dryer - Firmware Fase 2A (MQTT over TLS)"));
  Serial.println(F(" Status: IDLE | Aktuator Terkunci OFF             "));
  Serial.println(F("=================================================="));
  printHelp();
}

void loop() {
  handleNetwork();
  handleMqtt();
  readButtons();
  handleSerial();

  unsigned long now = millis();

  // Polling sensor secara berkala
  if (now - lastSensor >= SENSOR_MS) {
    lastSensor = now;
    sensorTick();
  }

  // Pengiriman telemetri periodik ke MQTT Cloud (interval 5000 ms non-blocking)
  if (now - lastTelemetry >= TELEMETRY_MS) {
    lastTelemetry = now;
    sendTelemetry();
  }

  // Batas waktu sesi total 3 jam (fail-safe lokal)
  if (state == DRYING && now - sessionStart >= SESSION_MAX_MS) {
    finishSession(false);
  }

  // Kipas pendinginan darurat / cooldown pasca sesi
  if (fanOffAt != 0 && now >= fanOffAt && (state == DONE || state == ERROR_SENSOR || state == OVERHEAT)) {
    fanOn = false;
    fanOffAt = 0;
    applyOutputs();
    if (state == DONE) {
      // Jika telemetri terminal sudah terkirim atau tidak ada sesi lama, transisi aman ke IDLE
      if (terminalTelemetrySent || strlen(currentSessionId) == 0) {
        goIdle();
      }
    }
  }

  // UV-C otomatis mati setelah batas durasi 30 menit
  if (uvOn && now - uvStart >= UV_MAX_MS) {
    setUV(false);
    sendTelemetry(); // Segera kirim update telemetri saat UV-C mati otomatis
  }

  updateBuzzer();
  updateLed();
}
