#include <Arduino.h>

constexpr int BUTTON = 27;
constexpr int LED = 26;
constexpr uint32_t DEBOUNCE_MS = 40;
constexpr uint32_t MAX_RECORD_MS = 120000;
bool raw = HIGH, stable = HIGH, recording = false;
uint32_t changed = 0, started = 0;
void record(bool on) {
  recording = on;
  if (on) started = millis();
  digitalWrite(LED, on ? HIGH : LOW);
  Serial.println(on ? "ECHO/1 START" : "ECHO/1 STOP");
}
void setup() {
  Serial.begin(115200);
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(LED, OUTPUT);
  digitalWrite(LED, LOW);
  Serial.println("ECHO/1 READY");
}
void loop() {
  const uint32_t now = millis();
  const bool next = digitalRead(BUTTON);
  if (next != raw) { raw = next; changed = now; }
  if (stable != raw && uint32_t(now - changed) >= DEBOUNCE_MS) {
    stable = raw;
    if (!stable && !recording) record(true);
    else if (stable && recording) record(false);
  }
  if (recording && uint32_t(now - started) >= MAX_RECORD_MS) record(false);
  delay(2);
}
