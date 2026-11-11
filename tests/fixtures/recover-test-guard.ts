// Harness cleanup runs in a bounded child: an unknown inspection cannot arm a
// process-fatal fallback in Vitest or falsely retire a registry entry.
import { recoverGuard } from '../../lib/processing/process-group';
const timer = setTimeout(() => process.exit(2), 7000);
void recoverGuard(JSON.parse(process.argv[2]), {termGraceMs:0,onCleanupUncertain(){ process.exitCode=2; }})
  .then(evidence => { console.info(JSON.stringify(evidence)); clearTimeout(timer); })
  .catch(() => { clearTimeout(timer); process.exitCode=2; });
