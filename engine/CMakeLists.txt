# aeolus-engine: the shared Zephyr wallet engine (zephyr-engine/engine, the same C interface the iOS
# app links) as a desktop helper process. Built against zephyr's wallet libraries from
# zephyr-engine/scripts/build_zephyr_desktop.sh.
cmake_minimum_required(VERSION 3.16)
project(aeolus_engine C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

set(ZEPHYR_CPP "" CACHE PATH "zephyr-cpp source directory")
set(ZEPHYR_SRC "" CACHE PATH "zephyr source directory")
set(ZEPHYR_BUILD "" CACHE PATH "zephyr build directory")
set(ZIOS_SOURCES "unknown" CACHE STRING "description of the pinned sources")
set(ENGINE_SRC "${CMAKE_CURRENT_SOURCE_DIR}/../zephyr-engine/engine")
set(MONERO_PROJECT "${ZEPHYR_SRC}")
set(MONERO_PROJECT_SRC "${MONERO_PROJECT}/src")

# AEOLUS_STATIC_DEPS (macos/build_engine.sh): Boost, OpenSSL, libsodium, unbound, expat and zeromq come
# as static libraries from the pinned prefix in macos/deps.env instead of the system's shared copies.
option(AEOLUS_STATIC_DEPS "link the pinned dependency prefix statically" OFF)
if(AEOLUS_STATIC_DEPS)
  set(Boost_USE_STATIC_LIBS ON)
  set(OPENSSL_USE_STATIC_LIBS ON)
endif()
find_package(Boost 1.58 REQUIRED COMPONENTS chrono date_time filesystem program_options regex serialization system thread locale)
find_package(OpenSSL REQUIRED)
find_package(Threads REQUIRED)
find_package(PkgConfig REQUIRED)
pkg_check_modules(SODIUM libsodium)
pkg_check_modules(UNBOUND libunbound)
pkg_check_modules(ZMQ libzmq)
# older distributions ship some of these without .pc files
if(NOT SODIUM_FOUND)
  find_library(SODIUM_LIBRARIES sodium REQUIRED)
endif()
if(NOT UNBOUND_FOUND)
  find_library(UNBOUND_LIBRARIES unbound REQUIRED)
endif()
if(NOT ZMQ_FOUND)
  find_library(ZMQ_LIBRARIES zmq REQUIRED)
endif()
# Ledger support in zephyr's device layer (the wallet never opens a device, but it links)
pkg_check_modules(HIDAPI hidapi-libusb)

# The engine's C interface without the iOS-only built-in tor (desktop runs the tor binary itself).
add_executable(aeolus-engine
  aeolus_engine_main.cpp
  engine_sandbox.cpp
  ${ENGINE_SRC}/zephyr_ios.cpp
  ${ENGINE_SRC}/zephyr_ios_wallet.cpp
  ${ENGINE_SRC}/zephyr_ios_selftest.cpp
  ${ENGINE_SRC}/zephyr_ios_diag.cpp
  ${ZEPHYR_CPP}/src/utils/gen_utils.cpp
  ${ZEPHYR_CPP}/src/utils/monero_utils.cpp
  ${ZEPHYR_CPP}/src/daemon/monero_daemon_model.cpp
  ${ZEPHYR_CPP}/src/daemon/monero_daemon.cpp
  ${ZEPHYR_CPP}/src/wallet/monero_wallet_model.cpp
  ${ZEPHYR_CPP}/src/wallet/monero_wallet_keys.cpp
  ${ZEPHYR_CPP}/src/wallet/monero_wallet_full.cpp
)
target_compile_definitions(aeolus-engine PRIVATE ZIOS_SOURCES="${ZIOS_SOURCES}")
target_compile_options(aeolus-engine PRIVATE $<$<COMPILE_LANGUAGE:CXX>:-include map>)
target_include_directories(aeolus-engine PRIVATE
  ${ENGINE_SRC}
  ${ZEPHYR_CPP}/src
  ${ZEPHYR_CPP}/external/libsodium/include/sodium
  ${MONERO_PROJECT}/contrib/epee/include
  ${MONERO_PROJECT}/external
  ${MONERO_PROJECT}/external/easylogging++
  ${MONERO_PROJECT}/external/rapidjson/include
  ${MONERO_PROJECT_SRC}
  ${MONERO_PROJECT_SRC}/crypto
  ${MONERO_PROJECT_SRC}/crypto/crypto_ops_builder/include
  ${MONERO_PROJECT_SRC}/wallet
  ${MONERO_PROJECT_SRC}/wallet/api
  ${MONERO_PROJECT_SRC}/hardforks
  ${ZEPHYR_BUILD}/generated_include
  ${ZEPHYR_BUILD}/translations
  ${Boost_INCLUDE_DIRS}
  ${OPENSSL_INCLUDE_DIR}
  ${SODIUM_INCLUDE_DIRS}
)

set(ZB "${ZEPHYR_BUILD}")
set(ZEPHYR_LIBS
  ${ZB}/lib/libwallet.a
  ${ZB}/src/rpc/librpc_base.a
  ${ZB}/src/net/libnet.a
  ${ZB}/src/multisig/libmultisig.a
  ${ZB}/src/cryptonote_core/libcryptonote_core.a
  ${ZB}/src/cryptonote_protocol/libcryptonote_protocol.a
  ${ZB}/src/blockchain_db/libblockchain_db.a
  ${ZB}/src/oracle/liboracle.a
  ${ZB}/src/ringct/libringct.a
  ${ZB}/src/ringct/libringct_basic.a
  ${ZB}/src/cryptonote_basic/libcryptonote_basic.a
  ${ZB}/src/cryptonote_basic/libcryptonote_format_utils_basic.a
  ${ZB}/src/hardforks/libhardforks.a
  ${ZB}/src/checkpoints/libcheckpoints.a
  ${ZB}/src/mnemonics/libmnemonics.a
  ${ZB}/src/device/libdevice.a
  ${ZB}/src/common/libcommon.a
  ${ZB}/src/crypto/libcncrypto.a
  ${ZB}/src/libversion.a
  ${ZB}/external/db_drivers/liblmdb/liblmdb.a
  ${ZB}/external/randomx/librandomx.a
  ${ZB}/external/easylogging++/libeasylogging.a
  ${ZB}/contrib/epee/src/libepee.a
)
if(EXISTS ${ZB}/src/device_trezor/libdevice_trezor.a)
  list(APPEND ZEPHYR_LIBS ${ZB}/src/device_trezor/libdevice_trezor.a)
endif()
if(EXISTS ${ZB}/src/crypto/wallet/libwallet-crypto.a)
  list(APPEND ZEPHYR_LIBS ${ZB}/src/crypto/wallet/libwallet-crypto.a)
endif()

if(AEOLUS_STATIC_DEPS)
  # static archives: pkg-config --static flags (with -L to the prefix and Libs.private), and OpenSSL
  # after unbound, which needs it
  set(DEP_LIBS ${SODIUM_STATIC_LDFLAGS} ${UNBOUND_STATIC_LDFLAGS} ${ZMQ_STATIC_LDFLAGS} OpenSSL::SSL OpenSSL::Crypto)
else()
  set(DEP_LIBS ${SODIUM_LIBRARIES} ${UNBOUND_LIBRARIES} ${ZMQ_LIBRARIES})
endif()
if(APPLE)
  # ld64 rescans static archives on its own and has no --start-group. zephyr's miner code uses IOKit
  # power-source calls on macOS; Boost.Locale uses the system iconv.
  set(ZEPHYR_LINK ${ZEPHYR_LIBS} "-framework IOKit" "-framework CoreFoundation" iconv)
else()
  set(ZEPHYR_LINK -Wl,--start-group ${ZEPHYR_LIBS} -Wl,--end-group)
endif()
target_link_libraries(aeolus-engine PRIVATE
  ${ZEPHYR_LINK}
  ${Boost_LIBRARIES}
  OpenSSL::SSL OpenSSL::Crypto
  ${DEP_LIBS} ${HIDAPI_LIBRARIES}
  Threads::Threads ${CMAKE_DL_LIBS}
)
# Hardening, set explicitly so the engine gets it on any toolchain, not only Ubuntu's defaults:
# PIE, full RELRO, non-executable stack, stack protector, stack-clash protection, FORTIFY_SOURCE,
# format-string checks and (x86-64) CET. engine/check_hardening.sh verifies the built binary
# (macos/check_hardening.sh on macOS, where RELRO and CET do not apply).
# zephyr's own static libraries are hardened by zephyr's CMake (its hardening section is on by default).
include(CheckPIESupported)
check_pie_supported()
set_target_properties(aeolus-engine PROPERTIES POSITION_INDEPENDENT_CODE ON)
include(CheckCXXCompilerFlag)
set(AEOLUS_HARDEN_CFLAGS -fstack-protector-strong -Wformat)
foreach(flag -fstack-clash-protection -fcf-protection)
  string(MAKE_C_IDENTIFIER "HAVE${flag}" var)
  check_cxx_compiler_flag(${flag} ${var})
  if(${var})
    list(APPEND AEOLUS_HARDEN_CFLAGS ${flag})
  endif()
endforeach()
# FORTIFY needs optimisation; undefine first so a distribution default (2) doesn't clash with ours.
target_compile_options(aeolus-engine PRIVATE ${AEOLUS_HARDEN_CFLAGS}
  $<$<NOT:$<CONFIG:Debug>>:-U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=2>)
# Our own files only (not the zephyr-cpp sources compiled into this target): libstdc++ bounds
# assertions and format-string errors.
set_source_files_properties(aeolus_engine_main.cpp engine_sandbox.cpp PROPERTIES
  COMPILE_DEFINITIONS _GLIBCXX_ASSERTIONS COMPILE_OPTIONS -Werror=format-security)
if(APPLE)
  # Mach-O: PIE is ld64's default (-pie keeps it explicit); the stack is never executable. No
  # RPATH: the engine links only system libraries. macos/check_hardening.sh verifies the binary.
  target_link_options(aeolus-engine PRIVATE -Wl,-pie -Wl,-dead_strip)
else()
  target_link_options(aeolus-engine PRIVATE -pie -Wl,-z,relro,-z,now -Wl,-z,noexecstack -Wl,--build-id=sha1)
endif()
install(TARGETS aeolus-engine RUNTIME DESTINATION bin)
