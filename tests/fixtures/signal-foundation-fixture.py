"""Fault injection and teardown only. A fixture UUID must exist in the pinned target."""
import os
from pathlib import Path
import runpy
import signal
import sys

helpers = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/inspect-process-group.py"))
pid = int(sys.argv[1])
sig = getattr(signal, sys.argv[2])
expected = ("LC_FOUNDATION_FIXTURE=" + os.environ["LC_FOUNDATION_FIXTURE"]).encode()
sent = False
try:
    if sys.platform == "linux":
        helpers["validate_procfs_view"]()
        fd = os.pidfd_open(pid)
        try:
            if helpers["linux_witness"](pid, expected) and not helpers["handle_exited"](fd):
                signal.pidfd_send_signal(fd, sig)
                sent = True
        finally:
            os.close(fd)
    else:
        identity = helpers["darwin_info"](pid)
        if not identity[2] and helpers["darwin_witness"](pid, expected):
            helpers["signal_member"](pid, identity, sig)
            sent = True
except (ProcessLookupError, FileNotFoundError):
    pass
print("matched" if sent else "skipped")
