"""Deterministic fail-closed readiness interleavings; no signals or sockets."""
import contextlib
import io
import runpy
from pathlib import Path
from types import SimpleNamespace as Stub
from unittest import TestCase, main
from unittest.mock import patch

owned = runpy.run_path(str(Path(__file__).resolve().parents[2]/'scripts/inspect-process-group.py'))['owned_listener']
g=owned.__globals__
linux_listener=runpy.run_path(str(Path(__file__).resolve().parents[2]/'scripts/inspect-process-group.py'))['linux_listener']
class Listener(TestCase):
 def setup(self, **changes):
  group=400
  defaults=dict(sys=Stub(platform='darwin'),pinned=lambda _:contextlib.nullcontext(None),handle_exited=lambda _:False,
   info=lambda pid:(group,group,False,'birth' if pid==group else 'child',1),has_witness=lambda *_:True,
   group_members=lambda _:[group,401],darwin_listener=lambda pid,host,port:pid==401)
  defaults.update(changes);return patch.dict(g,defaults)
 def test_requires_positive_owned_endpoint(self):
  with self.setup():self.assertEqual(owned(400,'birth','guard','127.0.0.1',3000),'listening')
  with self.setup(darwin_listener=lambda *_:False):self.assertEqual(owned(400,'birth','guard','127.0.0.1',3000),'not-listening')
 def test_birth_group_session_and_witness_mismatch_fail_closed(self):
  for state in [(400,400,False,'wrong',1),(500,400,False,'birth',1),(400,500,False,'birth',1),(400,400,True,'birth',1)]:
   with self.subTest(state=state),self.setup(info=lambda _:state),self.assertRaises(ValueError):owned(400,'birth','guard','127.0.0.1',3000)
  with self.setup(has_witness=lambda *_:False),self.assertRaises(ValueError):owned(400,'birth','guard','127.0.0.1',3000)
 def test_lookup_errors_never_authorize_readiness(self):
  def unavailable(*_):raise PermissionError('incomplete kernel evidence')
  with self.setup(darwin_listener=unavailable),self.assertRaises(PermissionError):owned(400,'birth','guard','127.0.0.1',3000)
 def test_changed_identity_after_positive_socket_observation_fails_closed(self):
  changed=[False]
  def listening(*_):changed[0]=True;return True
  def info(pid):return (400,400,False,'changed' if changed[0] else 'birth',1)
  with self.setup(group_members=lambda _:[400],darwin_listener=listening,info=info),self.assertRaises(ValueError):owned(400,'birth','guard','127.0.0.1',3000)
 def linux_tables(self, failure=None):
  table=b'header\n 0: 0100007F:0BB8 00000000:0000 0A 0 0 0 0 0 123\n'
  class Stream(io.BytesIO):
   def fileno(self):return 1
  def read(file, *_):
   if str(file).endswith('/tcp6'):raise FileNotFoundError('IPv6 table absent')
   if failure is not None:raise failure('Required IPv4 evidence unavailable')
   return Stream(table)
  def entries(folder):return contextlib.nullcontext([Stub(path=folder+'/4')])
  def link(file):return 'socket:[ipc]' if '/400/' in file else 'socket:[123]'
  return dict(open=read,require_procfs=lambda _:None,sys=Stub(platform='linux',byteorder='little'),
   os=Stub(stat=lambda _:Stub(st_ino=42),scandir=entries,readlink=link))
 def test_ipv4_group_with_ipc_only_supervisor_does_not_require_tcp6(self):
  with patch.dict(linux_listener.__globals__,self.linux_tables()),self.setup(sys=Stub(platform='linux'),validate_procfs_view=lambda:None,linux_listener=linux_listener):
   self.assertEqual(owned(400,'birth','guard','127.0.0.1',3000),'listening')
 def test_explicit_ipv6_requires_its_table(self):
  with patch.dict(linux_listener.__globals__,self.linux_tables()),self.setup(sys=Stub(platform='linux'),validate_procfs_view=lambda:None,linux_listener=linux_listener),self.assertRaises(FileNotFoundError):
   owned(400,'birth','guard','::1',3000)
 def test_missing_or_denied_required_ipv4_evidence_fails_closed(self):
  for failure in [FileNotFoundError, PermissionError, OSError]:
   with patch.dict(linux_listener.__globals__,self.linux_tables(failure)),self.setup(sys=Stub(platform='linux'),validate_procfs_view=lambda:None,linux_listener=linux_listener),self.assertRaises(failure):
    owned(400,'birth','guard','127.0.0.1',3000)
if __name__=='__main__':main()
