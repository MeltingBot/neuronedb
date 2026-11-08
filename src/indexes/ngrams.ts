// Trigrammes d'un texte, pour l'index de morceaux de mots (storage/ngrams.ts) : en points de code
// (jamais en unités UTF-16), le texte borné par une marque de début et une de fin, pour qu'un début ou
// une fin de deux caractères ait déjà ses trigrammes (« ab » au début : `\u0002ab`).

/** Longueur d'un morceau, en points de code. */
export const NGRAM = 3;
export const GRAM_START = '\u0002';
export const GRAM_END = '\u0003';

function grams(cps: readonly string[], out: Set<string>): void {
  for (let i = 0; i + NGRAM <= cps.length; i++) out.add(cps.slice(i, i + NGRAM).join(''));
}

/** Trigrammes (sans doublon) d'une valeur rangée, bornée par les marques de début et de fin. */
export function gramsOf(text: string, out: Set<string> = new Set()): Set<string> {
  grams([GRAM_START, ...Array.from(text), GRAM_END], out);
  return out;
}

/**
 * Trigrammes qu'une valeur contient forcément si elle satisfait `op` avec ce texte (déjà replié comme
 * l'index) : `contains` le texte, `starts` la marque de début puis le texte, `ends` le texte puis la
 * marque de fin. null : texte trop court pour en avoir un (l'index ne restreint rien).
 */
export function gramsNeeded(op: 'contains' | 'starts' | 'ends', text: string): string[] | null {
  const cps = Array.from(text);
  const bounded = op === 'starts' ? [GRAM_START, ...cps] : op === 'ends' ? [...cps, GRAM_END] : cps;
  if (bounded.length < NGRAM) return null;
  const out = new Set<string>();
  grams(bounded, out);
  return [...out];
}
