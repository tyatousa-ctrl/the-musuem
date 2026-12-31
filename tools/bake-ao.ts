/**
 * Bake ambient occlusion for the museum's rooms (client/src/world/ao.ts) in a
 * headless browser and write client/public/assets/bake/ao.bin + ao.json.
 * Needs the client dev server running.
 *   SCREENS_BASE=http://localhost:5173 npm run bake-ao
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const base = process.env.SCREENS_BASE ?? 'http://localhost:5173';
const out = new URL('../client/public/assets/bake/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 320, height: 180 } });
page.on('pageerror', (e) => console.error('[page]', e.message));
page.on('console', (m) => { if (m.text().startsWith('[ao]')) console.log(m.text()); });
// A small view of a small room keeps software rendering out of the way while it bakes.
await page.goto(`${base}/?offline&clean&noao&quality=desktop&cam=service.corridor`, { timeout: 180_000 });
await page.waitForFunction(() => window.__museum?.ready === true, undefined, { timeout: 180_000 });
const t0 = Date.now();
const result = await page.evaluate(async () => {
  const g = (window as any).__museum.game;
  const r = await g.bakeAO((f: number) => console.log(`[ao] ${(f * 100).toFixed(0)}%`));
  let s = '';
  for (let i = 0; i < r.data.length; i += 0x8000) s += String.fromCharCode(...r.data.subarray(i, i + 0x8000));
  return { key: r.key, vertices: r.data.length, b64: btoa(s) };
}, undefined);
writeFileSync(`${out}ao.bin`, Buffer.from(result.b64, 'base64'));
writeFileSync(`${out}ao.json`, JSON.stringify({ key: result.key, vertices: result.vertices, rays: 20 }, null, 1));
console.log(`baked ${result.vertices} vertices in ${((Date.now() - t0) / 1000).toFixed(0)} s (key ${result.key})`);
await browser.close();

declare global { interface Window { __museum?: { ready: boolean } } }
