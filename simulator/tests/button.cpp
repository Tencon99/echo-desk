#include <cassert>
#include "../src/main.cpp"
bool input=HIGH, indicator=false;
uint32_t ticks=0;
MockSerial Serial;
void elapse(uint32_t ms) { ticks+=ms; loop(); }
int main() {
  setup();
  assert(!indicator && Serial.events == std::vector<std::string>{"ECHO/1 READY"});
  input=LOW; loop();
  elapse(12); assert(!indicator);
  input=HIGH; loop();
  elapse(42); assert(!indicator && Serial.events.size()==1);
  input=LOW; loop(); elapse(40);
  assert(indicator && Serial.events.back()=="ECHO/1 START");
  elapse(1000); assert(Serial.events.size()==2);
  input=HIGH; loop(); elapse(40);
  assert(indicator && Serial.events.size()==2);
  input=LOW; loop(); elapse(40);
  assert(!indicator && Serial.events.back()=="ECHO/1 STOP" && Serial.events.size()==3);
  input=HIGH; loop(); elapse(40);
  input=LOW; loop(); elapse(40);
  assert(indicator && Serial.events.size()==4);
  elapse(24999); assert(indicator);
  elapse(1); assert(!indicator && Serial.events.back()=="ECHO/1 STOP");
}
