"""Bounded, single-process OS observer. Output contains no command or environment data."""
from contextlib import contextmanager, ExitStack
import ctypes
import errno
import json
import os
import select
import signal
import struct
import sys

# Both the table and each targeted initial environment have independent bounds.
MAX_MEMBERS = 65536
MAX_ENV = 2 * 1024 * 1024
GONE = (FileNotFoundError, ProcessLookupError)


def require_procfs(fd):
    # f_type is the first native long in Linux struct statfs.
    data = ctypes.create_string_buffer(256)
    if libc.fstatfs(fd, data) or ctypes.c_long.from_buffer(data).value != 0x9fa0:
        raise ValueError("kernel procfs required")


@contextmanager
def proc_directory():
    fd = os.open("/proc", os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require_procfs(fd)
        yield fd
    finally:
        os.close(fd)


def validate_proc_mounts(data):
    found = False
    for line in data.splitlines():
        left, right = line.split(b" - ", 1)
        fields, fs = left.split(), right.split()
        mount = fields[4]
        if mount == b"/proc":
            hide = [opt for opt in fs[2].split(b",") if opt.startswith(b"hidepid=")]
            if found or fs[0] != b"proc" or fields[3] != b"/" or any(opt not in (b"hidepid=0", b"hidepid=off") for opt in hide):
                raise ValueError("incomplete procfs view")
            found = True
        elif mount.startswith(b"/proc/"):
            first = mount.split(b"/", 3)[2]
            if first.isdigit() or first in (b"stat", b"self", b"thread-self"):
                raise ValueError("shadowed procfs evidence")
    if not found:
        raise ValueError("missing procfs root")


def validate_procfs_view():
    with open("/proc/self/mountinfo", "rb") as stream:
        require_procfs(stream.fileno())
        mounts = stream.read(MAX_ENV + 1)
    if len(mounts) > MAX_ENV:
        raise ValueError("mount table bound")
    validate_proc_mounts(mounts)
    with open("/proc/self/status", "rb") as stream:
        require_procfs(stream.fileno())
        status = stream.read(65537)
    if len(status) > 65536:
        raise ValueError("process status bound")
    # Kernel emits one value per PID namespace from the procfs mount down to
    # this task's active namespace. Equal numbers in distinct levels are common.
    pid = str(os.getpid()).encode()
    for label in (b"NStgid:", b"NSpid:"):
        rows = [line.split()[1:] for line in status.splitlines() if line.startswith(label)]
        if rows != [[pid]]:
            raise ValueError("ambiguous procfs PID namespace")


def fork_count():
    validate_procfs_view()
    with open("/proc/stat", "rb") as stream:
        require_procfs(stream.fileno())
        data = stream.read(MAX_ENV + 1)
    if len(data) > MAX_ENV:
        raise ValueError("kernel counter bound")
    for line in data.splitlines():
        if line.startswith(b"processes "):
            return int(line.split()[1])
    raise ValueError("missing kernel fork counter")


class TableChanged(Exception):
    """Transient enumeration cannot prove absence or authorize signal delivery."""


def linux_info(pid):
    with open(f"/proc/{pid}/stat", "rb") as stream:
        require_procfs(stream.fileno())
        fields = stream.read(65536).rsplit(b") ", 1)[1].split()
    return (int(fields[2]), int(fields[3]), fields[0] in (b"Z", b"X"),
            fields[19].decode(), None)


def linux_members(group):
    # Parsing only stat (no arguments) also handles commands containing spaces or ')'.
    members = []
    with proc_directory() as directory, os.scandir(directory) as entries:
        for count, entry in enumerate(entries):
            if count >= MAX_MEMBERS:
                raise ValueError("process table bound")
            if not entry.name.isdecimal():
                continue
            pid = int(entry.name)
            try:
                if linux_info(pid)[0] == group:
                    members.append(pid)
            except GONE as error:
                raise TableChanged from error
    return members


def linux_witness(pid, expected):
    # The new executable can be visible while its initial environment is still
    # empty. Reopen once under the caller's pidfd; only a positive match counts.
    for _ in range(2):
        with open(f"/proc/{pid}/environ", "rb") as stream:
            require_procfs(stream.fileno())
            env = stream.read(MAX_ENV + 1)
        if len(env) > MAX_ENV:
            raise ValueError("environment bound")
        if env:
            return expected in env.split(b"\0")
    return False


def darwin_info(pid):
    # XNU PROC_PIDT_BSDINFOWITHUNIQID (18) snapshots BSD info and PID version together.
    data = ctypes.create_string_buffer(192)
    n = libc.proc_pidinfo(pid, 18, 1, data, len(data))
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
    return group, None if status == 5 else os.getsid(pid), status == 5, f"{birth_sec}.{birth_usec}.{unique}", version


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


@contextmanager
def pinned(pid):
    if sys.platform == "darwin":
        yield None  # darwin_info snapshots the audit-token version with BSD info
        return
    fd = os.pidfd_open(pid)
    try:
        yield fd
    finally:
        os.close(fd)


def handle_exited(fd):
    if fd is None:
        return False
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    return bool(poll.poll(0))


def signal_member(pid, snapshot, sig, fd=None):
    if sys.platform == "darwin":
        # proc_signal_with_audittoken checks pidversion in the kernel at delivery.
        token = (ctypes.c_uint32 * 8)(0, 0, 0, 0, 0, pid, 0, snapshot[4])
        error = libc.proc_signal_with_audittoken(ctypes.byref(token), sig)
        if error and error != errno.ESRCH:
            raise OSError(error, os.strerror(error))
    else:
        if fd is None:
            raise ValueError("unpinned target")
        signal.pidfd_send_signal(fd, sig)


def group_exists(group):
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def inspect(group, birth, guard_id, sig):
    if sys.platform == "linux":
        validate_procfs_view()
    try:
        leader = info(group)
        if leader[3] != birth or leader[0] != group or (not leader[2] and leader[1] != group):
            raise ValueError("reused leader")
    except GONE:
        pass
    if sys.platform == "linux" and not group_exists(group):
        return "absent"
    try:
        return inspect_members(group, birth, guard_id, sig)
    except (TableChanged, FileNotFoundError, ProcessLookupError):
        return "changed"


def inspect_members(group, birth, guard_id, sig):
    linux = sys.platform == "linux"
    before = fork_count() if linux else None
    members = group_members(group)
    if not members:
        if group_exists(group):
            raise TableChanged
        return "absent"
    executing = []
    zombies = {}
    with ExitStack() as handles:
        for pid in members:
            # Pin before reading any identity or environment used to select a target.
            fd = handles.enter_context(pinned(pid))
            state = info(pid)
            if state[0] != group or (not state[2] and state[1] != group):
                raise TableChanged
            if pid == group and state[3] != birth:
                raise ValueError("changed guard")
            if state[2] and (not linux or handle_exited(fd)):
                zombies[pid] = state[3]
                continue
            expected = (f"LECTURE_GUARD_LAUNCH={guard_id}" if pid == group else
                        f"LECTURE_GUARD_WITNESS={guard_id}/{birth}").encode()
            try:
                witnessed = has_witness(pid, expected)
            except OSError:
                if handle_exited(fd) or info(pid)[2]:
                    raise TableChanged
                raise
            if handle_exited(fd):
                raise TableChanged
            if not witnessed:
                if info(pid)[2]:
                    raise TableChanged
                raise ValueError("unknown ownership")
            executing.append((pid, state, fd))
        if not executing:
            if linux:
                # No new task became runnable across the complete procfs scan.
                # A readable zombie pidfd also excludes live sibling threads.
                return "absent" if before == fork_count() else "changed"
            # XNU visits allproc and zombproc under proc_list_lock. Its internal
            # buffer has at least 20 entries; avoid possible silent truncation
            # at a stale nprocs+20 estimate for larger groups.
            after = group_members(group)
            if len(after) >= 20 or sorted(after) != sorted(zombies):
                return "changed"
            for pid in after:
                state = info(pid)
                if not state[2] or state[3] != zombies[pid]:
                    return "changed"
            return "absent"
        for pid, state, fd in executing:
            how = signal.SIGKILL if len(executing) == 1 and pid == group else sig
            if how:
                signal_member(pid, state, how, fd)
    return "live"


if sys.platform == "darwin":
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    info, group_members, has_witness = darwin_info, darwin_members, darwin_witness
elif sys.platform == "linux":
    libc = ctypes.CDLL(None, use_errno=True)
    info, group_members, has_witness = linux_info, linux_members, linux_witness
else:
    raise ValueError("unsupported OS")



def linux_listener(pid, host, port):
    import socket
    if os.stat(f"/proc/{pid}/ns/net").st_ino != os.stat("/proc/self/ns/net").st_ino:
        raise ValueError("different network namespace")
    inodes = set()
    with os.scandir(f"/proc/{pid}/fd") as entries:
        for count, entry in enumerate(entries):
            if count >= MAX_MEMBERS:
                raise ValueError("descriptor bound")
            target = os.readlink(entry.path)
            if target.startswith("socket:[") and target.endswith("]"):
                inodes.add(target[8:-1])
    if not inodes:
        return False
    tables = (("tcp", socket.AF_INET),) if host == "127.0.0.1" else (("tcp6", socket.AF_INET6),) if host == "::1" else (("tcp", socket.AF_INET), ("tcp6", socket.AF_INET6))
    for name, family in tables:
        with open(f"/proc/{pid}/net/{name}", "rb") as stream:
            require_procfs(stream.fileno())
            data = stream.read(MAX_ENV + 1)
        if len(data) > MAX_ENV:
            raise ValueError("socket table bound")
        for line in data.splitlines()[1:]:
            fields = line.split()
            if len(fields) < 10:
                raise ValueError("incomplete socket table")
            if fields[3] != b"0A" or fields[9].decode() not in inodes:
                continue
            address, raw_port = fields[1].split(b":")
            raw = bytes.fromhex(address.decode())
            # procfs prints native-endian 32-bit words, including each IPv6 word.
            if sys.byteorder == "little":
                raw = b"".join(raw[i:i+4][::-1] for i in range(0, len(raw), 4))
            if int(raw_port, 16) == port and endpoint_matches(socket.inet_ntop(family, raw), host):
                return True
    return False


def endpoint_matches(address, host):
    import ipaddress
    parsed = ipaddress.ip_address(address)
    if getattr(parsed, "ipv4_mapped", None):
        parsed = parsed.ipv4_mapped
    return str(parsed) in ({"127.0.0.1", "::1"} if host == "localhost" else {host})


def darwin_listener(pid, host, port):
    import socket
    # Stable 64-bit Darwin sys/proc_info.h: proc_fdinfo is 8 bytes;
    # socket_fdinfo is 792 bytes. Require the exact kernel structure length.
    descriptors = ctypes.create_string_buffer(MAX_MEMBERS * 8)
    ctypes.set_errno(0)
    size = libc.proc_pidinfo(pid, 1, 0, descriptors, len(descriptors))
    if size < 0 or size >= len(descriptors) or size % 8:
        raise ValueError("incomplete descriptor table")
    if size == 0 and ctypes.get_errno():
        raise ValueError("descriptor lookup failed")
    for offset in range(0, size, 8):
        fd, kind = struct.unpack_from("=iI", descriptors.raw, offset)
        if kind != 2:  # PROX_FDTYPE_SOCKET
            continue
        data = ctypes.create_string_buffer(792)
        if libc.proc_pidfdinfo(pid, fd, 3, data, len(data)) != len(data):
            raise ValueError("incomplete socket evidence")
        raw = data.raw
        sock_type, protocol, family = struct.unpack_from("=iii", raw, 176)
        if sock_type != socket.SOCK_STREAM or protocol != socket.IPPROTO_TCP or struct.unpack_from("=i", raw, 256)[0] != 2:
            continue
        if struct.unpack_from("=i", raw, 344)[0] != 1:  # TSI_S_LISTEN
            continue
        local_port = socket.ntohs(struct.unpack_from("=I", raw, 268)[0] & 0xffff)
        flag = raw[288]
        if family == socket.AF_INET and flag & 1:
            address = socket.inet_ntop(socket.AF_INET, raw[324:328])
        elif family == socket.AF_INET6 and flag & 2:
            address = socket.inet_ntop(socket.AF_INET6, raw[312:328])
        else:
            raise ValueError("unknown listener family")
        if local_port == port and endpoint_matches(address, host):
            return True
    return False


def owned_listener(group, birth, guard_id, host, port):
    if host not in ("127.0.0.1", "::1", "localhost") or not 1 <= port <= 65535:
        raise ValueError("invalid endpoint")
    if sys.platform == "linux":
        validate_procfs_view()
    with pinned(group) as leader_fd:
        leader = info(group)
        if leader[:3] != (group, group, False) or leader[3] != birth or not has_witness(group, ("LECTURE_GUARD_LAUNCH="+guard_id).encode()):
            raise ValueError("changed supervisor")
        members = group_members(group)
        if group not in members or len(members) >= MAX_MEMBERS:
            raise ValueError("incomplete group")
        found = False
        for pid in members:
            with pinned(pid) as fd:
                state = info(pid)
                if state[2]:
                    continue
                expected = (f"LECTURE_GUARD_LAUNCH={guard_id}" if pid == group else f"LECTURE_GUARD_WITNESS={guard_id}/{birth}").encode()
                if state[:2] != (group, group) or not has_witness(pid, expected) or handle_exited(fd):
                    raise ValueError("unowned member")
                listening = (linux_listener if sys.platform == "linux" else darwin_listener)(pid, host, port)
                if info(pid) != state or handle_exited(fd):
                    raise ValueError("member changed during lookup")
                found = found or listening
        if info(group) != leader or handle_exited(leader_fd):
            raise ValueError("supervisor changed during lookup")
        return "listening" if found else "not-listening"


def main():
    action, raw_pid, *args = sys.argv[1:]
    pid = int(raw_pid)
    if pid <= 1 or sys.version_info < (3, 9):
        raise ValueError("unsupported inspector")
    if action == "birth":
        if sys.platform == "linux":
            validate_procfs_view()
        with pinned(pid) as fd:
            state = info(pid)
            if state[:2] != (pid, pid) or state[2] or not has_witness(pid, ("LECTURE_GUARD_LAUNCH="+args[0]).encode()):
                raise ValueError("not original live session leader")
            if sys.platform == "linux":
                fork_count()  # reject synthetic procfs or an unavailable counter before admission
            if handle_exited(fd):
                raise ValueError("guard exited during authentication")
            signal_member(pid, state, signal.SIGCONT if sys.platform == "darwin" else 0, fd)
            result = state[3]
    elif action == "listener":
        birth, guard_id, host, raw_port = args
        result = owned_listener(pid, birth, guard_id, host, int(raw_port))
    else:
        birth, guard_id, raw_sig = args
        result = inspect(pid, birth, guard_id, int(raw_sig))
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)  # Never serialize OS arguments or environment.
