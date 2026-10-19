// Contrat commun aux moteurs comparés en P0. Les algorithmes de requête (bench/queries.ts)
// sont partagés : chaque moteur ne fournit que des accès élémentaires, réalisés avec ses propres index.

import type { CallRecord, MessageRecord, PositionRecord } from '../../generator/types';

export type Kind = 'calls' | 'positions' | 'messages';
export type Window = readonly [number, number];

export interface Box {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export interface PositionRow {
  id: string;
  msisdn: string;
  ts: number;
  lat: number;
  lon: number;
  source: PositionRecord['source'];
}

export interface Histogram {
  byHour: number[];
  byDay: number[];
}

export interface EngineInfo {
  name: string;
  version: string;
  /** Schéma, index et réglages utilisés, recopiés dans le fichier de résultats. */
  notes: Record<string, unknown>;
}

export type RecordOf<K extends Kind> = K extends 'calls'
  ? CallRecord
  : K extends 'positions'
    ? PositionRecord
    : MessageRecord;

export interface Engine {
  readonly name: 'sqlite' | 'sqlite-cache' | 'sqlite-bulk' | 'dexie';
  /** Charge le moteur (module WASM, VFS…) sans ouvrir de base. */
  init(): Promise<void>;
  /** Supprime la base si elle existe, puis la crée avec son schéma et ses index. */
  recreate(): Promise<void>;
  open(): Promise<void>;
  close(): Promise<void>;
  /** Écrit un lot dans une seule transaction. */
  insert<K extends Kind>(kind: K, rows: RecordOf<K>[]): Promise<void>;
  /** Appelé une fois après l'import (statistiques du planificateur, par exemple). */
  afterImport(): Promise<void>;
  count(kind: Kind): Promise<number>;
  getCall(id: string): Promise<CallRecord | undefined>;
  /** Incrémente la durée des appels donnés, dans une seule transaction. */
  updateCalls(ids: string[]): Promise<void>;
  deleteCalls(ids: string[]): Promise<void>;

  /** Arêtes (nœud du front, voisin) des appels dans la fenêtre, dans les deux sens. */
  expand(frontier: string[], window: Window): Promise<[string, string][]>;
  /** Positions dont les coordonnées tombent dans la boîte, filtre exact compris ; `limit` borne le résultat (ordre libre). */
  positionsInBox(box: Box, window: Window | null, limit?: number): Promise<PositionRow[]>;
  positionsOf(msisdn: string, window: Window): Promise<PositionRow[]>;
  histogram(msisdn: string, periodStart: number): Promise<Histogram>;
  /** Messages contenant au moins un des termes, émis par un des expéditeurs, dans la fenêtre. */
  messagesMatching(terms: string[], senders: string[], window: Window): Promise<string[]>;

  info(): EngineInfo;
}

/** Découpe un texte comme le tokeniseur unicode61 de FTS5 (minuscules, sans diacritiques). */
export function tokenize(text: string): string[] {
  const words = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
  return [...new Set(words)];
}
