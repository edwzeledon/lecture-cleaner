"""Bounded, single-process OS observer. Output contains no command or environment data."""
import ctypes
import errno
import json
import os
import signal
import struct
import sys

# Both the table and each targeted initial environment have independent bounds.
MAX_MEMBERS = 65536
MAX_ENV = 2 * 1024 * 1024
GONE = (FileNotFoundError, ProcessLookupError)


def linux_info(pid):
    with open(f"/proc/{pid}/stat", "rb") as stream:
        fields = stream.read(65536).rsplit(b") ", 1)[1].split()
    return (int(fields[2]), int(fields[3]), fields[0] in (b"Z", b"X"),
            fields[19].decode(), None)


def linux_members(group):
    # Parsing only stat (no arguments) also handles commands containing spaces or ')'.
    members = []
    for name in os.listdir("/proc"):
        if name.isdecimal():
            pid = int(name)
            try:
                if linux_info(pid)[0] == group:
                    members.append(pid)
            except GONE:
                pass
    return members


def linux_witness(pid, expected):
    with open(f"/proc/{pid}/environ", "rb") as stream:
        env = stream.read(MAX_ENV + 1)
    if len(env) > MAX_ENV:
        raise ValueError("environment bound")
    return expected in env.split(b"\0")


def darwin_info(pid):
    # XNU PROC_PIDT_BSDINFOWITHUNIQID (18) snapshots BSD info and PID version together.
    data = ctypes.create_string_buffer(192)
    n = libc.proc_pidinfo(pid, 18, 0, data, len(data))
    if n != len(data):
        if n == 0 and ctypes.get_errno() in (errno.ESRCH, errno.ENOENT):
            raise ProcessLookupError
        raise RuntimeError("incomplete process identity")
    raw = data.raw
    status, _, actual = struct.unpack_from("=3I", raw, 4)
    group = struct.unpack_from("=I", raw, 100)[0]
    birth_sec, birth_usec = struct.unpack_from("=QQ", raw, 120)
    unique = struct.unpack_from("=Q", raw, 152)[0]
    version = struct.unpack_from("=i", raw, 168)[0]
    if actual != pid:
        raise ValueError("changed process")
    return group, os.getsid(pid), status == 5, f"{birth_sec}.{birth_usec}.{unique}", version


def darwin_members(group):
    # PROC_PGRP_ONLY. A full buffer could mean a partial table, so never accept it.
    pids = (ctypes.c_int * MAX_MEMBERS)()
    n = libc.proc_listpids(2, group, pids, ctypes.sizeof(pids))
    if n < 0 or n >= ctypes.sizeof(pids) or n % 4:
        raise RuntimeError("incomplete group")
    return list(pids[:n // 4])


def darwin_witness(pid, expected):
    # KERN_PROCARGS2 layout: argc, executable path, padding, argv, then environment.
    data = ctypes.create_string_buffer(min(MAX_ENV, os.sysconf("SC_ARG_MAX")))
    length = ctypes.c_size_t(len(data))
    mib = (ctypes.c_int * 3)(1, 49, pid)
    if libc.sysctl(mib, 3, data, ctypes.byref(length), None, 0):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    raw = data.raw[:length.value]
    argc = struct.unpack_from("=i", raw)[0]
    pos = raw.index(b"\0", 4)
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    for _ in range(argc):
        pos = raw.index(b"\0", pos) + 1
    return expected in raw[pos:].split(b"\0")


def signal_member(pid, snapshot, sig):
    if sys.platform == "darwin":
        # proc_signal_with_audittoken checks pidversion in the kernel at delivery.
        token = (ctypes.c_uint32 * 8)(0, 0, 0, 0, 0, pid, 0, snapshot[4])
        error = libc.proc_signal_with_audittoken(ctypes.byref(token), sig)
        if error and error != errno.ESRCH:
            raise OSError(error, os.strerror(error))
    else:
        fd = os.pidfd_open(pid)
        try:
            current = info(pid)
            if current[3] != snapshot[3] or current[:2] != snapshot[:2]:
                raise ValueError("identity changed")
            if current[2]:
                return
            signal.pidfd_send_signal(fd, sig)
        finally:
            os.close(fd)


def group_exists(group):
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def inspect(group, birth, guard_id, sig):
    try:
        leader = info(group)
        if leader[3] != birth or leader[0:2] != (group, group):
            raise ValueError("reused leader")
    except GONE:
        pass
    if not group_exists(group):
        return "absent"
    members = group_members(group)
    if not members or len(members) >= MAX_MEMBERS:
        # The group can disappear between the kernel existence probe and enumeration.
        if group_exists(group):
            raise ValueError("incomplete enumeration")
        return "absent"
    executing = []
    witness = f"LECTURE_GUARD_WITNESS={guard_id}/{birth}".encode()
    for pid in members:
        try:
            state = info(pid)
            if state[:2] != (group, group):
                raise ValueError("changed group")
            if pid == group and state[3] != birth:
                raise ValueError("changed guard")
            if state[2]:
                continue
            if pid != group:
                try:
                    witnessed = has_witness(pid, witness)
                except OSError:
                    if info(pid)[2]:
                        continue
                    raise
                if not witnessed:
                    if info(pid)[2]:
                        continue
                    raise ValueError("unknown ownership")
            executing.append((pid, state))
        except GONE:
            continue
    if not executing:
        # A final enumeration closes the fork/exit race: an unchanged zombie set
        # cannot fork. Vanished entries or newly born members require a new scan.
        after = group_members(group)
        if sorted(after) != sorted(members):
            return "live"
        for pid in after:
            try:
                if not info(pid)[2]:
                    return "live"
            except GONE:
                return "live"
        return "absent"
    # Validate the entire observation before signaling any member. Rescan after
    # signaling; successful delivery never serves as evidence of termination.
    for pid, state in executing:
        try:
            how = signal.SIGKILL if len(executing) == 1 and pid == group else sig
            if how:
                signal_member(pid, state, how)
        except GONE:
            pass
    return "live"


try:
    if sys.platform == "darwin":
        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        info, group_members, has_witness = darwin_info, darwin_members, darwin_witness
    elif sys.platform == "linux":
        info, group_members, has_witness = linux_info, linux_members, linux_witness
    else:
        raise ValueError("unsupported OS")
    action, raw_pid, *args = sys.argv[1:]
    pid = int(raw_pid)
    if pid <= 1 or sys.version_info < (3, 9):
        raise ValueError("unsupported inspector")
    if action == "birth":
        state = info(pid)
        if state[:2] != (pid, pid) or state[2]:
            raise ValueError("not a live session leader")
        signal_member(pid, state, signal.SIGCONT if sys.platform == "darwin" else 0)  # confirm birth-stable signaling before admission
        result = state[3]
    else:
        birth, guard_id, raw_sig = args
        result = inspect(pid, birth, guard_id, int(raw_sig))
    print(json.dumps(result))
except Exception:
    sys.exit(1)  # Never serialize exceptions containing OS arguments or environment.
