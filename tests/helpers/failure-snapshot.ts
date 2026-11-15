/** Observe before teardown, preserving the exact initiating wait/assertion error. */
export async function withFailureSnapshot<T>(operation:()=>Promise<T>,snapshot:()=>Promise<void>,captureError:(error:unknown)=>Promise<void>):Promise<T>{
  try{return await operation();}catch(error){
    try{await snapshot();}catch(observationError){await captureError(observationError).catch(()=>{});}
    throw error;
  }
}
