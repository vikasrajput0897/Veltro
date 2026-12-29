import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnvPath = path.resolve(__dirname, '../.env');

if (fs.existsSync(rootEnvPath)) {
  const raw = fs.readFileSync(rootEnvPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const port = process.env.PORT ?? '3000';
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

console.log(
  `\x1b[32mVeltro Unified Server\x1b[0m -> App + API + Embedded Worker on http://localhost:${port}\n`
);

const child = spawn(npmCmd, ['--workspace=backend', 'run', 'dev'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: process.env,
});

function shutdown() {
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(0), 300);
}

child.on('exit', (code) => {
  process.exit(code ?? 0);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
