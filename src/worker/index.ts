/// <reference lib="webworker" />
// Point d'entrée du Worker : une base par Worker, sur OPFS (`neuronedb/<nom>/`). Toute erreur est
// renvoyée au client sous forme typée ; aucune promesse n'est laissée sans gestionnaire.

import { BulkLoader, Engine } from '../engine';
import { NeuroneDBError, toShape } from '../errors';
import type { Reply, Request } from '../protocol';
import { copyBase } from '../storage/copy';
import { OpfsDir } from '../storage/fs';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;

let engine: Engine | null = null;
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
  if (typeof name !== 'string' || !NAME.test(name) || name === '.' || name === '..') throw new NeuroneDBError('INVALID', `Nom de base invalide : ${String(name)}`);
}

async function handle(req: Request): Promise<unknown> {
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
      await loader(req.loader).add(req.batch);
      return null;
    case 'bulkLoad.commit': {
      const l = loader(req.loader);
      loaders.delete(req.loader);
      return l.commit();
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
    case 'ensureIndex':
      return need().ensureIndex(req.collection, req.path, { fold: req.fold });
    case 'find':
      return need().find(req.collection, { where: req.where, limit: req.limit, after: req.after });
    case 'scan':
      return need().scan(req.collection, { limit: req.limit, after: req.after });
    case 'collections':
      return need().collections();
    case 'ensurePointIndex':
      return need().ensurePointIndex(req.collection, req.name, { x: req.x, y: req.y });
    case 'ensureIntervalIndex':
      return need().ensureIntervalIndex(req.collection, req.name, { start: req.start, ...(req.end === undefined ? {} : { end: req.end }) });
    case 'inBox':
      return need().inBox(req.collection, req.name, req.rect, { limit: req.limit });
    case 'ensureTextIndex':
      return need().ensureTextIndex(req.collection, req.name, req.paths);
    case 'search':
      return need().search(req.collection, req.name, req.text, { limit: req.limit, after: req.after, prefix: req.prefix });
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
      return null;
  }
}

// Les requêtes sont traitées une à une, dans l'ordre d'arrivée.
let queue: Promise<void> = Promise.resolve();
scope.onmessage = (ev: MessageEvent<{ id: number; req: Request }>) => {
  const { id, req } = ev.data;
  queue = queue.then(async () => {
    let reply: Reply;
    try {
      reply = { id, ok: true, result: await handle(req) };
    } catch (err) {
      reply = { id, ok: false, error: toShape(err) };
    }
    scope.postMessage(reply);
  });
};
