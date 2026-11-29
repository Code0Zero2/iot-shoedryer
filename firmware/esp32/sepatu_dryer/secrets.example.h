#ifndef SECRETS_H
#define SECRETS_H

// Konfigurasi Wi-Fi (Salin file ini menjadi secrets.h dan sesuaikan dengan kredensial jaringan Anda)
// Urutan entri pada WIFI_NETWORKS menentukan prioritas koneksi (indeks 0 dicoba pertama).
#define WIFI_SSID "NAMA_WIFI_ANDA"
#define WIFI_PASS "PASSWORD_WIFI_ANDA"

#define WIFI_NETWORKS \
  { WIFI_SSID, WIFI_PASS } \
  /* , { "NAMA_WIFI_CADANGAN", "PASSWORD_WIFI_CADANGAN" } */

// Konfigurasi MQTT Broker (EMQX Cloud over TLS)
#define MQTT_HOST "ma17f81f.ala.asia-southeast1.emqxsl.com"
#define MQTT_PORT 8883
#define MQTT_USER "ISI_USERNAME_MQTT"
#define MQTT_PASS "ISI_PASSWORD_MQTT"

#endif // SECRETS_H
