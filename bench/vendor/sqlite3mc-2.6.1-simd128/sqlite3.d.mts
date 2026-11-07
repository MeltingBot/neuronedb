// Types du build SQLite3MultipleCiphers : même API JS que @sqlite.org/sqlite-wasm, plus les fonctions sqlite3mc_*.
import type sqlite3InitModule from '@sqlite.org/sqlite-wasm';
declare const init: typeof sqlite3InitModule;
export default init;
