// Process hardening for aeolus-engine (Linux and macOS): no core dumps, no debugger attach, key-safe
// crash handling, no-new-privs and a seccomp filter on Linux, a Seatbelt profile on macOS. Every step
// is best effort, so an old kernel still runs the wallet; what took effect is reported in the "ready" event.
#pragma once

#include <string>

namespace engine_sandbox {

struct Status {
  bool dumpable_off = false;   // prctl(PR_SET_DUMPABLE, 0): no core file, no ptrace by same-uid programs
  bool core_limit_zero = false;
  bool crash_handler = false;  // fatal signals exit at once, without a dump or a message with data
  bool no_new_privs = false;
  bool seccomp = false;        // the deny-list filter below is installed on every thread
  bool seatbelt = false;       // macOS: Seatbelt profile that refuses exec
};

// Step 1, first thing in main(): dumps off, crash handler, inherited fds closed, SIGPIPE ignored.
void harden_process(Status& s);

void lock_down(Status& s);

// Call at the start of every thread the engine starts: gives it its own signal stack, so a stack
// overflow on that thread still reaches the crash handler.
void enter_thread();

// {"dumpable":false,"coreLimit":0,...} for the ready event.
std::string to_json(const Status& s);

}  // namespace engine_sandbox
