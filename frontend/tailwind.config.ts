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
          navy: '#0B0E11',
          'navy-deep': '#14181D',
          'ops-navy': '#050708',
          'ops-slate': '#0E1216',
          teal: '#0ECB81',
          'teal-dark': '#0AB572',
          emerald: '#0ECB81',
          mint: 'rgba(14, 203, 129, 0.12)',
          amber: '#F0B90B',
          crimson: '#F6465D',
          canvas: '#000000',
          surface: '#0B0E11',
          elevated: '#14181D',
          ink: '#EAECEF',
          muted: '#848E9C',
          subtle: '#5E6673',
          border: '#1E2329',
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
