/// <reference lib="webworker" />
// Point d'entrée du Worker : une base par Worker, sur OPFS (`neuronedb/<nom>/`). Toute erreur est
// renvoyée au client sous forme typée ; aucune promesse n'est laissée sans gestionnaire.

import { BulkLoader, Engine } from '../engine';
import { NeuroneDBError, toShape } from '../errors';
import type { Reply, Request } from '../protocol';
import { isBusyError, loadSqlite, opfsDeltaVfs } from '../delta/sqlite';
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

async function handle(req: Request): Promise<unknown> {
  switch (req.op) {
    case 'open': {
      if (engine !== null) throw new NeuroneDBError('INVALID', 'Base déjà ouverte dans ce Worker');
      const { name, key, ...opts } = req.args;
      if (typeof name !== 'string' || !NAME.test(name) || name === '.' || name === '..') throw new NeuroneDBError('INVALID', `Nom de base invalide : ${String(name)}`);
      try {
        // Delta : pool opfs-sahpool propre à la base, sous neuronedb/<nom>/delta (hors de la purge des orphelins).
        const sqlite3 = await loadSqlite();
        const deadline = Date.now() + (opts.busyTimeoutMs ?? 5000);
        let vfs: string;
        for (;;) {
          try {
            vfs = await opfsDeltaVfs(sqlite3, name);
            break;
          } catch (err) {
            if (!isBusyError(err)) throw err;
            if (Date.now() > deadline) throw new NeuroneDBError('BUSY', 'Delta de la base encore pris (autre onglet, ou Worker précédent pas encore libéré)');
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        engine = await Engine.open(await OpfsDir.at(['neuronedb', name]), { ...opts, key, delta: { sqlite3, vfs, filename: '/delta.sqlite3' } });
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
