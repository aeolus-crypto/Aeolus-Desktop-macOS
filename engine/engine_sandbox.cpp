#include "engine_sandbox.h"

#include <cerrno>
#include <csignal>
#include <cstring>
#include <exception>

#include <sys/resource.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <cstdint>
#include <sys/ptrace.h>
#include <sys/types.h>
// libsystem_sandbox (part of libSystem). Declared here because <sandbox.h> marks them deprecated,
// though they remain the supported way for a process to sandbox itself.
extern "C" int sandbox_init(const char* profile, uint64_t flags, char** errorbuf);
extern "C" void sandbox_free_error(char* errorbuf);
#endif

namespace engine_sandbox {

namespace {

// Async-signal-safe: a fixed message (never data from the process) and an immediate exit, so a crash
// can't write wallet memory anywhere. Exit status 128+signal, like a shell, for the parent's log.
void write_fixed(const char* s) {
  size_t n = std::strlen(s);
  while (n > 0) {
    ssize_t w = ::write(2, s, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return;
    s += w;
    n -= (size_t)w;
  }
}

void on_fatal(int sig) {
  char msg[] = "aeolus-engine: fatal signal 00, exiting without a dump\n";
  char* d = std::strstr(msg, "00");
  d[0] = (char)('0' + (sig / 10) % 10);
  d[1] = (char)('0' + sig % 10);
  write_fixed(msg);
  _exit(128 + sig);
}

[[noreturn]] void on_terminate() {
  // Never print e.what(): an exception message could carry a secret.
  write_fixed("aeolus-engine: unhandled exception, exiting without a dump\n");
  _exit(128 + SIGABRT);
}

alignas(16) char alt_stack[64 * 1024];

bool set_alt_stack(char* p, size_t n) {
  stack_t ss{};
  ss.ss_sp = p;
  ss.ss_size = n;
  return sigaltstack(&ss, nullptr) == 0;
}

void close_inherited_fds() {
  long max = sysconf(_SC_OPEN_MAX);
  if (max < 0 || max > 65536) max = 65536;
  for (int fd = 3; fd < max; fd++) close(fd);
}

}

void harden_process(Status& s) {
#if defined(__APPLE__)
  // PT_DENY_ATTACH: no debugger or task-port attach to this process (the hardened runtime also refuses
  // get-task-allow); macOS writes no core file once RLIMIT_CORE is 0.
  s.dumpable_off = ptrace(PT_DENY_ATTACH, 0, nullptr, 0) == 0;
#endif
  struct rlimit rl{0, 0};
  s.core_limit_zero = setrlimit(RLIMIT_CORE, &rl) == 0;

  bool ok = set_alt_stack(alt_stack, sizeof alt_stack);   // lets a stack overflow still reach the handler
  struct sigaction sa{};
  sa.sa_handler = on_fatal;
  sa.sa_flags = SA_ONSTACK;
  sigfillset(&sa.sa_mask);
  for (int sig : {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGTRAP, SIGSYS, SIGXCPU, SIGXFSZ, SIGQUIT})
    ok = sigaction(sig, &sa, nullptr) == 0 && ok;
  std::set_terminate(on_terminate);
  s.crash_handler = ok;

  std::signal(SIGPIPE, SIG_IGN);
  close_inherited_fds();
}

void enter_thread() {
  alignas(16) thread_local char stack[64 * 1024];
  set_alt_stack(stack, sizeof stack);
}

// A Seatbelt profile: everything the wallet core needs stays allowed, and running programs is refused,
// which is what an exploit uses to spread. fork stays allowed because libunbound may use it.
void lock_down(Status& s) {
#if defined(__APPLE__)
  static const char kProfile[] =
      "(version 1)\n"
      "(allow default)\n"
      "(deny process-exec*)\n";
  char* err = nullptr;
  s.seatbelt = sandbox_init(kProfile, 0, &err) == 0;
  if (err) sandbox_free_error(err);
#else
  (void)s;
#endif
}

std::string to_json(const Status& s) {
  auto b = [](bool v) { return v ? "true" : "false"; };
  return std::string("{\"dumpable\":") + b(!s.dumpable_off) + ",\"coreLimitZero\":" + b(s.core_limit_zero) +
         ",\"crashHandler\":" + b(s.crash_handler) + ",\"seatbelt\":" + b(s.seatbelt) + "}";
}

}  // namespace engine_sandbox
