// Index déclarés sur une collection (DESIGN §7, État de la P1) : une seule liste typée.
// - champ : clés triées (valeur, id), pour find ;
// - intervalle : clés triées (début, id) et, par segment, la plus grande durée, pour inWindow ;
// - points : index de Hilbert par segment (x, y), pour inBox ;
// - texte : clés triées (mot, id) des mots des champs texte, pour search.
// Clé interne d'un index : `field:<chemin>`, `interval:<nom>`, `point:<nom>`.

import type { Doc } from '../engine';
import { NeuroneDBError } from '../errors';
import { encodeValue, foldScalar, keysOf, numberAt, parsePath, valuesAt, type Scalar } from './fields';
import { compileValue, extract, extractKeyed, type Cast, type CompiledValue, type ValuePick } from '../planner/values';
import { tokenize } from './fulltext/tokenize';

/**
 * Expression d'un index de champ (planner/values.ts) : repli, choix, conversions ; `keyed` : index par
 * clé, chaque valeur choisie rangée sous la valeur du champ `keyed` de son objet (`clé ‖ valeur`).
 */
export interface IndexExpr {
  fallback?: string[];
  pick?: ValuePick;
  cast?: Cast[];
  keyed?: string;
}

export type IndexSpec =
  | { kind: 'field'; path: string; fold: boolean; expr?: IndexExpr }
  | { kind: 'interval'; name: string; start: string; end?: string }
  | { kind: 'point'; name: string; x: string; y: string }
  | { kind: 'text'; name: string; paths: string[] };

/** JSON aux clés triées : la même expression écrite autrement garde la même forme. */
export function canonical(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

export function specKey(s: IndexSpec): string {
  if (s.kind !== 'field') return `${s.kind}:${s.name}`;
  return s.expr === undefined ? `field:${s.path}` : `field:${s.path}#${canonical(s.expr)}`;
}

/** Séparateur de la clé et de la valeur d'une entrée d'index par clé. */
export const KEYED_SEP = '\u0001';

/** Entrée `clé ‖ valeur encodée` d'un index par clé (la valeur repliée si l'index l'est). */
export function keyedValue(key: string, v: Scalar, fold: boolean): string {
  return key + KEYED_SEP + encodeValue(fold ? foldScalar(v) : v);
}

const compiledExprs = new WeakMap<object, CompiledValue>();

function compiledOf(spec: Extract<IndexSpec, { kind: 'field' }>): CompiledValue {
  let c = compiledExprs.get(spec);
  if (c === undefined) {
    const e = spec.expr!;
    compiledExprs.set(spec, (c = compileValue({ path: spec.path, ...(e.fallback ? { fallback: e.fallback } : {}), ...(e.pick ? { pick: e.pick } : {}), ...(e.cast ? { cast: e.cast } : {}) })));
  }
  return c;
}

/**
 * Valeurs d'un document pour un index de champ, telles que l'index les range et les compare : le
 * chemin, l'expression, ou les entrées `clé ‖ valeur` d'un index par clé (déjà repliées).
 */
export function fieldValues(doc: Doc, spec: Extract<IndexSpec, { kind: 'field' }>): Scalar[] {
  if (spec.expr === undefined) return valuesAt(doc, parsePath(spec.path));
  if (spec.expr.keyed !== undefined) return extractKeyed(doc, compiledOf(spec), spec.expr.keyed).map(([k, v]) => keyedValue(k, v, spec.fold));
  return extract(doc, compiledOf(spec)).values;
}

/** Clés d'un document dans un index de champ (sans doublon). */
export function fieldKeys(doc: Doc, spec: Extract<IndexSpec, { kind: 'field' }>): string[] {
  if (spec.expr === undefined) return keysOf(doc, parsePath(spec.path), spec.fold);
  const fold = spec.fold && spec.expr.keyed === undefined;
  return [...new Set(fieldValues(doc, spec).map((v) => encodeValue(fold ? foldScalar(v) : v) + '\u0000' + doc.id))];
}

/** L'index replie-t-il ses valeurs au moment de la comparaison (un index par clé les range déjà repliées) ? */
export const foldsAtCompare = (spec: Extract<IndexSpec, { kind: 'field' }>) => spec.fold && spec.expr?.keyed === undefined;

export function sameSpec(a: IndexSpec, b: IndexSpec): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function checkName(name: string): void {
  if (typeof name !== 'string' || name === '' || name.length > 128) throw new NeuroneDBError('INVALID', "Nom d'index invalide");
}

/**
 * Intervalles longs gardés à part, au plus, par segment et par index d'intervalles : la remontée dans le
 * temps d'`inWindow` ne se règle que sur la durée des autres (un intervalle de 30 ans ne fait pas relire
 * tout l'historique). Rangés dans le manifeste (chiffré).
 */
export const LONG_INTERVALS = 256;

/** Intervalle long : id, début, fin. */
export type LongInterval = [string, number, number];

/** Les `LONG_INTERVALS` plus longs d'une suite d'intervalles, et la plus grande durée des autres. */
export class LongIntervals {
  private long: { id: string; start: number; end: number }[] = [];
  /** Durées au plus égales sont rangées avec les autres. */
  private threshold = 0;
  /** Plus grande durée parmi les autres. */
  restMax = 0;

  add(id: string, start: number, end: number): void {
    const span = end - start;
    if (span <= this.threshold) {
      if (span > this.restMax) this.restMax = span;
      return;
    }
    this.long.push({ id, start, end });
    if (this.long.length >= 2 * LONG_INTERVALS) this.prune();
  }

  private prune(): void {
    this.long.sort((a, b) => b.end - b.start - (a.end - a.start));
    const dropped = this.long.splice(LONG_INTERVALS);
    for (const d of dropped) if (d.end - d.start > this.restMax) this.restMax = d.end - d.start;
    if (dropped.length > 0) this.threshold = Math.max(this.threshold, dropped[0]!.end - dropped[0]!.start);
  }

  /** Liste finale (seulement les durées supérieures à celles des autres). */
  finish(): LongInterval[] {
    this.prune();
    return this.long.filter((e) => e.end - e.start > this.restMax).map((e) => [e.id, e.start, e.end]);
  }
}

/** Accumule les entrées d'un index pour un segment : chaque document avec sa ligne (rang d'ajout ou position). */
export class IndexBuilder {
  /** Champ, intervalle : clés (non triées). */
  readonly keys: string[] = [];
  /** Intervalle : intervalles longs gardés à part, et plus grande durée des autres. */
  readonly spans = new LongIntervals();
  /** Points : coordonnées et ligne de chaque point. */
  readonly xs: number[] = [];
  readonly ys: number[] = [];
  readonly rows: number[] = [];
  private readonly a: string[];
  private readonly b: string[] | null;
  private readonly texts: string[][] = [];

  constructor(readonly spec: IndexSpec) {
    if (spec.kind === 'field') (this.a = parsePath(spec.path)), (this.b = null);
    else if (spec.kind === 'interval') (this.a = parsePath(spec.start)), (this.b = spec.end === undefined ? null : parsePath(spec.end));
    else if (spec.kind === 'point') (this.a = parsePath(spec.x)), (this.b = parsePath(spec.y));
    else {
      this.a = [];
      this.b = null;
      this.texts = spec.paths.map(parsePath);
    }
  }

  add(doc: Doc, row: number): void {
    const s = this.spec;
    if (s.kind === 'field') {
      for (const k of fieldKeys(doc, s)) this.keys.push(k);
    } else if (s.kind === 'interval') {
      const start = numberAt(doc, this.a);
      if (start === undefined) return; // sans début : hors de la chronologie
      const end = this.b === null ? undefined : numberAt(doc, this.b);
      this.spans.add(doc.id, start, end !== undefined && end > start ? end : start);
      this.keys.push(encodeValue(start) + '\u0000' + doc.id);
    } else if (s.kind === 'text') {
      for (const w of wordsOf(doc, this.texts)) this.keys.push(w + '\u0000' + doc.id);
    } else {
      const x = numberAt(doc, this.a);
      const y = numberAt(doc, this.b!);
      if (x === undefined || y === undefined) return;
      this.xs.push(x);
      this.ys.push(y);
      this.rows.push(row);
    }
  }
}

/** Mots (sans doublon) des valeurs texte d'un document aux chemins donnés (tableaux de textes compris). */
export function wordsOf(doc: Doc, paths: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  for (const p of paths) for (const v of valuesAt(doc, p)) if (typeof v === 'string') for (const w of tokenize(v)) out.add(w);
  return [...out];
}

/** Début et fin effective d'un document pour un index d'intervalles (fin absente ou antérieure : un instant). */
export function intervalOf(doc: Doc, spec: Extract<IndexSpec, { kind: 'interval' }>): { start: number; end: number } | null {
  const start = numberAt(doc, parsePath(spec.start));
  if (start === undefined) return null;
  const end = spec.end === undefined ? undefined : numberAt(doc, parsePath(spec.end));
  return { start, end: end !== undefined && end >= start ? end : start };
}

/** Coordonnées d'un document pour un index de points (null si l'une manque ou n'est pas un nombre fini). */
export function pointOf(doc: Doc, spec: Extract<IndexSpec, { kind: 'point' }>): { x: number; y: number } | null {
  const x = numberAt(doc, parsePath(spec.x));
  const y = numberAt(doc, parsePath(spec.y));
  return x === undefined || y === undefined ? null : { x, y };
}
