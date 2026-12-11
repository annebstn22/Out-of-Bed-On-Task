#include <WiFi.h>              // connects the ESP32 to WiFi
#include <WiFiClientSecure.h>  // makes encrypted HTTPS connections
#include <HTTPClient.h>        // simplifies sending HTTP requests like POST
#include <ld2410.h>            // talks to the radar and decodes its data
#include <time.h>              // clock functions (NTP time, date formatting)

const char* WIFI_SSID = "";
const char* WIFI_PASS = "";
const char* SUPABASE_URL = "";
const char* SUPABASE_KEY = "";

ld2410 radar;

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

// Fetch time from ESP32 clock
String isoNow() {
  struct tm t; getLocalTime(&t);
  char buf[25]; strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &t); 
  return String(buf);
}

// Turns true/false into the JSON words "true"/"false" (Postgres rejects 1/0 for booleans)
const char* b(bool v) { return v ? "true" : "false"; }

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
  Serial.println("Ready. Send 's' to start, 'x' to stop, or press the BOOT button.");
}

void loop() {
  radar.read();       // keep reading radar data continuously
  handleControls();   // check for start/stop every pass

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