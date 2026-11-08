// Requêtes composées (`query`) : un arbre de conditions sur des champs, sans notion propre à un hôte.
//
//   { and: [ … ] }  { or: [ … ] }  { not: … }
//   { path: 'a.b', op, value?, fold?, flags? }
//
// Une feuille porte sur les valeurs scalaires au chemin (un tableau donne ses éléments) : elle est vraie
// si **une** valeur la satisfait (`neq` : si aucune n'est égale ; une valeur absente n'est égale à rien).
// `fold` : 'case' compare sans les majuscules, 'all' sans les majuscules ni les accents (forme de
// `foldText`, celle des index `fold`) ; sans `fold`, la comparaison est exacte. Opérateurs :
//   eq, neq, in            égalité (même type ; textes repliés selon `fold`)
//   gt, gte, lt, lte       ordre, entre valeurs de même type, nombres ou textes
//   exists                 au moins une valeur non nulle
//   contains, starts, ends texte (repliés selon `fold`)
//   regex                  expression régulière (`flags` de JavaScript), sur les textes
//
// Ce module est pur : validation et évaluation sur un document. Le choix des index (planificateur) est
// dans le moteur (`Engine.query`).

import type { Doc } from '../engine';
import { NeuroneDBError } from '../errors';
import { foldText, parsePath, valuesAt, type Scalar } from '../indexes/fields';

export type QueryOp = 'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists' | 'contains' | 'starts' | 'ends' | 'regex';
export type QueryFold = 'case' | 'all';

export interface QueryLeaf {
  path: string;
  op: QueryOp;
  value?: Scalar | Scalar[];
  fold?: QueryFold;
  /** Drapeaux de `regex` (ceux de JavaScript : i, m, s, u). */
  flags?: string;
}

export type QueryExpr = { and: QueryExpr[] } | { or: QueryExpr[] } | { not: QueryExpr } | QueryLeaf;

/** Profondeur et nombre de feuilles au plus d'une requête. */
const MAX_DEPTH = 64;
const MAX_NODES = 10_000;
const MAX_IN = 10_000;
const OPS = new Set<QueryOp>(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains', 'starts', 'ends', 'regex']);

const isScalar = (v: unknown): v is Scalar => v === null || typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** Feuille prête à évaluer : chemin découpé, valeurs repliées, expression compilée. */
export interface CompiledLeaf {
  kind: 'leaf';
  leaf: QueryLeaf;
  parts: string[];
  /** Valeur (ou liste) repliée selon `fold`. */
  value: Scalar | Scalar[] | undefined;
  re: RegExp | null;
}

export type Compiled = { kind: 'and'; children: Compiled[] } | { kind: 'or'; children: Compiled[] } | { kind: 'not'; child: Compiled } | CompiledLeaf;

export function normalize(v: Scalar, fold: QueryFold | undefined): Scalar {
  if (typeof v !== 'string' || fold === undefined) return v;
  return fold === 'all' ? foldText(v) : v.toLowerCase();
}

/** Valide et prépare une requête ; INVALID si elle est mal formée. */
export function compileQuery(expr: unknown): Compiled {
  let nodes = 0;
  const walk = (e: unknown, depth: number): Compiled => {
    if (++nodes > MAX_NODES) throw new NeuroneDBError('INVALID', `query : ${MAX_NODES} nœuds au plus`);
    if (depth > MAX_DEPTH) throw new NeuroneDBError('INVALID', `query : profondeur ${MAX_DEPTH} au plus`);
    if (e === null || typeof e !== 'object' || Array.isArray(e)) throw new NeuroneDBError('INVALID', 'query : nœud invalide');
    const o = e as Record<string, unknown>;
    const keys = Object.keys(o);
    if ('and' in o || 'or' in o) {
      const k = 'and' in o ? 'and' : 'or';
      if (keys.length !== 1 || !Array.isArray(o[k]) || (o[k] as unknown[]).length === 0) throw new NeuroneDBError('INVALID', `query : { ${k}: [au moins une condition] }`);
      return { kind: k, children: (o[k] as unknown[]).map((c) => walk(c, depth + 1)) };
    }
    if ('not' in o) {
      if (keys.length !== 1) throw new NeuroneDBError('INVALID', 'query : { not: condition }');
      return { kind: 'not', child: walk(o.not, depth + 1) };
    }
    const leaf = o as unknown as QueryLeaf;
    if (!OPS.has(leaf.op)) throw new NeuroneDBError('INVALID', `query : opérateur inconnu ${String(leaf.op)}`);
    const parts = parsePath(leaf.path);
    if (leaf.fold !== undefined && leaf.fold !== 'case' && leaf.fold !== 'all') throw new NeuroneDBError('INVALID', "query : fold 'case' ou 'all'");
    for (const k of keys) if (!['path', 'op', 'value', 'fold', 'flags'].includes(k)) throw new NeuroneDBError('INVALID', `query : champ inconnu ${k}`);
    let value: Scalar | Scalar[] | undefined;
    let re: RegExp | null = null;
    if (leaf.op === 'exists') {
      if (leaf.value !== undefined) throw new NeuroneDBError('INVALID', 'query : exists ne prend pas de valeur');
    } else if (leaf.op === 'in') {
      if (!Array.isArray(leaf.value) || leaf.value.length === 0 || leaf.value.length > MAX_IN || !leaf.value.every(isScalar)) {
        throw new NeuroneDBError('INVALID', `query : in attend une liste de 1 à ${MAX_IN} valeurs`);
      }
      value = leaf.value.map((v) => normalize(v, leaf.fold));
    } else {
      if (!isScalar(leaf.value)) throw new NeuroneDBError('INVALID', `query : ${leaf.op} attend une valeur`);
      if (['contains', 'starts', 'ends', 'regex'].includes(leaf.op) && typeof leaf.value !== 'string') throw new NeuroneDBError('INVALID', `query : ${leaf.op} attend un texte`);
      if (['gt', 'gte', 'lt', 'lte'].includes(leaf.op) && typeof leaf.value !== 'number' && typeof leaf.value !== 'string') throw new NeuroneDBError('INVALID', `query : ${leaf.op} attend un nombre ou un texte`);
      value = normalize(leaf.value, leaf.op === 'regex' ? undefined : leaf.fold);
      if (leaf.op === 'regex') {
        if (leaf.flags !== undefined && (typeof leaf.flags !== 'string' || !/^[imsu]*$/.test(leaf.flags))) throw new NeuroneDBError('INVALID', 'query : flags parmi i, m, s, u');
        try {
          re = new RegExp(leaf.value as string, leaf.flags ?? '');
        } catch {
          throw new NeuroneDBError('INVALID', 'query : expression régulière invalide');
        }
      }
    }
    if (leaf.op !== 'regex' && leaf.flags !== undefined) throw new NeuroneDBError('INVALID', 'query : flags seulement pour regex');
    return { kind: 'leaf', leaf, parts, value, re };
  };
  return walk(expr, 0);
}

function sameType(a: Scalar, b: Scalar): boolean {
  return (a === null) === (b === null) && typeof a === typeof b;
}

function matchLeaf(doc: Doc, c: CompiledLeaf): boolean {
  const values = valuesAt(doc, c.parts);
  const fold = c.leaf.fold;
  const v = c.value;
  switch (c.leaf.op) {
    case 'exists':
      return values.some((x) => x !== null);
    case 'eq':
      return values.some((x) => sameType(x, v as Scalar) && normalize(x, fold) === v);
    case 'neq':
      return !values.some((x) => sameType(x, v as Scalar) && normalize(x, fold) === v);
    case 'in':
      return values.some((x) => (v as Scalar[]).some((y) => sameType(x, y) && normalize(x, fold) === y));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return values.some((x) => {
        if (!sameType(x, v as Scalar) || (typeof x !== 'number' && typeof x !== 'string')) return false;
        const a = normalize(x, fold) as number | string;
        const b = v as number | string;
        return c.leaf.op === 'gt' ? a > b : c.leaf.op === 'gte' ? a >= b : c.leaf.op === 'lt' ? a < b : a <= b;
      });
    case 'contains':
    case 'starts':
    case 'ends':
      return values.some((x) => {
        if (typeof x !== 'string') return false;
        const a = normalize(x, fold) as string;
        const b = v as string;
        return c.leaf.op === 'contains' ? a.includes(b) : c.leaf.op === 'starts' ? a.startsWith(b) : a.endsWith(b);
      });
    case 'regex':
      return values.some((x) => typeof x === 'string' && c.re!.test(x));
  }
}

/** La requête est-elle vraie pour ce document ? */
export function matches(doc: Doc, c: Compiled): boolean {
  switch (c.kind) {
    case 'and':
      return c.children.every((x) => matches(doc, x));
    case 'or':
      return c.children.some((x) => matches(doc, x));
    case 'not':
      return !matches(doc, c.child);
    default:
      return matchLeaf(doc, c);
  }
}
