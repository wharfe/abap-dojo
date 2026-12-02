# check_syntax / unknown_types diagnosis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add two enum parameters to `run_result` — `check_kind` and `missing_namespace` — so GA4 can separate "a standard object we do not carry" from "the user's code is wrong" inside `check_syntax` and `unknown_types` (#56).

**Architecture:** A new pure module `src/workers/checkSyntaxKind.ts` matches abaplint's message against whole-sentence templates and returns only enum values; `classifySyntaxError` calls it. The enums live in `src/types/diagnostics.ts` (no `@abaplint` import), `analytics.ts` allowlists them and scopes them in `refine()`, `App.tsx` passes them to `track()`.

**Tech Stack:** TypeScript, Vitest, `@abaplint/core` 2.120.42, `@abaplint/transpiler` config.

**Spec:** `/private/tmp/claude-501/-Users-wharfe-dev-abap-dojo/b6cf54f5-1a1b-4e6b-ab28-e07ab4232360/scratchpad/spec-56.md` (copied into the PR body at the end).

## Global Constraints

- Only enum values leave the browser. The extracted name is used to compute the enum and is never returned from `checkSyntaxKind.ts`.
- `check_kind` values, exactly: `missing_object`, `undeclared`, `interface_method`, `other`.
- `missing_namespace` values, exactly: `local`, `namespaced`, `customer`, `sap`. Decided in this order, case-insensitive: `^/[^/]+/` → `namespaced`; `^(LCL|LIF|LCX|LTC|LTD|LTY|LTT|LT|LS|LV|LO|GTY|GTT|GT|GS|GV|GO|TTY|TY|TT)_` → `local`; `^[ZY]` → `customer`; anything else of identifier shape → `sap` (NOT "SAP standard": also hallucinated names and unprefixed local names). For check_syntax missing_object templates, a captured name that does not match `^(?:/[A-Za-z0-9_]+/)?[A-Za-z][A-Za-z0-9_]*$` (`#`, `lcl=>ty_b`) or equals `ME` (case-insensitive) makes the result `{ checkKind: "other" }` — the cause is not necessarily a missing object. For unknown_types / interface_method a non-identifier name just gets no namespace.
- Coverage gaps are acceptable (they stay visible as `other` / no namespace); a WRONG bucket is a bug. Do not widen a template beyond the probed shapes to chase coverage.
- `check_kind` only when `syntax_key === "check_syntax"`. `missing_namespace` only when (`check_syntax` and `check_kind` ∈ {`missing_object`, `interface_method`}) or `syntax_key === "unknown_types"`. Both only on `outcome === "syntax_error"`.
- `src/types/diagnostics.ts` and `src/utils/analytics.ts` import nothing from `@abaplint/*`.
- Existing parameters' values do not change; `structureShapes.expected.json` stays byte-identical (it contains no `check_syntax` / `unknown_types` case — checked).
- Every message template regex is anchored at both ends (`namespaceOf`'s prefix tests are start-anchored only, by design). A message that matches no template is `other` (check_syntax) or carries no namespace (unknown_types) — never defaulted to `sap`.

## Review Focus

1. Local names used before their definition (`lcl_app`, `ty_x`, `lt_data`) must be `local`, not `sap`; `/ui2/cl_json` must be `namespaced`, not `customer`. → Task 1 test `namespaceOf` + Task 3 fixture.
2. An `unknown_types` message of an unlisted shape (e.g. `IF_X unknown` is listed, `Variable "X" contains unknown: something else` is not) must carry NO namespace. → Task 1 test "unmatched unknown_types".
3. A crafted name containing ` not found` or quotes must still yield only an enum. → Task 1 test "crafted source".
4. `check_kind` attached to a non-`check_syntax` key, or to a non-`syntax_error` outcome, is stripped by `refine()`. → Task 2 tests.
5. An `@abaplint/core` bump that rewords a template must fail a test, not silently move counts to `other`. → Task 3 fixture (compared with `toEqual`, so an extra `missingNamespace` also fails).

---

### Task 1: Message classifier

**Files:**
- Create: `src/workers/checkSyntaxKind.ts`
- Test: `src/workers/checkSyntaxKind.test.ts`
- Modify: `src/types/diagnostics.ts` (after `StructureKind`, ~line 79; and `SyntaxDiagnostics`, ~line 160)
- Modify: `src/workers/syntaxDiagnostics.ts:195-217` (`classifySyntaxError`)
- Modify: `src/workers/syntaxDiagnostics.test.ts:114,131` (exact `toEqual` expectations still hold — they use other keys; verify)

**Interfaces:**
- Produces in `src/types/diagnostics.ts`:
  - `export const CHECK_KINDS = ["missing_object", "undeclared", "interface_method", "other"] as const;` `export type CheckKind`
  - `export const MISSING_NAMESPACES = ["local", "namespaced", "customer", "sap"] as const;` `export type MissingNamespace`
  - `SyntaxDiagnostics.checkKind?: CheckKind; SyntaxDiagnostics.missingNamespace?: MissingNamespace;` (doc comment: scope + "the name never travels")
- Produces in `src/workers/checkSyntaxKind.ts`:
  - `export function namespaceOf(name: string): MissingNamespace | undefined` (`undefined` for empty)
  - `export function classifyCheckSyntax(message: string): { checkKind: CheckKind; missingNamespace?: MissingNamespace }`
  - `export function unknownTypeNamespace(message: string): MissingNamespace | undefined`

- [ ] **Step 1: Write failing tests** in `checkSyntaxKind.test.ts` (`it.each` tables, messages verbatim from the probes; every row compares the whole result with `toEqual`, rows without a namespace expect `{ checkKind }` only):
  - `classifyCheckSyntax` → `{ checkKind: "missing_object", missingNamespace }`:
    `Class or type "cl_abap_nonexistent" not found`→sap, `Class cl_salv_table not found`→sap, `TYPE "cl_foo" not found`→sap, `Database table or view "mara" not found`→sap, `Class or type "zcl_my_util" not found`→customer, `Class zcl_my_util not found`→customer, `Class or type "ycl_x" not found`→customer, `Class or type "/abc/cl_x" not found`→namespaced, `Database table or view "zcustomer" not found`→customer, `Database table or view "/abc/tab" not found`→namespaced, `Class /ui2/cl_json not found`→namespaced, `Class or type "lcl_app" not found`→local, `Class lcl_app not found`→local, `Class or type "ty_x" not found`→local, `Database table or view "lt_data" not found`→local, `Super class "cx_static_check" not found or contains errors`→sap, `CATCH, unknown class CX_SY_ZERODIVIDE`→sap, `RAISE, unknown class cx_missing`→sap, `Unknown class cl_abap_char_utilities`→sap; → `{ checkKind: "other" }`: `Class or type "#" not found`, `Class or type "lcl=>ty_b" not found`, `Class me not found`, `Unknown class me`, `Target type unknown, lo_grid` (no template)
  - → `{ checkKind: "interface_method", missingNamespace }`: `Method definition "if_oo_adt_classrun~main" not found`→sap, `Method definition "lif_x~run" not found`→local, `Method definition "zif_x~run" not found`→customer
  - → `{ checkKind: "undeclared" }`: `"lv_x" not found, findTop`, `Method "missing" not found, methodCallChain`, `Method definition "other" not found`, `Component "b" not found in structure`, `Attribute "mv_x" not found`, `lv_y not found in scope`, `"lv_x" not found, Target`, `"<fs>" not found, FSTarget`, `"<fs>" not found, SourceFieldSymbol`, `"<fs>" not found, Unassign`, `FORM definition "do_it" not found`, `Attribute or constant "mx" not found in "lcl"`, `Class definition for "lcl" not found`, `Method or attribute "b" not found, MethodSource`, `Component "b" not found in data reference structure`
  - → `{ checkKind: "other" }`: `ComponentChain, not a structure, IntegerType`, `Append, target not a table type (IntegerType)`, `Incompatible types`, `Loop, not a table type`, `""`, `Class or type "x" not found, extra` (trailing text = not the template)
  - `unknownTypeNamespace`: `Variable "LO" contains unknown: REF, unable to resolve cl_http_client`→sap, `…resolve zcl_my_util`→customer, `…resolve /abc/cl_x`→namespaced, `…resolve lcl_app`→local, `STRING_TABLE not found, lookup`→sap, `Type "TY" contains unknown: STRING_TABLE not found, lookup`→sap, `Contains unknown, STRING_TABLE not found, lookup`→sap, `Variable "LV" contains unknown: MARA not found, lookupView`→sap, `Variable "LV" contains unknown: ZCUSTOMER not found, lookupView`→customer, `Variable "LS" contains unknown: TYPE LINE OF, unknown type, TT_MISSING not found, lookup`→local, `Variable "LV" contains unknown: Could not resolve top CL_ABAP_TYPEDESCR, resolveTypeChain`→sap, `TTY_ROWS not found, lookup`→local, `GTY_T_DATA not found, lookup`→local, `Variable "LT" contains unknown: STRING_TABLE not found, lookup`→sap, `Variable "LV" contains unknown: ZTY_X not found, lookup`→customer, `IF_OO_ADT_CLASSRUN unknown`→sap; unmatched → `undefined`: `Variable "X" contains unknown: LO_OBJ not found in scope`, `Variable "X" contains unknown: something else`, `""`
  - `namespaceOf`: `Zcl_x`/`zcl_x`/`YCL`→customer, `/ABC/cl`/`/ui2/cl_json`→namespaced, `LCL_APP`/`lif_x`/`lt_data`/`ty_x`/`TT_ROWS`/`TTY_ROWS`/`GTY_T_DATA`→local, `#`/`a b`/`1abc`→undefined, `cl_salv_table`/`MARA`/`STRING_TABLE`/`LIKP`→sap, `""`→undefined
  - crafted source: `classifyCheckSyntax('Class or type "zsecret not found" not found')` → result's `JSON.stringify` contains no `zsecret`, and every value is in `CHECK_KINDS` / `MISSING_NAMESPACES`
- [ ] **Step 2:** `node_modules/.bin/vitest run src/workers/checkSyntaxKind.test.ts` → FAIL (module not found)
- [ ] **Step 3: Implement** the three functions. Templates (anchored `^…$`, name in a capture group used only for `namespaceOf`):
  - missing_object: `Class or type "([^"]+)" not found`, `Class (\S+) not found`, `TYPE "([^"]+)" not found`, `Database table or view "([^"]+)" not found`, `Super class "([^"]+)" not found or contains errors`, `CATCH, unknown class (\S+)`, `RAISE, unknown class (\S+)`, `Unknown class (\S+)` (then the identifier-shape / `ME` guard → `other`). `Target type unknown, …` is NOT a template (its name is a variable).
  - interface_method (test BEFORE undeclared): `Method definition "([^"~]*)~[^"]*" not found` (namespace of the part before `~`)
  - undeclared: `Method definition "[^"]*" not found`, `"[^"]*" not found, (?:findTop|Target|FSTarget|SourceFieldSymbol|Unassign)`, `Method "[^"]*" not found, methodCallChain`, `Component "[^"]*" not found in structure`, `Attribute "[^"]*" not found`, `Attribute or constant "[^"]*" not found in "[^"]*"`, `\S+ not found in scope`, `FORM definition "[^"]*" not found`, `Class definition for "[^"]*" not found`, `Method or attribute "[^"]*" not found, MethodSource`, `Component "[^"]*" not found in data reference structure`
  - unknown_types: `^(?:(?:Variable|Type) "[^"]*" contains unknown: |Contains unknown, )?(?:REF, unable to resolve (\S+)|(?:TYPE LINE OF, unknown type, )?(\S+) not found, lookup(?:DataElement|Table|View|TableType)?|Could not resolve top (\S+), resolveTypeChain)$` and `^(\S+) unknown$`. Unmatched → no namespace.
  Module header comment: the privacy argument (enum only; the name is read to compute a namespace and dropped), the FM non-goal (open-abap reports no error for a missing FM), and the `interface_method` ambiguity.
- [ ] **Step 4:** add the two enums + fields to `diagnostics.ts`; in `classifySyntaxError` spread `key === "check_syntax" ? classifyCheckSyntax(firstMessage) : {}` and, for `unknown_types`, `missingNamespace: unknownTypeNamespace(firstMessage)` only when defined (omit the key rather than set it to `undefined`, for a clean snapshot). Update the inline comment at :204-208 that says widening is "#56's problem".
- [ ] **Step 5:** `node_modules/.bin/vitest run src/workers` → PASS (incl. `structureShapes.fixture.test.ts` unchanged)
- [ ] **Step 6: Commit** `Add check_kind / missing_namespace classifier for check_syntax and unknown_types`

### Task 2: Analytics allowlist, scoping and App wiring

**Files:**
- Modify: `src/utils/analytics.ts` (imports :34-43, `EventMap.run_result` ~:146, `EVENT_PARAMS.run_result` :313-326, `OUTCOME_ONLY_PARAMS` :400-413, `refine()` :432-456)
- Modify: `src/App.tsx:339-343`
- Test: `src/utils/analytics.test.ts`, `src/App.test.tsx` (next to the structure test at ~:860-895)

**Interfaces:**
- Consumes: `CHECK_KINDS`, `CheckKind`, `MISSING_NAMESPACES`, `MissingNamespace`, `SyntaxDiagnostics.checkKind/missingNamespace` from Task 1.
- Produces: `EventMap["run_result"].check_kind?: CheckKind; missing_namespace?: MissingNamespace`.

- [ ] **Step 1: Write failing tests** in `analytics.test.ts`:
  - `check_syntax` + `check_kind: "missing_object"` + `missing_namespace: "sap"` on `syntax_error` → both kept
  - `check_kind` with `syntax_key: "parser_error"` → `check_kind` stripped
  - `missing_namespace` with `check_syntax` + `check_kind: "undeclared"` → stripped
  - `missing_namespace` with `check_syntax` + `check_kind: "interface_method"` → kept
  - `missing_namespace` with `check_syntax` and no `check_kind` → stripped
  - `missing_namespace` with `syntax_key: "structure"` (no `check_kind`) → stripped
  - `missing_namespace: "customer"` with `syntax_key: "unknown_types"` (no `check_kind`) → kept
  - outcome scope: from a baseline that satisfies every other rule (`syntax_key: "check_syntax", check_kind: "missing_object", missing_namespace: "sap"`, and an `unknown_types` + `missing_namespace` variant), loop over every non-`syntax_error` outcome → both stripped; on `syntax_error` → both kept
  - `check_kind: "zsecret"` / `missing_namespace: "zcl_x"` → dropped by the enum spec
  - update the exact `toEqual` at :366-376 only if it now fails because of the new keys (it should not; record why)
  And in `App.test.tsx`, a copy of the structure wiring test with `syntaxDiagnostics: { key: "check_syntax", errorCount: 1, checkKind: "missing_object", missingNamespace: "sap" }`, message `Class cl_salv_table not found`, asserting `toMatchObject({ syntax_key: "check_syntax", check_kind: "missing_object", missing_namespace: "sap" })` and `JSON.stringify(...)` not containing `cl_salv_table`.
- [ ] **Step 2:** `node_modules/.bin/vitest run src/utils/analytics.test.ts src/App.test.tsx` → the "kept" cases FAIL (keys dropped as undeclared). Every "stripped" case is paired with a "kept" case differing only in the key/kind/outcome under test — a strip test alone passes before the change, because `sanitizeParams` ignores undeclared keys. Note: on this Mac `App.test` has a known unrelated localStorage failure (memory); judge only the new test.
- [ ] **Step 3: Implement**: EventMap fields with a doc comment (scope, "enum only", `sap` includes hallucinated `CL_` names); `EVENT_PARAMS` `{ kind: "enum", values: CHECK_KINDS }` / `MISSING_NAMESPACES`; add both to `OUTCOME_ONLY_PARAMS` `syntax_error`; in `refine()`, before the outcome loop and after the structure rules: `if (clean.syntax_key !== "check_syntax") delete clean.check_kind;` then keep `missing_namespace` only if `(clean.syntax_key === "check_syntax" && (clean.check_kind === "missing_object" || clean.check_kind === "interface_method")) || clean.syntax_key === "unknown_types"`. `App.tsx`: `check_kind: syntaxDiagnostics?.checkKind, missing_namespace: syntaxDiagnostics?.missingNamespace`.
- [ ] **Step 4:** `npm run typecheck && node_modules/.bin/vitest run src/utils src/App.test.tsx` → PASS (except the known Mac-only localStorage case). Then delete each new `refine()` line and each new `OUTCOME_ONLY_PARAMS` entry one at a time, confirm a test goes red, restore.
- [ ] **Step 5: Commit** `Send check_kind and missing_namespace on run_result`

### Task 3: Probe fixture, docs, verification

**Files:**
- Create: `src/workers/fixtures/checkSyntaxShapes.sources.json` (the 32 programs from `scratchpad/probe56/probe.mjs` plus the Gate2 ones from `scratchpad/gate2/p*.mjs`, keyed by program-id)
- Create: `src/workers/checkSyntaxShapes.fixture.test.ts` (same structure as `structureShapes.fixture.test.ts`; asserts `{ key, checkKind, missingNamespace }` picked from `classifySyntaxError(errors[0]…)` `toEqual` an inline expected table)
- Modify: `CLAUDE.md` (Analytics: GA4 registration table + a new short subsection after `structure_kind / structure_node`), `ABAP-DOJO-HANDOFF.md` 制約事項 bullet on `check_syntax` (one line: 内訳を計測するようにした, no numbers)

- [ ] **Step 1: Write the fixture test** with the expected table (from the probe): std_new/std_salv/std_salv_inline/std_callmethod/std_createobj/db_mara → `missing_object`+`sap`; z_new/z_static/y_new/db_z → `missing_object`+`customer`; ns_new/db_ns → `missing_object`+`namespaced`; std_typeref/ty_strtab/ty_bapiret/ty_mara → `unknown_types`+`sap`; z_typeref/ty_z → `unknown_types`+`customer`; ns_typeref → `unknown_types`+`namespaced`; intf_classrun → `interface_method`+`sap`; undecl_var/undecl_attr/undecl_method/undecl_method_impl/field_not_in_struct → `undeclared`; sort_unstruct/into_nontable/incompat_assign/loop_nontable → `other`; fm_bapi/fm_z/concat_int → no errors (pins the FM non-goal). Gate2 programs: local class used before definition (NEW / `=>` / TYPE REF TO) → local; `SELECT FROM lt_data` → local; `/ui2/cl_json=>serialize` → namespaced; `INHERITING FROM cx_static_check`, `CATCH cx_sy_zerodivide`, `RAISE EXCEPTION TYPE cx_missing`, `cl_abap_char_utilities=>newline` → missing_object+sap; `VALUE string_table( )`, `TYPES ty TYPE string_table`, `METHODS run IMPORTING it TYPE string_table` → unknown_types+sap; `lv_x = 1.` undeclared, `PERFORM do_it.` undeclared, `lif_x~run` → interface_method+local. Gate2 round-2 programs (scratchpad/gate2r2): `TYPE mara-matnr` → unknown_types+sap, `NEW #( )` into `TYPE REF TO zcl_x` → other, `CREATE OBJECT lo_grid` with `cl_gui_alv_grid` → other. Gate2 round-3 programs (scratchpad/gate2r3/progs_adv*.mjs), pinned at their CURRENT value with a comment naming the limit: `DATA lo LIKE lv_missing. CREATE OBJECT lo.` → other; `DATA(r) = NEW lcl=>ty_b( ).` → other; `me=>run( ).` → other; `app=>run( )` (app is a variable) → missing_object+sap (limit: variable in a class position); `SELECT * FROM itab …` → missing_object+sap (same limit); `DATA total TYPE count.` (count is a variable) → unknown_types+sap (same limit); `WRITE icon_okay AS ICON.` → undeclared (limit: type-group constant missing from open-abap), `VALUE tty_rows( )` → unknown_types+local. Re-run each program and record its real errors[0] before writing the row; if abaplint disagrees with this list, the template — not the expectation — is what to question.
- [ ] **Step 2:** `node_modules/.bin/vitest run src/workers/checkSyntaxShapes.fixture.test.ts` → PASS
- [ ] **Step 3: Docs.** CLAUDE.md subsection `check_kind / missing_namespace` — what each value means, the scope, the limits (variables written in a type/class position — `=>` for `->`, `TYPE` for `LIKE`, itab without `@`, missing `REF TO` — land in missing_object/unknown_types, as `sap` when unprefixed; type-group constants `icon_*`/`cntl_*` land in `undeclared`; `sap` means "none of the other three", not "SAP standard": hallucinated names and unprefixed local names land there; `local` is a prefix guess; `namespaced` mixes SAP's own `/UI2/` with partners; `interface_method`+`sap` merges "interface missing" with "method not declared"), FM non-goal, "filter by `outcome = syntax_error` and `syntax_key`". Add both to the dimension column of the registration table.
- [ ] **Step 4: Full verification:** `npm run lint && npm run typecheck && npm test` (Linux container for App.test per memory if the Mac localStorage case is red), `npm run build` and check `index-*.js` ≈ 350 kB.
- [ ] **Step 5: Commit** `Pin check_syntax message shapes and document check_kind`
