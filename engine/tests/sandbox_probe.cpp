// What the sandbox of this platform lets through, for tests only.
#include <string>

#if defined(__APPLE__)
#include <cstdlib>
#include <thread>

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace {
bool refused(const char* path, int flags) {
  errno = 0;
  int fd = open(path, flags, 0600);
  if (fd >= 0) close(fd);
  return fd < 0 && errno == EPERM;
}

// errno of a connection attempt; nothing listens at either address
int reach(const char* ip) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  sockaddr_in to{};
  to.sin_family = AF_INET;
  to.sin_port = htons(9);
  inet_pton(AF_INET, ip, &to.sin_addr);
  fcntl(fd, F_SETFL, O_NONBLOCK);
  int e = connect(fd, reinterpret_cast<sockaddr*>(&to), sizeof to) == 0 ? 0 : errno;
  close(fd);
  return e;
}

bool listens() {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  sockaddr_in at{};
  at.sin_family = AF_INET;
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  bool ok = bind(fd, reinterpret_cast<sockaddr*>(&at), sizeof at) == 0 && listen(fd, 1) == 0;
  close(fd);
  return ok;
}

bool wallet_folder_works() {
  const std::string a = std::string(std::getenv("AEOLUS_WALLET_DIR")) + "/probe", b = a + "2", c = a + "3";
  int fd = open(a.c_str(), O_RDWR | O_CREAT | O_EXCL, 0600);
  if (fd < 0) return false;
  bool ok = write(fd, "x", 1) == 1 && fsync(fd) == 0 && flock(fd, LOCK_EX | LOCK_NB) == 0;
  close(fd);
  ok = link(a.c_str(), b.c_str()) == 0 && rename(b.c_str(), c.c_str()) == 0 && ok;
  return unlink(a.c_str()) == 0 && unlink(c.c_str()) == 0 && ok;
}
}

std::string sandbox_probe() {
  auto b = [](bool v) { return std::string(v ? "true" : "false"); };
  const std::string outside = std::string(std::getenv("AEOLUS_WALLET_DIR")) + "/../outside";
  char* argv[] = {(char*)"/usr/bin/true", nullptr};
  const bool exec = execve(argv[0], argv, environ) == -1 && errno == EPERM;
  const pid_t child = fork();
  if (child == 0) _exit(0);
  if (child > 0) waitpid(child, nullptr, 0);
  bool thread_ok = false;
  std::thread([&] { thread_ok = true; }).join();
  struct rlimit rl{};
  getrlimit(RLIMIT_CORE, &rl);
  const int near = reach("127.0.0.1");
  return "{\"execBlocked\":" + b(exec) + ",\"forkBlocked\":" + b(child < 0) + ",\"walletFolderWorks\":" + b(wallet_folder_works()) +
         ",\"readOutsideBlocked\":" + b(refused("/etc/hosts", O_RDONLY) && refused(outside.c_str(), O_RDONLY)) +
         ",\"writeOutsideBlocked\":" + b(refused((outside + "2").c_str(), O_WRONLY | O_CREAT)) +
         ",\"loopbackWorks\":" + b(near == EINPROGRESS || near == ECONNREFUSED) + ",\"internetBlocked\":" + b(reach("192.0.2.1") == EPERM) +
         ",\"listenBlocked\":" + b(!listens()) + ",\"threadsWork\":" + b(thread_ok) + ",\"coreSoft\":" + std::to_string((long long)rl.rlim_cur) +
         ",\"coreHard\":" + std::to_string((long long)rl.rlim_max) + "}";
}
#else
std::string sandbox_probe() { return "{}"; }
#endif
