"""Deterministic interleavings against the actual verifier. No OS signal delivery."""
import contextlib
import os
from io import BytesIO, StringIO
import signal
import sys
from pathlib import Path
import runpy
from types import SimpleNamespace as Stub
from unittest import TestCase, main
from unittest.mock import patch

inspect = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/inspect-process-group.py"))["inspect"]
g = inspect.__globals__
group, zombie = 400, 401


class Inspection(TestCase):
    def test_coincident_numbers_in_ancestor_procfs(self):
        sends = []
        root = Path(__file__).resolve().parents[2]
        local = {700: 'guard', 710: 'unrelated'}
        tasks = {700:(700,700,False,'222',None),710:(700,700,False,'223',None)}
        env = {700:b'LECTURE_GUARD_LAUNCH=proof',710:b'LECTURE_GUARD_WITNESS=proof/222'}
        data = {'/proc/self/mountinfo':b'1 0 0:1 / /proc rw - proc proc rw\n',
                '/proc/stat':b'processes 500\n',
                '/proc/self/status':b'NStgid:\t777\t777\nNSpid:\t777\t777\n'}
        def opened(path, mode):
            stream = BytesIO(data[path])
            stream.fileno = lambda:7
            return stream
        def state(pid):
            if pid not in tasks: raise FileNotFoundError
            return tasks[pid]
        with patch.dict(g, sys=Stub(platform='linux'), os=Stub(readlink=lambda _: '777',getpid=lambda:777),
                        open=opened, require_procfs=lambda _:None, group_exists=lambda _:True,
                        info=state, group_members=lambda _:list(tasks),
                        has_witness=lambda pid,w:env[pid]==w,
                        pinned=lambda pid:contextlib.nullcontext(local[pid]),
                        handle_exited=lambda fd:fd=='unrelated' and tasks[710][2],
                        signal_member=lambda pid,st,sig,fd:sends.append(fd)):
            with self.subTest('wrong local target'), self.assertRaises(ValueError):
                inspect(700,'222','proof',9)
            del tasks[700]
            tasks[710] = (700,700,True,'223',None)
            with self.subTest('false zombie absence'), self.assertRaises(ValueError):
                inspect(700,'222','proof',9)
            fixture = root/'tests/fixtures/signal-foundation-fixture.py'
            with patch('runpy.run_path',return_value={**g,'linux_witness':lambda *_:True}), \
                 patch.object(os,'pidfd_open',lambda _:42,create=True), patch.object(os,'close',lambda _:None), \
                 patch.dict(os.environ,LC_FOUNDATION_FIXTURE='proof'), patch.object(sys,'platform','linux'), \
                 patch.object(sys,'argv',[str(fixture),'710','SIGKILL']), \
                 patch.object(signal,'pidfd_send_signal',lambda fd,sig:sends.append('unrelated'),create=True):
                with self.subTest('fixture'), self.assertRaises(ValueError):
                    exec(compile(fixture.read_text(),str(fixture),'exec'),{'__file__':str(fixture)})
            self.assertEqual(sends, [])

    def test_empty_environment_during_exec_requires_a_fresh_positive_witness(self):
        witness = b"LECTURE_GUARD_WITNESS=proof/birth"
        for reads, expected in (([b"", witness+b"\0"], True),
                                ([b"", b""], False),
                                ([b"OTHER=present\0"], False)):
            with self.subTest(reads=len(reads), expected=expected):
                remaining = list(reads)
                def opened(path, mode):
                    self.assertEqual(path, "/proc/710/environ")
                    stream = BytesIO(remaining.pop(0))
                    stream.fileno = lambda: 7
                    return stream
                with patch.dict(g, open=opened, require_procfs=lambda _:None):
                    self.assertEqual(g["linux_witness"](710, witness), expected)
                    self.assertEqual(remaining, [])

    def test_adapter_reports_incomplete_snapshot(self):
        root = Path(__file__).resolve().parents[2]
        observer = root/'tests/fixtures/observe-adapter.py'
        def gone(_): raise ProcessLookupError
        output = StringIO()
        with patch('runpy.run_path',return_value={**g,'validate_procfs_view':lambda:None,'group_members':gone}), \
             patch.object(sys,'argv',[str(observer),'700','birth','guard']), contextlib.redirect_stdout(output):
            exec(compile(observer.read_text(),str(observer),'exec'),{'__file__':str(observer)})
        self.assertEqual(output.getvalue().strip(), 'null')

    def test_churn(self):
        current = {402}
        forks = [0]

        def stat(pid):
            if pid == zombie:
                return group, group, True, 'zombie-birth', None
            if pid in current:
                current.remove(pid)
                current.add(pid + 1)
                forks[0] += 1
            raise FileNotFoundError

        def pids():
            return [str(zombie), str(next(iter(current)))]

        fake_os = Stub(listdir=lambda _: pids(), scandir=lambda _: contextlib.nullcontext([Stub(name=p) for p in pids()]))
        with patch.dict(g, os=fake_os, sys=Stub(platform='linux'), validate_procfs_view=lambda:None, info=stat, linux_info=stat,
                        proc_directory=lambda: contextlib.nullcontext(123),
                        fork_count=lambda: forks[0], group_exists=lambda _: True,
                        group_members=g['linux_members'], pinned=lambda _: contextlib.nullcontext(7),
                        handle_exited=lambda _: True):
            result = inspect(group, 'registered', 'guard', 9)
            self.assertTrue(current)
            self.assertNotEqual(result, 'absent')

    def test_global_fork_invalidates_an_apparently_complete_zombie_snapshot(self):
        readings = iter([211, 212])
        def stat(pid):
            if pid == group: raise FileNotFoundError
            return group, group, True, 'zombie', None
        with patch.dict(g, sys=Stub(platform='linux'), validate_procfs_view=lambda:None, info=stat, group_exists=lambda _:True,
                        group_members=lambda _:[zombie], fork_count=lambda:next(readings),
                        pinned=lambda _:contextlib.nullcontext(7), handle_exited=lambda _:True):
            self.assertNotEqual(inspect(group, 'birth', 'guard', 9), 'absent')

    def test_unreaped_direct_child_is_a_real_zombie_only_group(self):
        ready_r, ready_w = os.pipe()
        go_r, go_w = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(ready_r); os.close(go_w)
            os.setsid(); os.write(ready_w, b'1'); os.read(go_r, 1); os._exit(0)
        os.close(ready_w); os.close(go_r)
        try:
            os.read(ready_r, 1)
            birth = g['info'](child)[3]
            os.write(go_w, b'1')
            # Observe exit with no reap. Only the test parent may reap this child.
            import subprocess, time
            for _ in range(200):
                state = subprocess.check_output(['/bin/ps','-p',str(child),'-o','state='], text=True).strip()
                if state.startswith('Z'): break
                time.sleep(.005)
            self.assertTrue(state.startswith('Z'), state)
            # Host forks may legitimately invalidate one Linux enumeration.
            for _ in range(20):
                result = inspect(child, birth, 'test', 0)
                if result == 'absent': break
            self.assertEqual(result, 'absent')
        finally:
            os.close(go_w); os.close(ready_r); os.waitpid(child, 0)

    def test_synthetic_or_hidden_procfs_cannot_prove_a_complete_table(self):
        validate = g.get("validate_proc_mounts", lambda _: None)
        for rows in (b"1 0 0:1 / /proc rw - fuse test rw",
                     b"1 0 0:1 / /proc rw - proc proc rw,hidepid=2",
                     b"1 0 0:1 / /proc rw - proc proc rw\n2 1 0:3 / /proc/stat rw - fuse test rw"):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                validate(rows)
        validate(b"1 0 0:1 / /proc rw - proc proc rw")

    def test_same_tick_guard_replacement(self):
        signals = []
        state = group, group, False, 'same-tick', None
        with patch.dict(g, sys=Stub(platform='linux'), validate_procfs_view=lambda:None, info=lambda _:state, group_exists=lambda _:True,
                        group_members=lambda _:[group], has_witness=lambda *_:False,
                        fork_count=lambda:10, pinned=lambda _:contextlib.nullcontext(7),
                        handle_exited=lambda _:False, signal_member=lambda *args:signals.append(args)):
            try:
                inspect(group,'same-tick','old-guard',9)
            except ValueError:
                pass
            self.assertEqual(signals, [])

    def test_pidfd_precedes_witness(self):
        generation = ['old']
        targets = []

        def witness(*_):
            generation[0] = 'replacement'
            return True  # old process had the expected initial environment

        def deliver(pid, snapshot, sig, handle=None):
            targets.append(handle if handle is not None else generation[0])

        def stat(pid):
            if pid == group: raise FileNotFoundError
            return group, group, False, 'same-tick', None

        with patch.dict(g, sys=Stub(platform='linux'), validate_procfs_view=lambda:None, info=stat, group_exists=lambda _:True,
                        group_members=lambda _:[402], has_witness=witness, fork_count=lambda:10,
                        pinned=lambda _:contextlib.nullcontext(generation[0]),
                        handle_exited=lambda h:h != generation[0], signal_member=deliver):
            inspect(group,'birth','guard',9)
            self.assertNotIn('replacement', targets)


if __name__ == '__main__':
    main()
