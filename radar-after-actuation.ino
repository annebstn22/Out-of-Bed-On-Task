
#include <WiFi.h>              // connects the ESP32 to WiFi
#include <WiFiClientSecure.h>  // makes encrypted HTTPS connections
#include <HTTPClient.h>        // simplifies sending HTTP requests like POST
#include <PubSubClient.h>      // MQTT client (Library Manager: "PubSubClient" by Nick O'Leary)
#include <ESPmDNS.h>           // finds the Mac on the home network by name, even if its IP changes
#include <ld2410.h>            // talks to the radar and decodes its data
#include <time.h>              // clock functions (NTP time, date formatting)

const char* WIFI_SSID = "";
const char* WIFI_PASS = "";
const char* SUPABASE_URL = "";
const char* SUPABASE_KEY = "";

// ---------- MQTT (the IoT link to the laptop) ----------
// The broker (Mosquitto) runs on the Mac. Use the Mac's "Local hostname" WITHOUT ".local"
// (System Settings > General > Sharing, at the bottom).
const char* MQTT_HOST   = "macbook-pro-5";
const int   MQTT_PORT   = 1883;
const char* TOPIC_STATE = "anne/bed/state";              // must match the laptop script
// Messages published (retained, so the laptop gets the latest state as soon as it connects):
//   "in_bed"  -> laptop dims and holds brightness down
//   "away"    -> laptop restores brightness
//   "offline" -> sent by the broker if the ESP32 drops off (Last Will), laptop restores

// ---------- Bed zone (tune these with the Serial Monitor distance readout) ----------
const int BED_MIN_CM    = 170;   // closest edge of the bed, as seen from the radar (1.70 m)
const int BED_MAX_CM    = 250;   // farthest edge of the bed (2.50 m)
const int ENTER_SECONDS = 5;     // must be in the zone this long before dimming
const int EXIT_SECONDS  = 2;     // must be out of the zone this long before releasing

ld2410 radar;
WiFiClient mqttNet;
PubSubClient mqtt(mqttNet);

#define RADAR_RX 16   // ESP32 RX2 <- sensor TX
#define RADAR_TX 17   // ESP32 TX2 -> sensor RX
#define BUTTON_PIN 0  // BOOT button on most ESP32 dev boards

const int BATCH_SIZE = 10; // nb of readings to collect before sending request
const int MAX_BUFFERED = 60; // most readings held while offline, oldest are dropped beyond this

String batch = "["; // start of JSON text
int count = 0; // nb readings in current batch
unsigned long lastSample = 0; // time of last reading in milliseconds

bool recording = false;       // true only between start and stop
unsigned long sessionId = 0;  // start time (Unix seconds) of the current recording run
int lastButton = HIGH;        // previous button state, to detect a new press
unsigned long lastPress = 0;  // time of last press, to ignore button bounce

bool inBed = false;               // current published state
int zoneCounter = 0;              // seconds the reading has disagreed with inBed
unsigned long lastZoneCheck = 0;  // time of last zone check

// Fetch time from ESP32 clock
String isoNow() {
  struct tm t; getLocalTime(&t);
  char buf[25]; strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &t);
  return String(buf);
}

// Turns true/false into the JSON words "true"/"false" (Postgres rejects 1/0 for booleans)
const char* b(bool v) { return v ? "true" : "false"; }

// ---------- MQTT ----------
void publishState() {
  if (mqtt.connected()) mqtt.publish(TOPIC_STATE, inBed ? "in_bed" : "away", true);   // retained
}

// Keeps the MQTT connection alive without blocking the loop
void ensureMqtt() {
  if (mqtt.connected()) { mqtt.loop(); return; }
  static unsigned long lastTry = 0;
  if (WiFi.status() != WL_CONNECTED || millis() - lastTry < 5000) return;
  lastTry = millis();
  IPAddress ip = MDNS.queryHost(MQTT_HOST, 1500);   // look up the Mac's current IP
  if (ip == IPAddress(0, 0, 0, 0)) { Serial.println("Mac not found on network"); return; }
  mqtt.setServer(ip, MQTT_PORT);
  String id = "esp32-bed-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  // Last Will: if the ESP32 vanishes, the broker publishes "offline" so the laptop isn't stuck dim
  if (mqtt.connect(id.c_str(), nullptr, nullptr, TOPIC_STATE, 1, true, "offline")) {
    Serial.println("MQTT connected");
    publishState();
  }
}

// ---------- Bed detection ----------
// Distance (cm) of the person, or -1 if nobody detected.
// The LD2410 has no single "distance": it reports one for a moving target and one for a still
// target, so take whichever it currently has (lying in bed usually only shows as "still").
int targetDistance() {
  if (radar.stationaryTargetDetected()) return radar.stationaryTargetDistance();
  if (radar.movingTargetDetected())     return radar.movingTargetDistance();
  return -1;
}

// Runs once a second; only changes state after the reading has held steady (hysteresis)
void updateZone() {
  int d = targetDistance();
  bool inZoneNow = (d >= BED_MIN_CM && d <= BED_MAX_CM);
  Serial.printf("distance=%d cm  inZone=%d  state=%s\n", d, inZoneNow, inBed ? "in_bed" : "away");

  if (inZoneNow != inBed) zoneCounter++; else zoneCounter = 0;
  int needed = inBed ? EXIT_SECONDS : ENTER_SECONDS;
  if (zoneCounter >= needed) {
    inBed = inZoneNow;
    zoneCounter = 0;
    Serial.printf(">>> state changed: %s\n", inBed ? "in_bed" : "away");
    publishState();
  }
}

// ---------- Supabase logging ----------
// Sends the batch to Supabase; returns true only if it was saved (201)
bool flushBatch() {
  if (WiFi.status() != WL_CONNECTED) return false;   // keep the batch, try again later
  String body = batch + "]";                          // close the JSON list on a copy
  WiFiClientSecure client; client.setInsecure();   // fine for a prototype
  HTTPClient http;
  http.begin(client, SUPABASE_URL);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Prefer", "return=minimal");
  int code = http.POST(body);
  Serial.printf("POST -> %d\n", code);
  http.end();
  if (code == 201) { batch = "["; count = 0; return true; }   // only clear on success
  return false;                                               // failed: rows stay for retry
}

// Begin a new recording run with a fresh session id
void startRecording() {
  batch = "["; count = 0;                       // discard anything left over
  sessionId = (unsigned long)time(nullptr);     // current Unix time identifies this run
  recording = true;
  Serial.printf("Recording started, session %lu\n", sessionId);
}

// End the run, sending any partial batch first
void stopRecording() {
  if (count > 0) flushBatch();
  recording = false;
  Serial.println("Recording stopped");
}

// Checks the Serial Monitor ('s' = start, 'x' = stop) and the BOOT button (toggle)
void handleControls() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == 's' && !recording) startRecording();
    else if (c == 'x' && recording) stopRecording();
  }
  int btn = digitalRead(BUTTON_PIN);   // reads LOW when pressed
  if (lastButton == HIGH && btn == LOW && millis() - lastPress > 300) {   // new press only
    lastPress = millis();
    if (recording) stopRecording(); else startRecording();
  }
  lastButton = btn;
}

void setup() {
  Serial.begin(115200);
  pinMode(BUTTON_PIN, INPUT_PULLUP);   // button wired to ground, so idle = HIGH
  Serial2.begin(256000, SERIAL_8N1, RADAR_RX, RADAR_TX);
  radar.begin(Serial2);
  WiFi.setAutoReconnect(true);         // rejoin automatically if WiFi drops
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(300);
  configTime(0, 0, "pool.ntp.org");   // UTC timestamps
  struct tm t;
  while (!getLocalTime(&t)) delay(300);   // wait until the clock has synced
  MDNS.begin("esp32-bed");             // needed for looking up the Mac by name
  Serial.println("Ready. Send 's' to start, 'x' to stop, or press the BOOT button.");
}

void loop() {
  radar.read();       // keep reading radar data continuously
  handleControls();   // check for start/stop every pass
  ensureMqtt();       // keep the IoT link alive

  // Bed detection runs all the time, independent of Supabase recording
  if (millis() - lastZoneCheck >= 1000 && radar.isConnected()) {
    lastZoneCheck = millis();
    updateZone();
  }

  if (recording && millis() - lastSample >= 1000 && radar.isConnected()) {   // only sample while recording
    lastSample = millis();

    if (count >= MAX_BUFFERED) {   // offline too long: drop the oldest data
      Serial.println("Buffer full, dropping readings");
      batch = "["; count = 0;
    }

    if (count > 0) batch += ",";
    batch += "{\"session_id\":" + String(sessionId) + ","
             "\"recorded_at\":\"" + isoNow() + "\","
             "\"presence_detected\":"          + b(radar.presenceDetected()) + ","
             "\"moving_target_detected\":"     + b(radar.movingTargetDetected()) + ","
             "\"moving_target_distance\":"     + radar.movingTargetDistance() + ","
             "\"moving_target_energy\":"       + radar.movingTargetEnergy() + ","
             "\"stationary_target_detected\":" + b(radar.stationaryTargetDetected()) + ","
             "\"stationary_target_distance\":" + radar.stationaryTargetDistance() + ","
             "\"stationary_target_energy\":"   + radar.stationaryTargetEnergy() + "}";
    count++;
    if (count >= BATCH_SIZE) flushBatch();
  }
}
