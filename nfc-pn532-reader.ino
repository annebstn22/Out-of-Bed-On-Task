#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_PN532.h>
#include <time.h>

#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define SUPABASE_FUNCTION_URL ""
#define DEVICE_TOKEN ""

#define PN532_IRQ 4
#define PN532_RESET 5
#define I2C_SDA 21
#define I2C_SCL 22

Adafruit_PN532 nfc(PN532_IRQ, PN532_RESET);
String lastUid;
unsigned long lastScanMs = 0;
const unsigned long RESCAN_DELAY_MS = 3000;

String makeEventId() {
  return String((uint32_t)esp_random(), HEX) + "-" + String(millis());
}

String isoNow() {
  struct tm t;
  if (!getLocalTime(&t, 1000)) return "";
  char buf[25];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &t);
  return String(buf);
}

String uidToString(const uint8_t *uid, uint8_t uidLength) {
  String result;
  result.reserve(uidLength * 2);
  for (uint8_t i = 0; i < uidLength; i++) {
    if (uid[i] < 0x10) result += "0";
    result += String(uid[i], HEX);
  }
  result.toUpperCase();
  return result;
}

bool sendScan(const String &uid) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("NFC scan not sent: Wi-Fi unavailable");
    return false;
  }

  WiFiClientSecure client;
  client.setInsecure(); // Temporary prototype only; 

  HTTPClient http;
  if (!http.begin(client, SUPABASE_FUNCTION_URL)) {
    Serial.println("Could not start HTTPS request");
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-token", DEVICE_TOKEN);

  String body = "{\"event_id\":\"" + makeEventId() +
               "\",\"tag_uid\":\"" + uid +
               "\",\"occurred_at\":\"" + isoNow() + "\"}";

  int code = http.POST(body);
  String response = http.getString();
  Serial.printf("NFC event HTTP %d: %s\n", code, response.c_str());
  http.end();
  return code >= 200 && code < 300;
}

void setup() {
  Serial.begin(115200);
  delay(300);

  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setClock(100000);

  nfc.begin();
  uint32_t version = nfc.getFirmwareVersion();
  if (!version) {
    Serial.println("PN532 not found: check wiring and I2C mode");
    while (true) delay(1000);
  }

  Serial.printf("Found PN5%02X, firmware %d.%d\n",
                (version >> 24) & 0xFF,
                (version >> 16) & 0xFF,
                (version >> 8) & 0xFF);
  nfc.SAMConfig();

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to Wi-Fi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();
  Serial.println(WiFi.localIP());

  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  Serial.println("Ready for NFC tags.");
}

void loop() {
  uint8_t uid[7];
  uint8_t uidLength = 0;

  bool found = nfc.readPassiveTargetID(
    PN532_MIFARE_ISO14443A,
    uid,
    &uidLength,
    500
  );

  if (!found) return;

  String uidText = uidToString(uid, uidLength);
  unsigned long now = millis();
  if (uidText == lastUid && now - lastScanMs < RESCAN_DELAY_MS) return;

  lastUid = uidText;
  lastScanMs = now;
  Serial.println("Detected UID: " + uidText);
  sendScan(uidText);
  delay(1000);
}
