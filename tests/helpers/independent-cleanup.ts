/** Test fixtures must attempt every independently owned cleanup even on failure. */
export async function independentCleanup(actions:ReadonlyArray<()=>unknown|Promise<unknown>>):Promise<unknown[]> {
  const failures:unknown[]=[];
  for(const action of actions)try{await action();}catch(error){failures.push(error);}
  return failures;
}

/** The adapter fixture has one registration; a matching host receipt retires it. */
export async function cleanupRegisteredGuard(registry:{readonly size:number},action:()=>unknown|Promise<unknown>) {
  if(registry.size)await action();
}
