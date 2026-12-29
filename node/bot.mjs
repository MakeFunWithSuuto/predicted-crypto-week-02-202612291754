// CLI runner for Silverpine Crypto Desk (predicted-crypto-week-02, Node 22+, stdlib only).
// Launches SilverpineDesk in continuous 24/7 mode (or single-cycle DRY_RUN=1 ONCE=1 mode).

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SilverpineDesk } from './silverpine.mjs';

async function launch() {
  const desk = new SilverpineDesk({
    dryRun: process.env.DRY_RUN === '1',
    pollSec: Number(process.env.POLL_INTERVAL_SEC ?? '60'),
  });
  await desk.run({ once: process.env.ONCE === '1' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  launch().catch((err) => {
    console.error(`[${new Date().toISOString()}] Silverpine fatal: ${err.message}`);
    process.exit(1);
  });
}
