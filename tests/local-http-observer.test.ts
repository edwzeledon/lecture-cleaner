import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

for(const mode of ['return','throw'])it.each(['setup','module-observation','http-entry','http-finish','resolve-entry','resolve-result','server-match'])(
  `keeps original HTTP, resolver and matcher ${mode} behavior when %s observation fails`,boundary=>{
    const result=JSON.parse(execFileSync(process.execPath,['tests/fixtures/http-observer-control.cjs',path.resolve('tests/fixtures/local-http-observer.cjs'),boundary,mode],{encoding:'utf8'}));
    expect(result).toMatchObject({boundary,mode,handlerCalls:1,originalResultAndException:true,receiversAndArguments:true});
  });
