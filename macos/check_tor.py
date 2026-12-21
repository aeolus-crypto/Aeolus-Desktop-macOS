#!/usr/bin/env python3
"""check_tor.py <tor> <arm64|x64> <min macOS>: checks a built Mac tor binary without running it.

Fails unless it is a PIE for that CPU and macOS version and links only against macOS system libraries.
"""
import struct
import sys

CPU = {'arm64': 0x0100000C, 'x64': 0x01000007}
MH_PIE = 0x200000
LC_VERSION_MIN_MACOSX, LC_BUILD_VERSION, LC_CODE_SIGNATURE, LC_RPATH = 0x24, 0x32, 0x1D, 0x8000001C
LC_DYLIBS = {0xC, 0x80000018, 0x8000001F, 0x20, 0x80000023}


def main(path, arch, minimum):
    data = open(path, 'rb').read()
    magic, cpu, _, filetype, ncmds, _, flags, _ = struct.unpack_from('<8I', data)
    problems = []
    if magic != 0xFEEDFACF or filetype != 2:
        sys.exit(path + ': not a 64-bit Mach-O executable')
    if cpu != CPU[arch]:
        problems.append('built for another CPU')
    if not flags & MH_PIE:
        problems.append('not position independent')
    libs, version, signed, off = [], None, False, 32
    for _ in range(ncmds):
        cmd, size = struct.unpack_from('<2I', data, off)
        if cmd in LC_DYLIBS:
            start = off + struct.unpack_from('<I', data, off + 8)[0]
            libs.append(data[start:off + size].split(b'\0')[0].decode())
        elif cmd == LC_BUILD_VERSION:
            version = struct.unpack_from('<I', data, off + 12)[0]
        elif cmd == LC_VERSION_MIN_MACOSX:
            version = struct.unpack_from('<I', data, off + 8)[0]
        elif cmd == LC_RPATH:
            problems.append('has an rpath')
        elif cmd == LC_CODE_SIGNATURE:
            signed = True
        off += size
    for lib in libs:
        if not lib.startswith(('/usr/lib/', '/System/Library/')):
            problems.append('links to ' + lib)
    want = [int(n) for n in (minimum + '.0').split('.')[:2]]
    if version is None or [version >> 16, version >> 8 & 255] != want:
        problems.append('minimum macOS is not ' + minimum)
    if arch == 'arm64' and not signed:
        problems.append('not signed (Apple silicon refuses to run it)')
    if problems:
        sys.exit(path + ': ' + '; '.join(problems))
    print('%s: ok, %s, macOS %s+, links to %s' % (path, arch, minimum, ', '.join(libs)))


main(*sys.argv[1:])
