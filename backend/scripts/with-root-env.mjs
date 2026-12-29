import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnv = path.resolve(__dirname, '../../.env');
const localEnv = path.resolve(__dirname, '../.env');

if (fs.existsSync(rootEnv)) {
  dotenv.config({ path: rootEnv, override: false });
} else if (fs.existsSync(localEnv)) {
  dotenv.config({ path: localEnv, override: false });
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('Usage: node scripts/with-root-env.mjs <command> [args...]');
  process.exit(1);
}

const isWin = process.platform === 'win32';
const binCandidates = [
  path.resolve(__dirname, '../node_modules/.bin', isWin ? `${cmd}.cmd` : cmd),
  path.resolve(__dirname, '../../node_modules/.bin', isWin ? `${cmd}.cmd` : cmd),
];
const resolvedCmd = binCandidates.find((p) => fs.existsSync(p)) ?? cmd;

const child = isWin
  ? spawn(
      [resolvedCmd, ...args]
        .map((arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
        .join(' '),
      {
        stdio: 'inherit',
        shell: true,
        env: process.env,
      }
    )
  : spawn(resolvedCmd, args, {
      stdio: 'inherit',
      shell: false,
      env: process.env,
    });

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
