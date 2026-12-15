// Banc 2 (BIGDATA.md §9) : noyau de parcours de ./traverse porté en Rust (rust/neuronedb-graph),
// sur une copie du même CSR dans la mémoire du module WASM. Mêmes signatures que ./traverse, sur ids entiers.

import type { TemporalCsr, Window } from './csr';

interface Exports {
  memory: WebAssembly.Memory;
  graph_new(n: number, total: number): number;
  graph_free(g: number): void;
  graph_offsets(g: number): number;
  graph_nbr(g: number): number;
  graph_sec(g: number): number;
  graph_ms(g: number): number;
  graph_set_keys(g: number, minKey: number, maxKey: number): void;
  graph_out(g: number): number;
  graph_neighborhood(g: number, start: number, depth: number, w0: number, w1: number): number;
  graph_common_neighbors(g: number, a: number, b: number, w0: number, w1: number): number;
  graph_shortest_path(g: number, a: number, b: number, maxDepth: number, w0: number, w1: number): number;
}

export const GRAPH_WASM = new URL('../../rust/neuronedb-graph/neuronedb_graph.wasm', import.meta.url);

export class RustGraph {
  private constructor(
    private readonly x: Exports,
    private readonly g: number,
  ) {}

  /** Instancie le module et y recopie le CSR. */
  static async load(bytes: ArrayBuffer, csr: TemporalCsr): Promise<RustGraph> {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const x = instance.exports as unknown as Exports;
    const total = csr.offsets[csr.n]!;
    const g = x.graph_new(csr.n, total);
    // La mémoire a pu grandir pendant graph_new : on relit le tampon après.
    const buf = x.memory.buffer;
    new Uint32Array(buf, x.graph_offsets(g), csr.n + 1).set(csr.offsets);
    new Uint32Array(buf, x.graph_nbr(g), total).set(csr.nbr);
    new Uint32Array(buf, x.graph_sec(g), total).set(csr.sec);
    new Uint16Array(buf, x.graph_ms(g), total).set(csr.ms);
    x.graph_set_keys(g, csr.minKey, csr.maxKey);
    return new RustGraph(x, g);
  }

  /** Octets de la mémoire linéaire du module. */
  memoryBytes(): number {
    return this.x.memory.buffer.byteLength;
  }

  private out(len: number): Uint32Array {
    return new Uint32Array(this.x.memory.buffer, this.x.graph_out(this.g), len).slice();
  }

  neighborhood(start: number, depth: number, w: Window): Uint32Array {
    return this.out(this.x.graph_neighborhood(this.g, start, depth, w[0], w[1]));
  }

  commonNeighbors(a: number, b: number, w: Window): Uint32Array {
    return this.out(this.x.graph_common_neighbors(this.g, a, b, w[0], w[1]));
  }

  shortestPath(a: number, b: number, maxDepth: number, w: Window): number[] | null {
    const len = this.x.graph_shortest_path(this.g, a, b, maxDepth, w[0], w[1]);
    return len < 0 ? null : Array.from(this.out(len));
  }

  free(): void {
    this.x.graph_free(this.g);
  }
}
