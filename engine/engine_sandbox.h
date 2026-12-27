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

void enter_thread();

std::string to_json(const Status& s);

}
