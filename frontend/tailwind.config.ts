import fs from 'node:fs';
import path from 'node:path';
import type { Config } from 'tailwindcss';

const frontendDir =
  [
    typeof __dirname !== 'undefined' ? __dirname : '',
    process.cwd(),
    path.resolve(process.cwd(), 'frontend'),
    path.resolve(process.cwd(), '../frontend'),
  ].find((dir) => Boolean(dir) && fs.existsSync(path.join(dir, 'src'))) ?? process.cwd();

const contentGlob = (relPath: string) =>
  path.join(frontendDir, relPath).replace(/\\/g, '/');

const config: Config = {
  darkMode: 'class',
  content: [
    contentGlob('src/pages/**/*.{js,ts,jsx,tsx,mdx}'),
    contentGlob('src/components/**/*.{js,ts,jsx,tsx,mdx}'),
    contentGlob('src/app/**/*.{js,ts,jsx,tsx,mdx}'),
  ],
  theme: {
    extend: {
      colors: {
        brand: {
          navy: '#1B2332',
          'navy-deep': '#253044',
          'ops-navy': '#070A12',
          'ops-slate': '#111827',
          teal: '#10B981',
          'teal-dark': '#059669',
          emerald: '#34D399',
          mint: 'rgba(16, 185, 129, 0.12)',
          amber: '#F59E0B',
          crimson: '#FB7185',
          canvas: '#090B0E',
          surface: '#11151C',
          elevated: '#171C26',
          ink: '#F1F5F9',
          muted: '#94A3B8',
          subtle: '#64748B',
          border: '#1F2735',
        },
      },
      boxShadow: {
        card: '0 0 0 1px rgba(255, 255, 255, 0.02)',
        elevated: '0 16px 36px -16px rgba(0, 0, 0, 0.75)',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};

export default config;
