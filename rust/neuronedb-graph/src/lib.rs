//! Banc 2 de NeuroneDB (BIGDATA.md §9) : le noyau de parcours de `bench/engines/traverse.ts`, porté
//! ligne à ligne en Rust, sur le même CSR temporel (`bench/engines/csr.ts`) : même disposition des
//! tableaux, mêmes clés (`sec * 1000 + ms`, comparées en f64 comme en JavaScript), même choix
//! « pousser » / « tirer » (ALPHA = 14), mêmes allocations par appel. Seul le langage change.
//!
//! Interface C minimale pour JavaScript : `graph_new` réserve les tableaux, que l'hôte remplit par
//! les pointeurs `graph_offsets`, `graph_nbr`, `graph_sec` et `graph_ms`, puis `graph_set_keys`.
//! Chaque parcours écrit son résultat dans un tampon lu par `graph_out` et rend sa longueur.

/// Valeur de Beamer et al. pour le passage de « pousser » à « tirer ».
const ALPHA: i64 = 14;

pub struct Graph {
    n: usize,
    offsets: Vec<u32>,
    nbr: Vec<u32>,
    sec: Vec<u32>,
    ms: Vec<u16>,
    min_key: f64,
    max_key: f64,
    out: Vec<u32>,
}

impl Graph {
    pub fn new(n: usize, total: usize) -> Graph {
        Graph {
            n,
            offsets: vec![0; n + 1],
            nbr: vec![0; total],
            sec: vec![0; total],
            ms: vec![0; total],
            min_key: f64::INFINITY,
            max_key: f64::NEG_INFINITY,
            out: Vec::new(),
        }
    }

    #[inline]
    fn key_at(&self, i: usize) -> f64 {
        self.sec[i] as f64 * 1000.0 + self.ms[i] as f64
    }

    #[inline]
    fn degree(&self, v: usize) -> i64 {
        (self.offsets[v + 1] - self.offsets[v]) as i64
    }

    fn covers_all(&self, w0: f64, w1: f64) -> bool {
        w0 <= self.min_key && w1 >= self.max_key
    }

    fn lower_bound(&self, v: usize, t: f64) -> usize {
        let mut lo = self.offsets[v] as usize;
        let mut hi = self.offsets[v + 1] as usize;
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if self.key_at(mid) < t {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    /// Plage [start, end) des arêtes de v dans la fenêtre.
    #[inline]
    fn window_range(&self, v: usize, w0: f64, w1: f64, all: bool) -> (usize, usize) {
        if all {
            return (self.offsets[v] as usize, self.offsets[v + 1] as usize);
        }
        let start = self.lower_bound(v, w0);
        let mut lo = start;
        let mut hi = self.offsets[v + 1] as usize;
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if self.key_at(mid) <= w1 {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        (start, lo)
    }

    fn total(&self) -> i64 {
        self.offsets[self.n] as i64
    }

    /// Nœuds atteints en au plus `depth` sauts depuis `start`, par des arêtes de la fenêtre (start exclu).
    pub fn neighborhood(&self, start: usize, depth: u32, w0: f64, w1: f64) -> Vec<u32> {
        if start >= self.n {
            return Vec::new();
        }
        let all = self.covers_all(w0, w1);
        let mut level = vec![-1i32; self.n];
        level[start] = 0;
        let mut reached: Vec<u32> = Vec::new();
        let mut frontier: Vec<u32> = vec![start as u32];
        let mut frontier_edges = self.degree(start);
        let mut remaining = self.total() - frontier_edges;
        let mut d: i32 = 0;
        while (d as u32) < depth && !frontier.is_empty() {
            let pull = frontier_edges * ALPHA > remaining;
            let mut next: Vec<u32> = Vec::new();
            let mut next_edges: i64 = 0;
            if !pull {
                for &u in &frontier {
                    let (s, e) = self.window_range(u as usize, w0, w1, all);
                    for i in s..e {
                        let v = self.nbr[i] as usize;
                        if level[v] != -1 {
                            continue;
                        }
                        level[v] = d + 1;
                        next.push(v as u32);
                        next_edges += self.degree(v);
                    }
                }
            } else {
                for v in 0..self.n {
                    if level[v] != -1 {
                        continue;
                    }
                    let (s, e) = self.window_range(v, w0, w1, all);
                    for i in s..e {
                        if level[self.nbr[i] as usize] == d {
                            level[v] = d + 1;
                            next.push(v as u32);
                            next_edges += self.degree(v);
                            break;
                        }
                    }
                }
            }
            reached.extend_from_slice(&next);
            remaining -= next_edges;
            frontier = next;
            frontier_edges = next_edges;
            d += 1;
        }
        reached
    }

    /// Voisins (dans la fenêtre) à la fois de a et de b, a et b exclus.
    pub fn common_neighbors(&self, a: usize, b: usize, w0: f64, w1: f64) -> Vec<u32> {
        if a >= self.n || b >= self.n {
            return Vec::new();
        }
        let all = self.covers_all(w0, w1);
        let mut mark = vec![0u8; self.n];
        let (s, e) = self.window_range(a, w0, w1, all);
        for i in s..e {
            mark[self.nbr[i] as usize] = 1;
        }
        mark[a] = 0;
        mark[b] = 0;
        let mut out: Vec<u32> = Vec::new();
        let (s, e) = self.window_range(b, w0, w1, all);
        for i in s..e {
            let v = self.nbr[i] as usize;
            if mark[v] == 1 {
                mark[v] = 2;
                out.push(v as u32);
            }
        }
        out
    }

    fn side(&self, root: usize) -> Side {
        let mut level = vec![-1i32; self.n];
        let mut parent = vec![-1i32; self.n];
        level[root] = 0;
        parent[root] = root as i32;
        let edges = self.degree(root);
        Side { level, parent, frontier: vec![root as u32], depth: 0, frontier_edges: edges, remaining: self.total() - edges }
    }

    /// Plus court chemin de a à b (au plus `max_depth` sauts) par des arêtes de la fenêtre, ou None.
    /// Parcours bidirectionnel : on avance le côté dont le front porte le moins d'arêtes.
    pub fn shortest_path(&self, a: usize, b: usize, max_depth: u32, w0: f64, w1: f64) -> Option<Vec<u32>> {
        if a >= self.n || b >= self.n {
            return None;
        }
        if a == b {
            return Some(vec![a as u32]);
        }
        let all = self.covers_all(w0, w1);
        let mut sa = self.side(a);
        let mut sb = self.side(b);
        while sa.depth + sb.depth < max_depth && !sa.frontier.is_empty() && !sb.frontier.is_empty() {
            let (s, o) = if sa.frontier_edges <= sb.frontier_edges { (&mut sa, &sb) } else { (&mut sb, &sa) };
            let pull = s.frontier_edges * ALPHA > s.remaining;
            let d = s.depth as i32;
            let mut next: Vec<u32> = Vec::new();
            let mut next_edges: i64 = 0;
            let mut meet: i64 = -1;
            if !pull {
                'outer: for &u in &s.frontier {
                    let (st, e) = self.window_range(u as usize, w0, w1, all);
                    for i in st..e {
                        let v = self.nbr[i] as usize;
                        if s.level[v] != -1 {
                            continue;
                        }
                        s.level[v] = d + 1;
                        s.parent[v] = u as i32;
                        if o.level[v] != -1 {
                            meet = v as i64;
                            break 'outer;
                        }
                        next.push(v as u32);
                        next_edges += self.degree(v);
                    }
                }
            } else {
                'outer2: for v in 0..self.n {
                    if s.level[v] != -1 {
                        continue;
                    }
                    let (st, e) = self.window_range(v, w0, w1, all);
                    for i in st..e {
                        let u = self.nbr[i] as usize;
                        if s.level[u] != d {
                            continue;
                        }
                        s.level[v] = d + 1;
                        s.parent[v] = u as i32;
                        if o.level[v] != -1 {
                            meet = v as i64;
                            break 'outer2;
                        }
                        next.push(v as u32);
                        next_edges += self.degree(v);
                        break;
                    }
                }
            }
            if meet != -1 {
                let meet = meet as usize;
                let mut path: Vec<u32> = Vec::new();
                let mut x = meet;
                while x != a {
                    path.push(x as u32);
                    x = sa.parent[x] as usize;
                }
                path.push(a as u32);
                path.reverse();
                let mut x = meet;
                while x != b {
                    x = sb.parent[x] as usize;
                    path.push(x as u32);
                }
                return Some(path);
            }
            s.remaining -= next_edges;
            s.frontier = next;
            s.frontier_edges = next_edges;
            s.depth += 1;
        }
        None
    }
}

struct Side {
    level: Vec<i32>,
    parent: Vec<i32>,
    frontier: Vec<u32>,
    depth: u32,
    frontier_edges: i64,
    remaining: i64,
}

// ---------- interface pour JavaScript ----------

#[no_mangle]
pub extern "C" fn graph_new(n: u32, total: u32) -> *mut Graph {
    Box::into_raw(Box::new(Graph::new(n as usize, total as usize)))
}

/// # Safety
/// `g` vient de `graph_new` et n'a pas encore été libéré.
#[no_mangle]
pub unsafe extern "C" fn graph_free(g: *mut Graph) {
    drop(Box::from_raw(g));
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_offsets(g: *mut Graph) -> *mut u32 {
    (*g).offsets.as_mut_ptr()
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_nbr(g: *mut Graph) -> *mut u32 {
    (*g).nbr.as_mut_ptr()
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_sec(g: *mut Graph) -> *mut u32 {
    (*g).sec.as_mut_ptr()
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_ms(g: *mut Graph) -> *mut u16 {
    (*g).ms.as_mut_ptr()
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_set_keys(g: *mut Graph, min_key: f64, max_key: f64) {
    (*g).min_key = min_key;
    (*g).max_key = max_key;
}

/// # Safety
/// `g` vient de `graph_new`. Le pointeur ne vaut que jusqu'au parcours suivant.
#[no_mangle]
pub unsafe extern "C" fn graph_out(g: *mut Graph) -> *const u32 {
    (*g).out.as_ptr()
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_neighborhood(g: *mut Graph, start: u32, depth: u32, w0: f64, w1: f64) -> u32 {
    let r = (*g).neighborhood(start as usize, depth, w0, w1);
    (*g).out = r;
    (*g).out.len() as u32
}

/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_common_neighbors(g: *mut Graph, a: u32, b: u32, w0: f64, w1: f64) -> u32 {
    let r = (*g).common_neighbors(a as usize, b as usize, w0, w1);
    (*g).out = r;
    (*g).out.len() as u32
}

/// Longueur du chemin trouvé (nœuds), ou -1 s'il n'y en a pas.
/// # Safety
/// `g` vient de `graph_new`.
#[no_mangle]
pub unsafe extern "C" fn graph_shortest_path(g: *mut Graph, a: u32, b: u32, max_depth: u32, w0: f64, w1: f64) -> i32 {
    match (*g).shortest_path(a as usize, b as usize, max_depth, w0, w1) {
        Some(p) => {
            (*g).out = p;
            (*g).out.len() as i32
        }
        None => -1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Graphe : 0-1 (t=1000), 1-2 (t=2000), 2-3 (t=3000), 0-4 (t=4000), 4-3 (t=5000).
    fn sample() -> Graph {
        let edges = [(0u32, 1u32, 1u32), (1, 2, 2), (2, 3, 3), (0, 4, 4), (4, 3, 5)];
        let n = 5;
        let mut g = Graph::new(n, edges.len() * 2);
        for &(a, b, _) in &edges {
            g.offsets[a as usize + 1] += 1;
            g.offsets[b as usize + 1] += 1;
        }
        for v in 0..n {
            g.offsets[v + 1] += g.offsets[v];
        }
        let mut cursor: Vec<u32> = g.offsets[..n].to_vec();
        for &(a, b, s) in &edges {
            for (x, y) in [(a, b), (b, a)] {
                let p = cursor[x as usize] as usize;
                cursor[x as usize] += 1;
                g.nbr[p] = y;
                g.sec[p] = s;
            }
        }
        g.min_key = 1000.0;
        g.max_key = 5000.0;
        g
    }

    #[test]
    fn voisinage() {
        let g = sample();
        let mut r = g.neighborhood(0, 2, 0.0, 1e15);
        r.sort();
        assert_eq!(r, vec![1, 2, 3, 4]);
        assert_eq!(g.neighborhood(0, 2, 0.0, 1500.0), vec![1]);
    }

    #[test]
    fn voisins_communs() {
        let g = sample();
        assert_eq!(g.common_neighbors(0, 2, 0.0, 1e15), vec![1]);
        assert_eq!(g.common_neighbors(0, 3, 0.0, 1e15), vec![4]);
    }

    #[test]
    fn plus_court_chemin() {
        let g = sample();
        let p = g.shortest_path(0, 3, 4, 0.0, 1e15).unwrap();
        assert_eq!(p.len(), 3);
        assert_eq!(p[0], 0);
        assert_eq!(p[2], 3);
        assert_eq!(g.shortest_path(0, 3, 1, 0.0, 1e15), None);
        assert_eq!(g.shortest_path(0, 3, 4, 0.0, 2500.0), None);
    }
}
