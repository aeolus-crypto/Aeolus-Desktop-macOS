cmake_minimum_required(VERSION 3.16)
project(aeolus_engine CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

set(ZEPHYR_FFI_LIB "" CACHE FILEPATH "libzephyr_wallet_ffi.a from macos/build_ffi.sh")
option(AEOLUS_TEST_STAGENET "for tests against a private stagenet only, never for a release" OFF)
if(NOT EXISTS "${ZEPHYR_FFI_LIB}")
  message(FATAL_ERROR "ZEPHYR_FFI_LIB not found: ${ZEPHYR_FFI_LIB}")
endif()

add_executable(aeolus-engine aeolus_engine_main.cpp engine_sandbox.cpp)
target_include_directories(aeolus-engine SYSTEM PRIVATE third_party third_party/rapidjson/include)
if(AEOLUS_TEST_STAGENET)
  target_compile_definitions(aeolus-engine PRIVATE AEOLUS_TEST_STAGENET)
endif()
target_link_libraries(aeolus-engine PRIVATE "${ZEPHYR_FFI_LIB}")

# macos/check_hardening.sh verifies the result.
include(CheckPIESupported)
check_pie_supported()
set_target_properties(aeolus-engine PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_compile_options(aeolus-engine PRIVATE -Wall -Wextra -fstack-protector-strong -Wformat -Werror=format-security
  -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=2)
target_link_options(aeolus-engine PRIVATE -Wl,-pie -Wl,-dead_strip)
