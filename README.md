# Fastest Nested JSON Flattener to Dotted CSV — hybrid scanner/parse entry

![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)
![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/Siksuk72/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/Siksuk72/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-entry/reward.svg)

Entry for [Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce) on make.fun.

## Approach

`main.ts` is a one-line `import './main.mjs';` (Node's type-stripping loader
costs measurably more than the extra module hop). All logic is in `main.mjs`,
standard library only.

Two engines share one output builder, and a cheap sample of the first 8 KiB
picks between them:

- **Single-pass scanner** (the usual winner). It never builds an object
  graph. Keys resolve through a trie of dotted paths — a known key is matched
  against the raw input text with `startsWith`, so there is no slice and no
  hash; dotted keys and nested paths that name the same column meet in a
  null-prototype column index. Plain strings are slices of the input, and
  because a plain JSON string cannot hold a raw quote, LF or CR, its CSV
  quoting check is a single comma search. Escaped strings are decoded by
  hand with quotes doubled on the way out (long ones go to `JSON.parse`,
  which decodes faster in C++). Arrays are copied as their own text less
  whitespace between tokens — the input guarantees that equals
  `JSON.stringify(array)` — with the CSV quoting flags collected during the
  same scan. Numbers and booleans are copied as their input tokens, which
  are already in `JSON.stringify` form; `null` becomes an empty cell.
- **JSON.parse + trie walk.** The C++ parser decodes escape-dense text
  faster than JavaScript can, so when the sample's backslash density is high
  this engine runs instead — unless many distinct keys in the sample say the
  table is wide and sparse, where the scanner's advantage is largest.

Rows are stored as flat `[columnIndex, cellText, ...]` pairs. Column names
are sorted once at the end with the default `sort()` (UTF-16 code-unit
order). Sparse rows are assembled from cached comma runs after an insertion
sort of their few cells (a `Float64Array` key sort covers wider sparse
rows); dense rows fill a reused array and `join`. Output lines are appended
to a rope string and written with `writeSync` in batches, which measured
faster than joining the whole output or writing line by line. The input is
read as a buffer and decoded once.

## Local timing

In-process medians (Node 24 on this VM, startup and file I/O excluded) on
synthetic sets shaped like the described hidden tests, plus the kit's
practice example. The hybrid column is what this entry actually runs.

| set | size | JSON.parse+trie | scanner | hybrid |
|---|---|---|---|---|
| practice (kit, ~900 cols) | 783 KiB | 35.7 ms | 23.9 ms | scanner |
| log (5,000 rows) | 948 KiB | 11.3 ms | 8.1 ms | scanner |
| wide sparse (300 cols) | 177 KiB | 8.2 ms | 4.9 ms | scanner |
| arrays | 113 KiB | 3.0 ms | 1.8 ms | scanner |
| deep nesting (indented) | 1.8 MiB | 12.9 ms | 10.0 ms | scanner |
| text (quotes/commas/LF/CR) | 380 KiB | 8.2 ms | 8.2 ms | scanner |
| numbers | 368 KiB | 7.1 ms | 3.8 ms | scanner |
| API users (indented) | 531 KiB | 6.3 ms | 6.0 ms | scanner |
| escape-dense | 368 KiB | 2.2 ms | 5.4 ms | parse |
| log, 20% chars `\u`-escaped | 1.3 MiB | 19.6 ms | 23.7 ms | parse |
| long values | 232 KiB | 2.0 ms | 1.6 ms | scanner |

End to end on the kit practice example (`node main.ts`, startup included,
median of 15): ~200 ms wall on this VM, output byte-identical to the kit
reference. All five kit examples are byte-identical, and 160 randomized
cases (escapes, surrogate pairs, `__proto__`/`constructor` keys, dotted keys
colliding with nested paths, emoji and private-use keys, nested arrays,
exponent numbers, CR/LF/tab in strings, empty objects and rows) match a
naive reference implementation byte for byte.

## License

MIT — see `LICENSE`.
