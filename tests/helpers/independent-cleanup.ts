/** Test fixtures must attempt every independently owned cleanup even on failure. */
export async function independentCleanup(actions:ReadonlyArray<()=>unknown|Promise<unknown>>):Promise<unknown[]> {
  const failures:unknown[]=[];
  for(const action of actions)try{await action();}catch(error){failures.push(error);}
  return failures;
}
