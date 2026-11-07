// Tests dans les navigateurs, sans intervention (npm run test:browser, après npm run build) :
// paquet construit importé par une page (toute l'API, avec clé), un seul onglet par base, et quelques
// coupures du banc de crash (SIGKILL ou onglet fermé pendant les écritures). Code de sortie 1 au
// premier échec. Les profils sont jetés ; aucun résultat n'est écrit.

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, firefox, type BrowserType, type Page } from 'playwright';
import { createServer } from 'vite';

const { values } = parseArgs({ options: { browsers: { type: 'string', default: 'chromium,firefox' }, kills: { type: 'string', default: '3' } } });
const root = resolve(import.meta.dirname, '../..');
const BROWSERS: Record<string, BrowserType> = { chromium, firefox };
let failures = 0;
const report = (name: string, ok: boolean, detail = '') => {
  process.stdout.write(`${ok ? 'ok    ' : 'ÉCHEC '} ${name}${detail ? ` : ${detail}` : ''}\n`);
  if (!ok) failures++;
};

// Pages servies depuis tests/browser/pages, le paquet depuis dist/.
const server = await createServer({
  root: join(root, 'tests/browser/pages'),
  configFile: false,
  logLevel: 'warn',
  server: { port: 5181, strictPort: true, fs: { allow: [root] } },
  resolve: { alias: { '/dist/': join(root, 'dist') + '/' } },
});
await server.listen();
const url = (p: string) => `http://localhost:5181/${p}`;
try {
  for (const name of values.browsers.split(',')) {
    const type = BROWSERS[name]!;
    const browser = await type.launch({ headless: true });
    try {
      // 1. API complète depuis le paquet construit.
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(url('api.html'));
      await page.waitForFunction(() => (window as unknown as { __result?: unknown }).__result !== undefined, null, { timeout: 60_000 });
      const r = (await page.evaluate(() => (window as unknown as { __result: { ok: boolean; message?: string } }).__result))!;
      report(`${name} : API du paquet`, r.ok, r.message);
      // 2. Un seul onglet par base.
      const tab = async (): Promise<Page> => {
        const p = await ctx.newPage();
        await p.goto(url('tabs.html'));
        await p.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
        return p;
      };
      const a = await tab();
      const b = await tab();
      type W = { NDB: { open(o: { name: string }): Promise<{ close(): Promise<void>; putMany(c: string, d: unknown[]): Promise<void>; get(c: string, id: string): Promise<unknown> }> }; db?: { close(): Promise<void> } };
      await a.evaluate(async () => {
        const w = window as unknown as W;
        w.db = await w.NDB.open({ name: 'onglets' });
      });
      const refused = await b.evaluate(async () => {
        const t = performance.now();
        try {
          await (window as unknown as W).NDB.open({ name: 'onglets' });
          return 'accepté';
        } catch (e) {
          return `${(e as { code: string }).code}:${Math.round(performance.now() - t)}`;
        }
      });
      const [code, ms] = refused.split(':');
      report(`${name} : second onglet refusé tout de suite`, code === 'BUSY' && Number(ms) < 1000, refused);
      const reopened = await a.evaluate(async () => {
        const w = window as unknown as W;
        await w.db!.close();
        for (let i = 0; i < 10; i++) await (await w.NDB.open({ name: 'onglets' })).close();
        return 'ok';
      });
      report(`${name} : fermetures et réouvertures dans un même onglet`, reopened === 'ok');
      const written = await b.evaluate(async () => {
        const db = await (window as unknown as W).NDB.open({ name: 'onglets' });
        await db.putMany('c', [{ id: 'x', v: 1 }]);
        return 'ok';
      });
      await b.close(); // fermeture brutale, sans close()
      const c = await tab();
      const reread = await c.evaluate(async () => {
        const db = await (window as unknown as W).NDB.open({ name: 'onglets' });
        const d = await db.get('c', 'x');
        await db.close();
        return JSON.stringify(d);
      });
      report(`${name} : reprise après la fermeture brutale d'un onglet`, written === 'ok' && reread === '{"id":"x","v":1}', reread);
      await ctx.close();
    } catch (err) {
      report(`${name} : déroulement`, false, String(err));
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
// 3. Coupures courtes du banc de crash.
const crash = spawnSync('npx', ['tsx', 'bench/crash-run.ts', '--browsers', values.browsers, '--kills', values.kills, '--no-save'], { cwd: root, encoding: 'utf8' });
for (const line of (crash.stdout ?? '').split('\n')) if (/coupure/.test(line)) process.stdout.write(`       ${line}\n`);
report(`coupures (${values.kills} par navigateur et par mode de clé)`, crash.status === 0, crash.status === 0 ? '' : (crash.stderr ?? '').slice(-500));
process.stdout.write(failures === 0 ? 'tous les tests navigateur passent\n' : `${failures} échec(s)\n`);
process.exit(failures === 0 ? 0 : 1);
