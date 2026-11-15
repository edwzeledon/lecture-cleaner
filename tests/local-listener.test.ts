import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
it('fails closed on supervisor/group/witness changes and unavailable kernel listener evidence',()=>{
  const result=execFileSync(process.env.PYTHON||'python3',['-I','-S','tests/fixtures/local-listener-inspection.py'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});expect(result).toBe('');
});
