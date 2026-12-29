import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { assertProductionEnvSafe, env } from './config/env.js';
import { logger } from './config/logger.js';
import { createApp } from './app.js';
import { prisma } from './db/prisma.js';
import { seedDatabase } from './db/seed.js';
import { recoverStaleOutboxLocks, runOutboxWorkerCycle } from './modules/outbox.js';

assertProductionEnvSafe();

interface NextAppInstance {
  prepare(): Promise<void>;
  close(): Promise<void>;
  getRequestHandler(): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  getUpgradeHandler(): (
    req: http.IncomingMessage,
    socket: Socket,
    head: Buffer
  ) => Promise<void>;
}

function resolveFrontendDir(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../frontend'),
    path.resolve(process.cwd(), 'frontend'),
    path.resolve(process.cwd(), '../frontend'),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json'))) ?? null;
}

function loadNextFactory(frontendDir: string) {
  const pkgJsonPath = path.join(frontendDir, 'package.json');
  const req = createRequire(fs.existsSync(pkgJsonPath) ? pkgJsonPath : __filename);
  const mod = req('next') as
    | ((opts: { dev: boolean; dir: string; hostname: string; port: number }) => NextAppInstance)
    | { default: (opts: { dev: boolean; dir: string; hostname: string; port: number }) => NextAppInstance };
  return typeof mod === 'function' ? mod : mod.default;
}

async function bootstrapSandboxIfEmpty() {
  if (!env.SANDBOX_MODE || !env.AUTO_SEED_SANDBOX) return;
  try {
    const userCount = await prisma.user.count();
    if (userCount === 0) {
      await seedDatabase(prisma);
      logger.info('Auto-seeded empty sandbox database on startup');
    }
  } catch (err) {
    logger.warn({ err }, 'Skipped startup sandbox auto-seed');
  }
}

function startEmbeddedWorkerLoop() {
  if (!env.RUN_EMBEDDED_WORKER) return null;
  const workerId = `embedded-${process.pid}`;
  let busy = false;
  logger.info({ workerId }, 'Embedded outbox & expiry worker enabled inside unified server');
  void recoverStaleOutboxLocks().catch(() => {});
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void runOutboxWorkerCycle(workerId)
      .catch((err) => logger.error({ err }, 'Embedded outbox cycle error'))
      .finally(() => {
        busy = false;
      });
  }, 5000);
  timer.unref();
  return timer;
}

async function main() {
  const apiApp = createApp();
  const frontendDir = env.SERVE_FRONTEND ? resolveFrontendDir() : null;
  let nextApp: NextAppInstance | null = null;
  let nextHandler: ReturnType<NextAppInstance['getRequestHandler']> | null = null;

  if (frontendDir) {
    const createNext = loadNextFactory(frontendDir);
    const isDev = env.NODE_ENV !== 'production';
    nextApp = createNext({
      dev: isDev,
      dir: frontendDir,
      hostname: '0.0.0.0',
      port: env.PORT,
    });
    await nextApp.prepare();
    nextHandler = nextApp.getRequestHandler();
  }

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?', 1)[0] || '/';

    if (pathname === '/v1' || pathname.startsWith('/v1/') || !nextHandler) {
      apiApp(req, res);
      return;
    }

    void nextHandler(req, res).catch((err) => {
      logger.error({ err, pathname }, 'Unhandled Next.js request error');
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('Internal Server Error');
      }
    });
  });

  if (nextApp) {
    const upgradeHandler = nextApp.getUpgradeHandler();
    server.on('upgrade', (req, socket, head) => {
      void upgradeHandler(req, socket as Socket, head).catch(() => {
        socket.destroy();
      });
    });
  }

  void bootstrapSandboxIfEmpty();

  server.listen(env.PORT, '0.0.0.0', () => {
    logger.info(
      { port: env.PORT, sandbox: env.SANDBOX_MODE, frontendServed: Boolean(nextHandler) },
      'Veltro unified server listening'
    );
    startEmbeddedWorkerLoop();
  });

  const shutdown = async () => {
    logger.info('Shutting down Veltro unified server...');
    server.close();
    if (nextApp) {
      await nextApp.close().catch(() => {});
    }
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((err) => {
  logger.error({ err }, 'Fatal unified server startup failure');
  process.exit(1);
});
