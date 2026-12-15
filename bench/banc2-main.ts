import type { Banc2Message, Banc2Request, Banc2Result } from './banc2-worker';

declare global {
  interface Window {
    __banc2Result?: { ok: true; result: Banc2Result } | { ok: false; message: string; stack?: string };
  }
}

const params = new URLSearchParams(location.search);
const req: Banc2Request = { size: params.get('size') ?? 'small', runs: Number(params.get('runs') ?? 20) };
const out = document.getElementById('log')!;
const print = (text: string) => {
  out.textContent += text + '\n';
  console.log(`[banc2] ${text}`);
};

print(`banc 2 (TypeScript contre Rust/WASM), jeu ${req.size}, ${req.runs} cas par requête`);
const worker = new Worker(new URL('./banc2-worker.ts', import.meta.url), { type: 'module' });
worker.onmessage = (ev: MessageEvent<Banc2Message>) => {
  const m = ev.data;
  if (m.type === 'log') print(m.text);
  else if (m.type === 'done') {
    print('terminé');
    window.__banc2Result = { ok: true, result: m.result };
  } else {
    print(`erreur : ${m.message}`);
    window.__banc2Result = { ok: false, message: m.message, stack: m.stack };
  }
};
worker.onerror = (ev) => {
  print(`erreur du Worker : ${ev.message}`);
  window.__banc2Result = { ok: false, message: ev.message };
};
worker.postMessage(req);
