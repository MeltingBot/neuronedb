# SQLite3 Multiple Ciphers 2.6.1 (WASM, SIMD128)

Build officiel de SQLite3MultipleCiphers, utilisé seulement par les bancs (variantes `sqlite3mc` et `sqlite3mc-key`, banc 6 du delta, BIGDATA.md §9). Aucun code de `src/` n'en dépend : le delta du moteur est un journal maison depuis le 2026-11-07 (DESIGN, décision 5). Avant toute mise à jour : vérifier la version, les sommes et la compatibilité OPFS sous Chrome, Firefox et Safari.

- Source : <https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.6.1>, archive `sqlite3mc-2.6.1-sqlite-3.54.0-wasm-simd128.zip` (publiée le 2026-10-12).
- SQLite 3.54.0. Le banc de référence (`@sqlite.org/sqlite-wasm`) est en 3.53.4 : on compare donc chaque variante chiffrée à la même variante sans clé, avec ce même binaire.
- SHA-256 de l'archive : `f1b58e94b93560e84d93f533026cb122ccdd42a896b449e6e94fc9b591296e8c`, vérifié contre `sqlite3mc-2.6.1-SHA256SUMS` du même dépôt. La signature cosign (`.sig`, `.pem`) n'a pas été vérifiée.
- Fichiers repris tels quels depuis `jswasm/` : `sqlite3.mjs` (SHA-256 `5308c7cc…61e0`), `sqlite3.wasm` (SHA-256 `ca9324d3…f0dd`).
- Build SIMD128 : exige un moteur WASM avec SIMD (Chromium, Firefox et Safari récents). Son ChaCha20 est vectorisé.
- Licence : MIT (SQLite3MultipleCiphers), domaine public (SQLite).
