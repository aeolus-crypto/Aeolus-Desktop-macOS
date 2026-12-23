// Process hardening for aeolus-engine: no core dumps, no debugger attach, key-safe crash handling and a
// Seatbelt profile. Every step is best effort; what took effect is reported in the "ready" event.
#pragma once

#include <string>

namespace engine_sandbox {

struct Status {
  bool dumpable_off = false;
  bool core_limit_zero = false;
  bool crash_handler = false;
  bool seatbelt = false;
};

void harden_process(Status& s);

void lock_down(Status& s);

// Call at the start of every thread the engine starts: gives it its own signal stack, so a stack
// overflow on that thread still reaches the crash handler.
void enter_thread();

std::string to_json(const Status& s);

}
