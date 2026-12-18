"""Read-only snapshot for the live adapter acceptance probe."""
from pathlib import Path
import os
import runpy
import sys
import json

g = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/inspect-process-group.py"))
group, birth, command_id = sys.argv[1:]
out = []
try:
    if sys.platform == "linux":
        g["validate_procfs_view"]()
    for pid in g["group_members"](int(group)):
        if pid == int(group):
            continue
        with g["pinned"](pid) as fd:
            state = g["info"](pid)
            if state[2]:
                if fd is not None and not g["handle_exited"](fd):
                    raise g["TableChanged"]
                continue
            if sys.platform == 'linux':
                name = Path(os.readlink(f"/proc/{pid}/exe")).name
            else:
                import ctypes
                buf = ctypes.create_string_buffer(4096)
                if g["libc"].proc_pidpath(pid, buf, len(buf)) <= 0:
                    raise ProcessLookupError
                name = Path(os.fsdecode(buf.value)).name
            witnessed = g["has_witness"](pid, f"LECTURE_GUARD_WITNESS={command_id}/{birth}".encode())
            if g["handle_exited"](fd):
                raise g["TableChanged"]
            out.append([pid, name, witnessed, state[0], state[1]])
except (ProcessLookupError, FileNotFoundError, g["TableChanged"]):
    out = None
print(json.dumps(out))
