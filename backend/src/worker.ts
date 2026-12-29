import { assertProductionEnvSafe } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './db/prisma.js';
import { recoverStaleOutboxLocks, runOutboxWorkerCycle } from './modules/outbox.js';

assertProductionEnvSafe();

const WORKER_ID = `worker-${process.pid}`;
let running = true;

async function start() {
  logger.info({ workerId: WORKER_ID }, 'Starting Veltro PostgreSQL outbox worker');
  await recoverStaleOutboxLocks();

  while (running) {
    try {
      const processed = await runOutboxWorkerCycle(WORKER_ID);
      if (processed > 0) logger.info({ processed }, 'Processed outbox batch');
    } catch (err) {
      logger.error({ err }, 'Outbox worker iteration failed');
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  await prisma.$disconnect();
}

process.on('SIGINT', () => {
  running = false;
});
process.on('SIGTERM', () => {
  running = false;
});

void start();
