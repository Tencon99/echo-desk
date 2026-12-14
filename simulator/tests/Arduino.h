#pragma once
#include <cstdint>
#include <string>
#include <vector>
constexpr bool HIGH=true, LOW=false;
constexpr int INPUT_PULLUP=0, OUTPUT=1;
extern bool input, indicator;
extern uint32_t ticks;
struct MockSerial {
  std::vector<std::string> events;
  void begin(int) {}
  void println(const char* s) { events.push_back(s); }
};
extern MockSerial Serial;
inline void pinMode(int, int) {}
inline bool digitalRead(int) { return input; }
inline void digitalWrite(int, bool v) { indicator=v; }
inline uint32_t millis() { return ticks; }
inline void delay(int) {}
