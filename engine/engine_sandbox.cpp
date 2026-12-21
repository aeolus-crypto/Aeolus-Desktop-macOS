// See engine_sandbox.h.
#include "engine_sandbox.h"

#include <cerrno>
#include <csignal>
#include <cstddef>
#include <cstring>
#include <exception>

#if defined(__linux__)
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>
#elif defined(__APPLE__)
#include <cstdint>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <unistd.h>
// libsystem_sandbox (part of libSystem). Declared here because <sandbox.h> marks them deprecated,
// though they remain the supported way for a process to sandbox itself.
extern "C" int sandbox_init(const char* profile, uint64_t flags, char** errorbuf);
extern "C" void sandbox_free_error(char* errorbuf);
#endif

namespace engine_sandbox {

#if defined(__linux__) || defined(__APPLE__)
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
#if defined(__linux__) && defined(SYS_close_range)
  if (syscall(SYS_close_range, 3u, ~0u, 0u) == 0) return;
#endif
  long max = sysconf(_SC_OPEN_MAX);
  if (max < 0 || max > 65536) max = 65536;
  for (int fd = 3; fd < max; fd++) close(fd);
}

#if defined(__linux__)
#if defined(__x86_64__)
constexpr unsigned kArch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
constexpr unsigned kArch = AUDIT_ARCH_AARCH64;
#else
constexpr unsigned kArch = 0;
#endif
#endif

}

void harden_process(Status& s) {
#if defined(__APPLE__)
  // PT_DENY_ATTACH: no debugger or task-port attach to this process (the hardened runtime also refuses
  // get-task-allow); macOS writes no core file once RLIMIT_CORE is 0.
  s.dumpable_off = ptrace(PT_DENY_ATTACH, 0, nullptr, 0) == 0;
#else
  s.dumpable_off = prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) == 0 && prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) == 0;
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

#if defined(__APPLE__)

// macOS has no seccomp or no-new-privs. A Seatbelt profile does the same job as the Linux deny-list:
// everything the wallet core needs stays allowed, and running programs is refused, which is what an
// exploit uses to spread. fork stays allowed (as clone does on Linux) because libunbound may use it.
void lock_down(Status& s) {
  static const char kProfile[] =
      "(version 1)\n"
      "(allow default)\n"
      "(deny process-exec*)\n";
  char* err = nullptr;
  s.seatbelt = sandbox_init(kProfile, 0, &err) == 0;
  if (err) sandbox_free_error(err);
}

#else

void lock_down(Status& s) {
  s.no_new_privs = prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0;
  if (!s.no_new_privs || kArch == 0) return;

#define LD_NR BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr))
#define LD_ARG0 BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]))
#define RET(v) BPF_STMT(BPF_RET | BPF_K, (v))
#define DENY(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), RET(SECCOMP_RET_ERRNO | EPERM)

  // A deny-list: the wallet core (Boost, OpenSSL, LMDB, epee) needs a wide, version-dependent set of
  // ordinary calls, so instead of an allow-list that could break a sync on another distribution, this
  // refuses what a wallet engine never needs and what an exploit uses to spread: running programs,
  // debugging or reading other processes, namespaces, kernel modules, BPF, keyrings, raw packet sockets.
  // Refused calls fail with EPERM (no crash); a foreign syscall ABI kills the process.
  struct sock_filter f[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, kArch, 1, 0),
    RET(SECCOMP_RET_KILL_PROCESS),
    LD_NR,
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000u, 0, 1),
    RET(SECCOMP_RET_KILL_PROCESS),
#endif
    DENY(__NR_execve), DENY(__NR_execveat),
    DENY(__NR_ptrace), DENY(__NR_process_vm_readv), DENY(__NR_process_vm_writev), DENY(__NR_kcmp),
#ifdef __NR_pidfd_getfd
    DENY(__NR_pidfd_getfd),
#endif
    DENY(__NR_unshare), DENY(__NR_setns), DENY(__NR_mount), DENY(__NR_umount2), DENY(__NR_pivot_root),
    DENY(__NR_chroot), DENY(__NR_open_by_handle_at), DENY(__NR_name_to_handle_at),
#ifdef __NR_fsopen
    DENY(__NR_fsopen), DENY(__NR_fsconfig), DENY(__NR_fsmount), DENY(__NR_fspick), DENY(__NR_move_mount),
    DENY(__NR_open_tree),
#endif
#ifdef __NR_mount_setattr
    DENY(__NR_mount_setattr),
#endif
    DENY(__NR_init_module), DENY(__NR_finit_module), DENY(__NR_delete_module), DENY(__NR_kexec_load),
#ifdef __NR_kexec_file_load
    DENY(__NR_kexec_file_load),
#endif
    DENY(__NR_bpf), DENY(__NR_perf_event_open), DENY(__NR_userfaultfd), DENY(__NR_keyctl),
    DENY(__NR_add_key), DENY(__NR_request_key), DENY(__NR_reboot), DENY(__NR_swapon), DENY(__NR_swapoff),
    DENY(__NR_acct), DENY(__NR_quotactl), DENY(__NR_syslog), DENY(__NR_vhangup), DENY(__NR_settimeofday),
    DENY(__NR_clock_settime), DENY(__NR_adjtimex), DENY(__NR_clock_adjtime), DENY(__NR_fanotify_init),
    DENY(__NR_personality),
#if defined(__x86_64__)
    DENY(__NR_iopl), DENY(__NR_ioperm), DENY(__NR_uselib),
#endif
#ifdef __NR_clone3
    // clone3's flags sit behind a pointer the filter can't read; ENOSYS makes glibc fall back to clone.
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 0, 1),
    RET(SECCOMP_RET_ERRNO | ENOSYS),
#endif
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 4),
    LD_ARG0,
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K,
             CLONE_NEWNS | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWCGROUP,
             0, 1),
    RET(SECCOMP_RET_ERRNO | EPERM),
    RET(SECCOMP_RET_ALLOW),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 7),
    LD_ARG0,
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 4, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_NETLINK, 1, 0),
    RET(SECCOMP_RET_ERRNO | EAFNOSUPPORT),
    RET(SECCOMP_RET_ALLOW),
    RET(SECCOMP_RET_ALLOW),
  };
#undef LD_NR
#undef LD_ARG0
#undef RET
#undef DENY
  struct sock_fprog prog{(unsigned short)(sizeof f / sizeof f[0]), f};
  long rc = syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &prog);
  if (rc != 0) rc = prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog, 0, 0);
  s.seccomp = rc == 0;
}

#endif

#else  // other systems: nothing here

void harden_process(Status&) {}
void enter_thread() {}
void lock_down(Status&) {}

#endif

std::string to_json(const Status& s) {
  auto b = [](bool v) { return v ? "true" : "false"; };
  return std::string("{\"dumpable\":") + b(!s.dumpable_off) + ",\"coreLimitZero\":" + b(s.core_limit_zero) +
         ",\"crashHandler\":" + b(s.crash_handler) + ",\"noNewPrivs\":" + b(s.no_new_privs) +
         ",\"seccomp\":" + b(s.seccomp) +
#if defined(__APPLE__)
         ",\"seatbelt\":" + b(s.seatbelt) +
#endif
         "}";
}

}  // namespace engine_sandbox
