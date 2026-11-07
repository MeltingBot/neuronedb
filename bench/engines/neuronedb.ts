// Moteur de banc branché sur l'API publique de NeuroneDB (src/index.ts), première tranche de la P1 :
// les appels sont chargés en masse dans un segment, et l'algorithme commun des bancs passe par
// `adjacent`. Ses empreintes doivent être celles du prototype `segments`.

import type { CallRecord } from '../../generator/types';
import { NeuroneDB, type BulkLoad, type EngineStats } from '../../src/index';
import { type EngineInfo, type GraphEngine, type Kind, type RecordOf, type Window } from './types';

const NAME = 'bench';

export interface NeuroneDBBenchOptions {
  key: Uint8Array | null;
  cacheBytes?: number;
}

export class NeuroneDBEngine implements GraphEngine {
  readonly name: 'neuronedb' | 'neuronedb-key';
  readonly kinds = ['calls'] as const;
  readonly verifyWrongKey?: () => Promise<void>;
  private db: NeuroneDB | null = null;
  private loader: BulkLoad | null = null;
  private notes: Record<string, unknown> = {};
  private last: EngineStats | null = null;
  /** Arêtes envoyées au chargement en cours (le segment n'est visible qu'après `commit`). */
  private pending = 0;

  constructor(private readonly opts: NeuroneDBBenchOptions) {
    this.name = opts.key === null ? 'neuronedb' : 'neuronedb-key';
    if (opts.key !== null) this.verifyWrongKey = () => this.checkWrongKey();
  }

  private need(): NeuroneDB {
    if (this.db === null) throw new Error('Base non ouverte');
    return this.db;
  }

  async init(): Promise<void> {}

  private connect(key: Uint8Array | null = this.opts.key): Promise<NeuroneDB> {
    return NeuroneDB.open({ name: NAME, ...(key === null ? {} : { key }), cacheBytes: this.opts.cacheBytes });
  }

  async recreate(): Promise<void> {
    await this.close();
    const root = await navigator.storage.getDirectory();
    const top = await root.getDirectoryHandle('neuronedb', { create: true });
    await top.removeEntry(NAME, { recursive: true }).catch(() => {});
    this.db = await this.connect();
    this.loader = await this.db.bulkLoad('calls');
    this.pending = 0;
  }

  async open(): Promise<void> {
    const t0 = performance.now();
    this.db = await this.connect();
    this.notes['openMs'] = Math.round(performance.now() - t0);
    this.last = await this.db.stats();
  }

  /** Ferme puis rouvre la base : caches du moteur vides (mesure à froid). */
  async reopen(): Promise<void> {
    await this.close();
    this.db = await this.connect();
  }

  /** Sonde du banc : la base répond-elle encore ? */
  async probe(): Promise<string> {
    const s = await this.need().stats();
    return `répond, ${this.pending} arêtes envoyées, cache ${s.cacheAllocatedBytes} o`;
  }

  async close(): Promise<void> {
    await this.db?.close();
    this.db = null;
  }

  async insert<K extends Kind>(kind: K, rows: RecordOf<K>[]): Promise<void> {
    if (kind !== 'calls' || this.loader === null) throw new Error(`${this.name} : seuls les appels sont chargés`);
    await this.loader.add((rows as CallRecord[]).map((c) => ({ from: c.caller, to: c.callee, at: c.ts })));
    this.pending += rows.length;
  }

  async afterImport(): Promise<void> {
    if (this.loader === null) throw new Error('Aucun chargement en cours');
    const t0 = performance.now();
    this.notes['commit'] = await this.loader.commit();
    this.notes['commitMs'] = Math.round(performance.now() - t0);
    this.loader = null;
    // On rouvre : les requêtes portent sur ce qu'une ouverture réelle charge.
    await this.close();
    await this.open();
  }

  async count(kind: Kind): Promise<number> {
    if (kind !== 'calls') return 0;
    if (this.loader !== null) return this.pending;
    return (await this.need().stats()).collections['calls']?.edges ?? 0;
  }

  expand(frontier: string[], w: Window): Promise<[string, string][]> {
    return this.need().adjacent('calls', frontier, { window: w });
  }

  private async checkWrongKey(): Promise<void> {
    await this.close();
    let refused = false;
    try {
      (await this.connect(Uint8Array.from(this.opts.key!, (b) => b ^ 0xff))).close();
    } catch (err) {
      if ((err as { code?: string }).code !== 'WRONG_KEY') throw err;
      refused = true;
    }
    if (!refused) throw new Error('Mauvaise clé acceptée par NeuroneDB');
    await this.open();
  }

  info(): EngineInfo {
    return {
      name: this.name,
      version: '0.0.0-p1-tranche1',
      notes: {
        model: `NeuroneDB (src/), segment d'arêtes, ${this.opts.key === null ? 'en clair' : 'AES-256-GCM'}, cache borné dans une arène fixe`,
        encrypted: this.opts.key !== null,
        stats: this.last,
        ...this.notes,
      },
    };
  }
}
