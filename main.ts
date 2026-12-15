// main.ts is only an import hop: Node 22 type-stripping for .ts costs more
// at startup than loading plain main.mjs, so all logic lives in main.mjs.
import './main.mjs';
