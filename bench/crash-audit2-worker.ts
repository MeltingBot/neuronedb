/// <reference lib="webworker" />
// Audit du moteur sur une base du banc de crash : pour des ids donnés, segments qui les contiennent,
// masques qui les visent, lignes du delta. Ouvre le moteur (la purge des orphelins peut s'appliquer).
import { loadSqlite, opfsDeltaVfs } from '../src/delta/sqlite';
import { Engine } from '../src/engine';
import { OpfsDir } from '../src/storage/fs';

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async (ev: MessageEvent<{ key: Uint8Array | null; ids: string[] }>) => {
  try {
    const sqlite3 = await loadSqlite();
    const vfs = await opfsDeltaVfs(sqlite3, 'crash');
    const engine = await Engine.open(await OpfsDir.at(['neuronedb', 'crash']), { key: ev.data.key, delta: { sqlite3, vfs, filename: '/delta.sqlite3' } });
    const e = engine as unknown as { colls: Map<string, any>; delta: any; body: any };
    const c = e.colls.get('c');
    const rows = e.delta.load();
    const out: unknown[] = [];
    for (const id of ev.data.ids) {
      const segs = [];
      for (const seg of c.segments) {
        const [p] = await seg.positions([id]);
        const m = c.masks.get(seg.meta.id)?.byId.get(id);
        segs.push({ seg: seg.meta.id, pos: p, masked: m ?? null, carried: seg.masks.filter((x: any) => x.id === id) });
      }
      out.push({ id, segs, inDelta: c.docs.get(id) ?? null, deltaMaskRows: rows.masks.filter((x: any) => x.id === id), deltaDocRows: rows.docs.filter((x: any) => x.id === id).length });
    }
    const maskTargets: Record<string, number> = {};
    for (const [seg, ms] of c.masks) maskTargets[seg] = ms.size;
    scope.postMessage({ ok: true, flushedSeq: e.body.flushedSeq, deltaSeq: e.delta.lastSeq, maskTargets, segments: c.segments.map((s: any) => s.meta.id), deltaRows: { docs: rows.docs.length, masks: rows.masks.length, maskSegs: [...new Set(rows.masks.map((x: any) => x.seg))] }, out });
  } catch (err) {
    scope.postMessage({ ok: false, message: String(err), stack: (err as Error).stack });
  }
};
