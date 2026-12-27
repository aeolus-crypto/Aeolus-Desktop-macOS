#include "engine_sandbox.h"

#include <cerrno>
#include <climits>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <exception>

#include <sys/resource.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <cstdint>
#include <sys/ptrace.h>
#include <sys/types.h>
extern "C" int sandbox_init_with_parameters(const char* profile, uint64_t flags, const char* const parameters[], char** errorbuf);
extern "C" void sandbox_free_error(char* errorbuf);
#endif

namespace engine_sandbox {

namespace {

// async-signal-safe, no process data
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
  // e.what() could carry a secret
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
  s.dumpable_off = ptrace(PT_DENY_ATTACH, 0, nullptr, 0) == 0;
#endif
  struct rlimit rl{0, 0};
  s.core_limit_zero = setrlimit(RLIMIT_CORE, &rl) == 0;

  bool ok = set_alt_stack(alt_stack, sizeof alt_stack);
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

void lock_down(Status& s) {
#if defined(__APPLE__)
  static const char kProfile[] =
      "(version 1)\n"
      "(allow default)\n"
      "(deny process-exec* process-fork mach-lookup)\n"
      "(deny file*)\n"
      "(allow file* (subpath (param \"WALLET\")))\n"
      "(deny network*)\n"
      "(allow network-outbound (remote ip \"localhost:*\"))\n";
  // Seatbelt compares real paths. Without a folder there is no file access.
  char wallet[PATH_MAX];
  const char* dir = std::getenv("AEOLUS_WALLET_DIR");
  if (!dir || !realpath(dir, wallet) || std::strcmp(wallet, "/") == 0) std::strcpy(wallet, "/dev/null");
  const char* const params[] = {"WALLET", wallet, nullptr};
  char* err = nullptr;
  s.seatbelt = sandbox_init_with_parameters(kProfile, 0, params, &err) == 0;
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

}
