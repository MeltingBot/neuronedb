/// <reference lib="webworker" />
// Point d'entrée du Worker : une base par Worker, sur OPFS (`neuronedb/<nom>/`). Toute erreur est
// renvoyée au client sous forme typée ; aucune promesse n'est laissée sans gestionnaire.

import { BulkLoader, Engine, type ProgressFn } from '../engine';
import { NeuroneDBError, toShape } from '../errors';
import type { LiveEvent, ProgressEvent, Reply, Request } from '../protocol';
import { copyBase } from '../storage/copy';
import { OpfsDir } from '../storage/fs';
import { isBaseName } from '../shared';

const scope = self as unknown as DedicatedWorkerGlobalScope;

let engine: Engine | null = null;
/** Abonnements : id choisi par le client → id du moteur. */
const subs = new Map<number, number>();
const loaders = new Map<number, BulkLoader>();
let nextLoader = 1;

function need(): Engine {
  if (engine === null) throw new NeuroneDBError('CLOSED', 'Base non ouverte');
  return engine;
}

function loader(id: number): BulkLoader {
  const l = loaders.get(id);
  if (l === undefined) throw new NeuroneDBError('CLOSED', 'Chargement inconnu ou terminé');
  return l;
}

function checkName(name: unknown): asserts name is string {
  if (!isBaseName(name)) throw new NeuroneDBError('INVALID', `Nom de base invalide : ${String(name)}`);
}

/** Rappel d'avancement d'une requête : relayé au client, au plus un message par 100 ms et par étape (la fin d'une étape toujours). */
function progressTo(id: number): ProgressFn {
  let last = 0;
  let step = '';
  return (p) => {
    const now = Date.now();
    if (p.step === step && p.done < p.total && now - last < 100) return;
    last = now;
    step = p.step;
    const msg: ProgressEvent = { progress: id, step: p.step, done: p.done, total: p.total };
    scope.postMessage(msg);
  };
}

async function handle(req: Request, id: number): Promise<unknown> {
  switch (req.op) {
    case 'copy': {
      if (engine !== null) throw new NeuroneDBError('INVALID', 'Copie : une base est ouverte dans ce Worker');
      checkName(req.from);
      checkName(req.to);
      if (req.from === req.to) throw new NeuroneDBError('INVALID', 'Copie : même nom de base');
      const free = async () => {
        const e = await navigator.storage.estimate().catch(() => null);
        return e?.quota === undefined || e.usage === undefined ? null : e.quota - e.usage;
      };
      return copyBase(await OpfsDir.at(['neuronedb', req.from]), await OpfsDir.at(['neuronedb', req.to]), free);
    }
    case 'open': {
      if (engine !== null) throw new NeuroneDBError('INVALID', 'Base déjà ouverte dans ce Worker');
      const { name, key, ...opts } = req.args;
      checkName(name);
      try {
        engine = await Engine.open(await OpfsDir.at(['neuronedb', name]), { ...opts, key });
      } finally {
        key?.fill(0); // copie reçue du client : elle n'est plus utile une fois les clés importées
      }
      return null;
    }
    case 'bulkLoad.begin': {
      const id = nextLoader++;
      loaders.set(id, await need().bulkLoad(req.collection, { edges: req.edges }));
      return id;
    }
    case 'bulkLoad.add':
      await loader(req.loader).add(req.batch, req.progress ? { onProgress: progressTo(id) } : {});
      return null;
    case 'bulkLoad.commit': {
      const l = loader(req.loader);
      loaders.delete(req.loader);
      return l.commit(req.progress ? { onProgress: progressTo(id) } : {});
    }
    case 'bulkLoad.abort':
      await loaders.get(req.loader)?.abort();
      loaders.delete(req.loader);
      return null;
    case 'adjacent':
      return need().adjacentPacked(req.collection, req.ids, req.window);
    case 'ensureCollection':
      return need().ensureCollection(req.collection, { edges: req.edges });
    case 'get':
      return need().get(req.collection, req.id);
    case 'getMany':
      return need().getMany(req.collection, req.ids);
    case 'subscribe': {
      const e = need();
      if (subs.has(req.sub)) throw new NeuroneDBError('INVALID', 'Abonnement déjà ouvert');
      const live = req.sub;
      const { id, result } = await e.subscribe(req.query, (u) => {
        const msg: LiveEvent = 'result' in u ? { live, result: u.result } : { live, error: toShape(u.error) };
        scope.postMessage(msg);
      });
      subs.set(live, id);
      return result;
    }
    case 'unsubscribe': {
      const id = subs.get(req.sub);
      if (id !== undefined) engine?.unsubscribe(id);
      subs.delete(req.sub);
      return null;
    }
    case 'writeMany':
      return need().writeMany(req.ops);
    case 'putMany':
      return need().putMany(req.collection, req.docs);
    case 'deleteMany':
      return need().deleteMany(req.collection, req.ids);
    case 'flush':
      return need().flush();
    case 'compact':
      return need().compact(req.collection);
    case 'dropCollection':
      return need().dropCollection(req.collection);
    case 'ensureIndex':
      return need().ensureIndex(req.collection, req.path, { fold: req.fold, ...req.expr });
    case 'ensureGeoIndex':
      return need().ensureGeoIndex(req.collection, req.path, (req.expr ?? {}) as never);
    case 'ensureWordIndex':
      return need().ensureWordIndex(req.collection, req.path, req.expr ?? {});
    case 'ensureNgramIndex':
      return need().ensureNgramIndex(req.collection, req.path, { fold: req.fold, ...req.expr });
    case 'dropIndex':
      return need().dropIndex(req.collection, req.path, { ...req.expr, ...(req.kind ? { kind: req.kind } : {}), ...(req.discard ? { discard: true } : {}) });
    case 'find':
      return need().find(req.collection, { where: req.where, limit: req.limit, after: req.after });
    case 'findIds':
      return need().findIds(req.collection, { where: req.where, limit: req.limit, after: req.after });
    case 'count':
      return need().count(req.collection, { where: req.where });
    case 'scan':
      return need().scan(req.collection, { limit: req.limit, after: req.after });
    case 'snapshot.open':
      return need().openSnapshot(req.collection);
    case 'snapshot.scan':
      return need().scanSnapshot(req.snapshot, { limit: req.limit, after: req.after });
    case 'snapshot.release':
      return need().releaseSnapshot(req.snapshot);
    case 'collections':
      return need().collections();
    case 'ensurePointIndex':
      return need().ensurePointIndex(req.collection, req.name, { x: req.x, y: req.y, ...(req.where ? { where: req.where } : {}) });
    case 'ensureIntervalIndex':
      return need().ensureIntervalIndex(req.collection, req.name, { start: req.start, ...(req.end === undefined ? {} : { end: req.end }), ...req.expr });
    case 'inBox':
      return need().inBox(req.collection, req.name, req.rect, { limit: req.limit, ...(req.idSet === undefined ? {} : { idSet: req.idSet }) });
    case 'idSet':
      return need().idSet(req.ids);
    case 'dropIdSet':
      return need().dropIdSet(req.set);
    case 'query':
      return need().query(req.collection, req.expr, { limit: req.limit, after: req.after, indexOnly: req.indexOnly });
    case 'reach':
      return need().reach(req.collection, req.ids, { depth: req.depth, window: req.window });
    case 'edgesAmong':
      return need().edgesAmong(req.collection, req.ids, { window: req.window });
    case 'edgesBetween':
      return need().edgesBetween(req.collection, req.a, req.b, { window: req.window, limit: req.limit, after: req.after });
    case 'histogram':
      return need().histogram(req.collection, req.id, { window: req.window, buckets: req.buckets, direction: req.direction });
    case 'contacts':
      return need().contacts(req.collection, req.id, { window: req.window, limit: req.limit });
    case 'entriesOf':
      return need().entriesOf(req.collection, req.requests, { direction: req.direction, limit: req.limit });
    case 'countBy':
      return need().countBy(req.collection, req.path, { ...req.index, ...(req.limit === undefined ? {} : { limit: req.limit }), ...(req.idSet === undefined ? {} : { idSet: req.idSet }) });
    case 'gridCount':
      return need().gridCount(req.collection, req.name, req.rect, { cols: req.cols, rows: req.rows }, req.idSet === undefined ? {} : { idSet: req.idSet });
    case 'similarNodes':
      return need().similarNodes(req.collection, req.id, { k: req.k, window: req.window });
    case 'ensureVectorIndex':
      return need().ensureVectorIndex(req.collection, req.name, { path: req.path, dims: req.dims });
    case 'similar':
      return need().similar(req.collection, req.name, req.vector, { k: req.k, among: req.among, where: req.where });
    case 'ensureTextIndex':
      return need().ensureTextIndex(req.collection, req.name, req.paths);
    case 'search':
      return need().search(req.collection, req.name, req.text, { limit: req.limit, after: req.after, prefix: req.prefix, rank: req.rank });
    case 'inWindow':
      return need().inWindow(req.collection, req.name, req.window, { limit: req.limit, after: req.after });
    case 'path':
      return need().path(req.collection, req.a, req.b, { maxDepth: req.maxDepth, window: req.window });
    case 'neighbors':
      return need().neighbors(req.collection, req.id, { depth: req.depth, window: req.window, limit: req.limit });
    case 'stats':
      return need().stats();
    case 'close':
      for (const l of loaders.values()) await l.abort();
      loaders.clear();
      engine?.close();
      engine = null;
      subs.clear();
      return null;
  }
}

// Les requêtes sont traitées une à une, dans l'ordre d'arrivée. Quand il n'en reste plus en attente,
// les abonnements des collections modifiées sont réévalués : une notification par lot d'écritures.
const pending: { id: number; req: Request }[] = [];
let draining = false;

/** Requêtes en lecture seule : servies aux points de pause d'une opération longue. */
const READS = new Set<Request['op']>(['get', 'getMany', 'adjacent', 'find', 'findIds', 'count', 'countBy', 'scan', 'collections', 'inBox', 'query', 'reach', 'edgesAmong', 'edgesBetween', 'histogram', 'contacts', 'entriesOf', 'gridCount', 'idSet', 'dropIdSet', 'search', 'inWindow', 'path', 'neighbors', 'stats', 'similar', 'similarNodes']);

async function run({ id, req }: { id: number; req: Request }): Promise<void> {
  let reply: Reply;
  try {
    reply = { id, ok: true, result: await handle(req, id) };
  } catch (err) {
    reply = { id, ok: false, error: toShape(err) };
  }
  scope.postMessage(reply);
}

/**
 * Point de pause d'une opération longue (compaction, validation d'un chargement, construction d'un
 * index) : les lectures en tête de la file, arrivées avant toute écriture en attente, sont servies une
 * à une ; une lecture arrivée après une écriture attend celle-ci (elle doit la voir).
 */
async function serveReads(): Promise<void> {
  while (pending.length > 0 && READS.has(pending[0]!.req.op)) await run(pending.shift()!);
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pending.length > 0) {
      const next = pending.shift()!;
      await run(next);
      if (next.req.op === 'open') engine?.setPause(serveReads);
      if (pending.length === 0 && engine?.stale) await engine.refresh().catch(() => {}); // erreurs : envoyées à chaque abonné
    }
  } finally {
    draining = false;
  }
}

scope.onmessage = (ev: MessageEvent<{ id: number; req: Request }>) => {
  pending.push(ev.data);
  void drain();
};
