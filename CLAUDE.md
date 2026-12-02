# ABAP Dojo

Browser-based ABAP playground. No SAP system required.
Runs entirely client-side using the abaplint ecosystem (MIT License).

## Tech Stack

- Framework: React + TypeScript (Vite)
- Editor: Monaco Editor (`@monaco-editor/react`)
- ABAP Engine: `@abaplint/core` + `@abaplint/transpiler` + `@abaplint/runtime`
- Styling: Tailwind CSS
- State: React state (zustand if complexity warrants)
- Deploy: Static hosting (Cloudflare Pages / Vercel / GitHub Pages)

## Build & Dev Commands

- `npm install` - install dependencies
- `npm run dev` - start Vite dev server
- `npm run build` - production build
- `npm run preview` - preview production build
- `npm run lint` - run ESLint
- `npm run typecheck` - run TypeScript type checking (`tsc -b --noEmit`)
- `npm test` - run the Vitest suite once (`npm run test:watch` for watch mode)
- `npm run test:e2e` - run the Playwright suite (Chromium, Firefox, WebKit). Its
  `webServer` config runs `npm run build` and serves the production build, so
  this is also the one command that exercises the real bundle rather than a
  dev/test double.

CI (`.github/workflows/ci.yml`) runs `lint` + `typecheck` + `test` + `test:e2e`
on every PR and on pushes to `main`. `test:e2e` is the only suite that can
catch a threading regression like #28: jsdom has no threads, so Vitest is
structurally unable to notice a CPU-bound loop blocking a thread it never
modeled in the first place. The production build itself is still also
verified separately by the Cloudflare Pages preview deployment, which remains
the only place CSP/`_headers` breakage surfaces (Playwright's `webServer`
build is not deployed to Pages, so it does not get Pages' `_headers`).

- `node scripts/encode-share-url.mjs <file.abap>` — produce the `#code=` hash for a
  static page's "try it live" CTA. `--fix` rewrites every CTA under `public/` to
  base64url. Hand-rolling these is how one page shipped with a payload that could
  not be decoded; `src/staticPages.test.ts` now fails on it either way.

- `npm run build:runtime` — regenerate `src/sandbox/runtime-bundle.js` from the
  installed `@abaplint/runtime`. **Run it after every `@abaplint/runtime` bump.**
  The bundle is a committed build artifact, so npm can move the transpiler while
  the runtime it emits calls into stays frozen in the repo: that is exactly how
  `SKIP` nearly shipped as a runtime crash — the transpiler learned to emit
  `abap.statements.skip()` against a bundle built before the statement existed.
  Forgetting it is guarded in two places, and they catch different things:
  `npm run build:runtime:check` (`--check`, wired into CI) rebuilds and compares
  byte-for-byte, so it sees *any* drift; `src/sandbox/runtime-bundle.test.ts`
  transpiles *and then executes*, so it sees the drift that actually breaks a
  program, and also compares the bundle's banner against the installed
  `@abaplint/runtime` version. Neither alone is enough — the behavioural tests
  can only notice a stale bundle once some statement they run needs a runtime
  method it lacks.

  That test executes against the **real `OutputStreamer` from `executor.js`**,
  not a mock, and it has to stay that way. Its first version used a hand-written
  fake console that happened to have a `get()` method; `SKIP TO LINE n` is the
  one statement the runtime implements by calling `console.get()`, and the real
  streamer had no such method — so the mock was green while the sandbox threw
  `TypeError: this.context.console.get is not a function`. The console contract
  between `@abaplint/runtime` and `executor.js` is the thing under test, and a
  mock cannot hold it. Check that contract after every runtime bump with
  `grep -o 'console\.[a-zA-Z]*(' src/sandbox/runtime-bundle.js | sort -u`: it
  currently prints `add`, `dir`, `get`, `isEmpty`, `log`. Only `add`, `get` and
  `isEmpty` are calls on the console *we inject* — `log`/`dir` are the runtime
  using the host's own global `console` — so the grep is a candidate list to
  read, not an answer.

## Code Style

- 2-space indentation, no tabs
- ES6 modules (import/export), never CommonJS
- camelCase for variables/functions, PascalCase for components/classes
- Colocate tests: `src/foo.ts` -> `src/foo.test.ts`
- Code comments in English; user-facing strings in English (i18n later)
- Prefer named exports over default exports

## Architecture Decisions

1. **Serverless** - everything runs in-browser. No backend. User code never leaves the browser
2. **Web Workers** - abaplint/transpiler run in Web Workers to avoid blocking the UI thread. Use Vite's `?worker` suffix for imports
3. **No LLM API calls** - AI Validator uses static rule-based analysis only (privacy, offline, reproducibility)
4. **Sandboxed execution** - a `sandbox="allow-scripts"` iframe (no
   `allow-same-origin`, so it has an opaque origin) hosts the execution: that
   opacity is the actual isolation from the parent's DOM, cookies and
   localStorage. The iframe itself executes nothing — as of #28 it builds the
   transpiled JS into a `blob:` Worker and supervises it, so a runaway ABAP
   loop occupies a thread nobody else needs instead of the iframe's own main
   thread (which used to be shared with the parent page and froze the whole
   tab). Removing the iframe would drop the isolation; removing the Worker
   would bring back the freeze — both parts are load-bearing. WRITE output
   streams back to the parent via postMessage, batched rather than one message
   per line (see `src/sandbox/executor.js`)

## Project Structure

```
src/
  components/     # React components
  workers/        # Web Worker scripts (lint, transpile, validate)
  rules/          # LLM Pitfall Detector — definitions.ts, detector.ts, matchers/
  sandbox/        # runtime-bundle.js (the @abaplint/runtime bundle), plus
                  # executor.js (runs inside the blob: Worker) and
                  # supervisor.js (runs inside the iframe, relays messages
                  # between the parent and the Worker) — see #28
  samples/        # Sample ABAP code presets
  types/          # Shared message and validation types
  utils/          # Shared utility functions
  App.tsx         # Mode state, worker wiring, run/validation lifecycle
scripts/          # Dev tools, not part of the build
public/           # Copied verbatim — static pages, sitemap, _headers
e2e/              # Playwright specs, run by `npm run test:e2e` against a
                  # production build (see Build & Dev Commands)
```

Mode logic lives in `App.tsx` rather than a `modes/` directory: both modes share
one editor, one worker and one execution sandbox, and splitting them was what
let a Playground run and a Validator run orphan each other (#13).

`src/staticPages.test.ts` and `src/securityHeaders.test.ts` sit at the `src/`
root on purpose — they test `public/`, which nothing else in the toolchain
reads, and colocating them with their subject would put test files in the
directory Cloudflare serves.

## Three Modes

1. **Playground** (MVP) - Monaco editor + real-time lint + Run (transpile+execute)
2. **AI Validator** (Phase 2) - LLM-generated code validation with pitfall detection rules

The LLM-pitfall rules run in **both** modes. `handleLint` in the worker emits
them as ordinary `LintIssue`s via `pitfallToLintIssue`, so they appear inline in
the editor and in the Lint list without a mode switch; `handleValidate` also
returns them separately, because the Validator report lists them as their own
stage with the explanation and suggestion spelled out. Keeping them behind the
mode switch meant 4 people saw them in a month against 780 Run presses. The rule
id is the issue key, and both renderers print `[key] message`, so a pitfall is
self-labelling with no UI branch.
3. **Modernizer** (Phase 2) - Legacy -> modern ABAP syntax conversion with diff view

## Analytics

Product-usage events live in `src/utils/analytics.ts`. Two rules:

1. **Never send source code.** `sanitizeParams` is a per-event allowlist: it reads
   only the keys an event declares in `EVENT_PARAMS` and drops any value that
   does not match the declared shape. Passing an extra property cannot widen what
   is sent. Do not add free-string parameters — abaplint and transpiler error
   messages embed the user's own source verbatim on a single line, so "it has no
   newline" proves nothing. Use a `count` or an `enum`.

   A string parameter is allowed only when every value it can hold is checked
   for membership in a **closed set the user cannot extend** — and the check has
   to live where that set does, which is generally not here. `transpile_node` is
   the first such parameter: the worker matches it against the class names
   `@abaplint/core` exports and drops anything else, and `AST_NODE` in
   `analytics.ts` is a shape backstop, not the guarantee (`ZSECRET` satisfies
   it). "It comes from a fixed list" is not the bar; a runtime membership test
   against an enumerable set is. If you cannot point at the set and the line
   that tests against it, use a `count` or an `enum` instead. `syntax_key`,
   `syntax_statement` and `structure_node` meet the same bar, each against its
   own set in `src/workers/syntaxDiagnostics.ts` (see their sections below).
2. **gtag loads on `abapdojo.com` only** — the host gate is duplicated in
   `index.html` and in all 7 `public/docs/*.html` pages. Local dev, `vite preview`
   and Pages previews leave `window.gtag` undefined so `track()` no-ops there.
   Trade-off: if the custom domain is ever detached and the site is served from
   `*.pages.dev`, measurement silently drops to zero.

### Reading the parameters production hands to `gtag`, without sending them

The standing rule is that a live production run needs explicit permission every time. GA4 has a
way out that costs nothing: **block the tag script, keep the inline snippet.**

`index.html` defines `window.gtag` inline as `dataLayer.push(arguments)` and loads
`googletagmanager.com/gtag/js` separately (lines ~92-98). Abort that one request in Playwright and
`gtag()` still runs — every call lands in `window.dataLayer` and **nothing is transmitted**:

```js
// A REGEX, not a glob. The tag is served from `www.googletagmanager.com`, and
// Playwright's glob does not cross a `.` inside a host segment, so the obvious
// `'**/googletagmanager.com/**'` matches NOTHING — the tag loads, the events
// are transmitted for real, and the check reports success while having proved
// the opposite of what it claims. Measured against production 2026-09-08:
//   glob    -> blocked 0, /g/collect sent 1   (a real event written to GA4)
//   regex   -> blocked 1, /g/collect sent 0
// Always assert the counts; the abort is silent when it does not fire.
await page.route(/googletagmanager\.com/, (r) => r.abort())
let sent = 0
page.on('request', (r) => { if (/\/g\/collect/.test(r.url())) sent++ })
await page.goto('https://abapdojo.com/')
const events = await page.evaluate(() => window.dataLayer)
// sent must be 0, or the run was not the zero-write one you think it was.
```

So you can read what the **production bundle** passes to `gtag()` — the application-defined
parameters `analytics.ts` produced — from production, with zero writes to the GA4 property. This is
the verification to reach for before asking to run for real: it checks the thing local dev cannot
(local leaves `window.gtag` undefined, so `track()` no-ops).

**It stops at the call arguments.** Everything `gtag.js` itself would do is absent because the tag
never loads: merging config/global/event scopes, automatically collected parameters, Enhanced
Measurement's extra events, hash/history settings, and any transformation, drop, or destination
routing configured in the GA4 admin. So this does **not** verify the final network payload, and it
does not tell you whether GA4 accepts and stores the event, nor whether the custom definitions are
registered (see the section above). To check the wire format instead, load the real tag and abort
the request to the collection endpoint — a different test, not this one.

`url_code_open` counts page loads whose `#code=` parameter *decoded*, not
shared-link arrivals — the app writes `#code=` into the user's own URL on share
and on mode switch, so a reload is indistinguishable. It also differs from the
shared-code banner, which only string-matches `code=` and so shows for links
that failed to decode.

### GA4 custom definitions must be registered before a release ships

GA4 shows event **counts** immediately, but event **parameters** are invisible in
reports until registered in Admin > Data display > Custom definitions — and
registration is **not retroactive**. Data collected before it is registered is
unrecoverable (no BigQuery export is configured). Register these when adding or
renaming a parameter:

| Register as custom **dimension** (text) | Register as custom **metric** (number) |
|---|---|
| `outcome`, `sample_id`, `mode`, `to_mode`, `transpile_reason`, `transpile_node`, `syntax_key`, `syntax_statement`, `syntax_error_count`, `syntax_repair`, `silent_loss`, `structure_kind`, `structure_node`, `check_kind`, `missing_namespace` | `line_count`, `duration_ms`, `output_lines`, `lint_issues`, `pitfalls`, `url_length` |

`syntax_error_count` is registered as a **dimension**, not a metric, and that is
deliberate rather than a mistake to fix: its values top out around 19, so the
distribution is readable and more useful than a sum (measured 2026-09-04: 181
events at 1, 82 at 2, 42 at 3, tailing off — about half of all syntax errors are
a single error). The `duration_ms` warning below does not apply to it.

Do not register `duration_ms` as a dimension — it is near-unique per event and
makes the report unusable. Note `outcome` is shared by `run_result` and
`validate_result` (`pass`/`warn`/`fail`), so always filter by `event_name`
when reading it.

`run_result` reports one of nine outcomes. `run_click`/`run_result` were
meant to reconcile 1:1, and a gap between them meant an orphaned execution
rather than a user who walked away — but **since #75 that no longer holds by
construction**: a failing Run's event waits for the hint search, so a tab
closed in between can lose it. Read a small gap against the `syntax_repair`
section below, which says what the wait is and what flushes it, before
calling it an orphan. Adding a *value* to an already-registered dimension
needs no GA4 change; only a new *parameter* does.

| Outcome | Means |
|---|---|
| `success` | ran to completion |
| `syntax_error` | the user's ABAP did not parse — the ordinary case |
| `transpile_error` | our transpiler threw on ABAP that *did* parse |
| `runtime_error` | the transpiled JS threw |
| `timeout` | 15s sandbox watchdog — see the caveat below |
| `stalled` | 20s worker watchdog — the abaplint worker never answered |
| `cancelled` | superseded by a run started in the other mode |
| `stopped` | the user pressed Stop |
| `load_error` | the `@abaplint/runtime` bundle could not be fetched |

The pairs `syntax_error`/`transpile_error` and `timeout`/`stalled` exist so
that "what users write" stays separable from "whether we are broken". Merging
either pair makes both questions unanswerable. `stopped` and `cancelled` are
kept apart for the same kind of reason: `stopped` is the user's own choice
(they pressed Stop), `cancelled` means the other mode took the sandbox away
from underneath them — merging those would hide whether people are actually
using the Stop button.

### `transpile_error` carries its own diagnosis

That split earned its keep: over 2026-08-05..08, `transpile_error` was 25.6% of
runs against `syntax_error`'s 2.5%. Visitors write valid ABAP; we fail to
transpile a quarter of it.

**That ratio has since inverted, and the inversion is the point of keeping them
apart.** Over 2026-08-12..09-01: `success` 58.3%, `syntax_error` 31.9% (2,883
runs), `runtime_error` 6.4%, `transpile_error` **1.7%** (157 runs). The failure
that dominates is no longer ours. Read either number alone and you would pick
the wrong work; the pair is what shows the subject changed. Note the same
period puts `other` — the `transpile_reason` bucket #43 exists to empty — at 21
events total, so #43 is now a small fix, not the large one it was written as.

`run_result` therefore also carries
`transpile_reason` (a 6-value enum: which *kind* of failure) and
`transpile_node` (which abaplint AST class had no transpiler, e.g. `Multiply`),
both produced by `src/workers/transpileDiagnostics.ts` and set on no other
outcome.

The rule against free strings still holds, and this is how: the transpiler's
messages interpolate the user's own source
(`` `Statement ${node.get().constructor.name} not supported, ${node.concatTokens()}` ``),
so `transpile_node` is lifted from the left slot only and then kept **only if it
is a member of the set `@abaplint/core` exports** — `Statements` for a
statement, `Expressions` for an expression, looked up in their own set (six
names are exported as both, so for those the separation decides nothing).
Membership in a vocabulary the user cannot add to is the guarantee; the anchored
regex and the `AST_NODE` shape in `analytics.ts` are backups, and `AST_NODE`
alone would not stop a leak — `ZSECRET` satisfies it. It fails safe: rename an
export, or lose `keepNames`, and `transpile_node` stops being reported while
`transpile_reason` continues.

`transpile_reason` gets no such guarantee and needs none — it is an enum, so
nothing the user writes can be emitted. But its fallback tests substring-match
the *whole* message, and most of those messages end in `${node.concatTokens()}`.
So the user's own source can steer the bucket, and not only at the margins:
`ComponentCondSubTranspiler, unexpected: <source>` is an `internal` failure, but
source containing the words "type not found" reclassifies it as `unknown_type`,
because that test runs first. Word boundaries keep `lv_todo` out of
`not_implemented`; they do nothing about this. Treat the fallback buckets as
indicative, not exact — the anchored fix is #43, and it is the same fix that
empties `other`. Neither is a leak: `transpile_reason` can only ever emit one of
its six declared values.

**Three things this metric does not tell you.** Read it wrong and it will point
you at the wrong work:

1. **It covers transpile-*time* throws only.** Most unsupported statements are
   handled by emitting `throw new Error("SelectOption, not supported, transpiler")`
   *into the generated JS*, so they reach the sandbox and land in
   `runtime_error`. `PARAMETERS` and `SELECT-OPTIONS` — in nearly every ABAP
   report an LLM writes — are among them, as is every `kernel class missing`
   case (`AUTHORITY-CHECK`, `WAIT`, `CALL TRANSFORMATION`). A quiet
   `unsupported_statement` count does not mean we support the statement. When
   adding a reason, check whether the message is a `throw` or a `Chunk` string;
   only the first kind can ever reach the classifier.

   **A dependency bump can move a statement across this line, and it did.**
   Upgrading `@abaplint/transpiler` 2.13.1 -> 2.13.74 added handlers for
   `FORMAT`, `NEW-PAGE` and `CALL SELECTION-SCREEN`, but all three are handlers
   that emit a `throw` into the generated JS. They therefore stop appearing as
   `transpile_error` with a `transpile_node` and start appearing as
   `runtime_error` with no diagnosis at all, so our measurement gets worse
   (see #45). The user's experience changes too, though less: the program now
   *runs* up to the embedded throw, so any `WRITE` before it is displayed
   first, where previously the run died during transpilation and printed
   nothing. `SKIP` moved the other way and is genuinely fixed. So a fall in
   `transpile_error` after a bump is not by itself good news: check which of
   the two kinds of handler landed.

   **The bump did not clear the rest of #55, and the numbers there are still
   the numbers.** Measured against 2.13.74: `SKIP`, `SKIP n` and `ULINE`
   transpile cleanly now, but `NEW-LINE` (20 events — the second-largest
   bucket in #55), `PRINT-CONTROL` (4) and `POSITION` (1) still throw at
   transpile time and still arrive as `transpile_error` with a
   `transpile_node`. `FORMAT` did **not** get the no-op #55 asked for; it got
   an embedded throw, which is the opposite direction. Re-run the
   classification before trusting any of this
   (`transpile` each statement and look for `throw new Error` in the emitted
   chunk vs. a throw out of `Transpiler.run` itself).
2. **Filter by `outcome = transpile_error`, not just `event_name`.** Both
   parameters are absent on the other ~98% of `run_result` events, so a
   `run_result` × `transpile_node` exploration renders `(not set)` as its
   dominant row. Same trap as `outcome` above.
3. **`other` is a to-do, not a residue — but it is no longer large.** Roughly
   half of the transpiler's transpile-time throw sites match no rule and land
   there, so the *coverage* gap is real; the *volume* through it is now 21
   events (see the re-measurement above), which is why #43 is a small fix. The
   identifying token is present — those messages start with the transpiler class
   that failed (`CastTranspiler, Source not found`) — and that name comes from
   another closed set we already import. See #43.

### `syntax_error` carries its own diagnosis too

`syntax_error` is now the largest failure by a wide margin — five times
`runtime_error`, the next one, and nineteen times `transpile_error` — so it gets
the same treatment: `run_result` carries `syntax_key` (which abaplint rule
reported the issue) and `syntax_error_count` (how many Error-severity issues
the parse produced), both set on no other outcome, both produced by
`src/workers/syntaxDiagnostics.ts`.

The privacy argument is the same one, with a different closed set. abaplint's
messages interpolate the user's source just as the transpiler's do
(`Database table or view "zcust_secret" not found`), so the message stays in
the browser and only the key travels — and only after being tested for
membership in the keys `ArtifactsRules.getRules()` enumerates at runtime (~182,
plus the literal `structure`, which `structure_parser.ts` attaches without
going through a rule). **That runtime membership test is the guarantee**;
`RULE_KEY` in `analytics.ts` is a shape backstop and would not stop a leak on
its own — `zcust_secret` satisfies it.

**It does not fail safe the same way, and that is the one place the two
branches genuinely differ.** For `transpile_node` the value is a
`constructor.name` and the set is the export names, so a minifier can pull them
apart and the parameter goes quiet — a real alarm, and what `keepNames` is
guarding. For `syntax_key` the set and the value are both
`getMetadata().key`: a renamed rule renames both at once and the new name keeps
travelling, so **there is no rename alarm here to wait for**. What the
membership test buys is still the whole privacy argument — only a key abaplint
itself attaches can travel — but the only thing that actually fails closed is
the hardcoded `structure` entry. Do not read a healthy `syntax_key` as evidence
that our vocabulary is still in sync with abaplint's.

### `parser_error` says *that* we failed, `syntax_statement` says *at what*

`parser_error` is the largest bucket inside the largest failure, and on its own
it is close to useless for deciding work: it means "abaplint did not recognise
this" and stops. That merges the two answers that point at opposite
investments — a form of `WRITE` we cannot parse, and a line of JavaScript
somebody pasted in.

So `run_result` also carries `syntax_statement` on `parser_error` **only**: the
leading keyword of the statement that failed, produced by
`src/workers/syntaxDiagnostics.ts`.

The privacy argument is the third instance of the same one, and this time the
slot genuinely holds the user's source. abaplint's message is
`Statement does not exist in the configured ABAP version(or a parser error), "FOO"`,
and that quoted token is whatever the user typed. It travels only if it is a
member of the set of leading keywords abaplint enumerates from its own 317
statement classes at runtime — 176 of them, `CALL FUNCTION` and `CALL METHOD`
both reducing to `CALL`. **That membership test is the guarantee.** The
end-of-line anchor is not: the user's source is interpolated into the same
message and can contain quotes, so a crafted program can steer which characters
land in the slot. It does not matter — steering changes *which real ABAP
keyword* is reported, never whether the user's own text can be one.
`STATEMENT_KEYWORD` in `analytics.ts` is a shape backstop and would not stop a
leak alone: `ZSECRET` satisfies it.

One trap in building that set: at least one matcher answers `""` for its first
token, and a set containing the empty string admits an empty token — the one
value that passes a membership test while meaning nothing. It is dropped
explicitly.

**The token is case-folded before the test, and that is load-bearing.** ABAP is
case-insensitive and abaplint quotes the token exactly as the user typed it, so
`write` and `WRITE` are one finding. LLMs write lower-case ABAP routinely, so
testing the raw token would drop most real keywords — and, because of the rule
below, would hide exactly the keywords this parameter exists to surface. Folding does not widen what can travel (`zsecret` folds to `ZSECRET`,
still not a member), and what is emitted is the folded string that `has` proved
identical to a set member, so the value leaving the browser is abaplint's own
keyword rather than a string the user shaped. `toUpperCase`, never
`toLocaleUpperCase`: the locale-aware one maps `i` to `İ` under a Turkish
locale and would silently stop recognising `IF`. Folding is also restricted to
tokens that are already ASCII, because Unicode case mapping runs the other way
too — `"ı".toUpperCase()` is `"I"`, so `ıf x.` would otherwise be recorded as
`IF`. No source escapes either way; what breaks is the parameter's meaning,
which would claim we cannot parse a keyword nobody wrote.

**What it separates is "abaplint knows this leading keyword" from "it does
not" — NOT "ABAP" from "pasted non-ABAP".** That distinction sounds pedantic
and is the difference between reading the report correctly and picking the
wrong work, because ABAP and JavaScript share most of their keywords. Measured
against the real Registry:

| the user wrote | `syntax_statement` | what it really means |
|---|---|---|
| `WRITE 'a'` with no period | `WRITE` | ours — a statement every ABAP developer uses, in a form we cannot parse |
| `class Foo {}` | `CLASS` | **JavaScript, reported identically** |
| `if (x) { y(); }` | `IF` | JavaScript |
| `function f() {}` | `FUNCTION` | JavaScript |
| `return x;` | `RETURN` | JavaScript |
| `FROBNICATE zsecret_table.` | *(absent)* | not in the vocabulary |
| `SELCT * FROM mara.` | *(absent)* | a typo |
| `const x = 5.` | *(absent)* | JavaScript — but only because `CONST` happens not to be an ABAP statement keyword |

Of the JS keywords worth checking, `CLASS` `IF` `DO` `FUNCTION` `RETURN`
`WHILE` `IMPORT` `EXPORT` `NEW` `DELETE` `TRY` `CATCH` `CASE` `BREAK`
`CONTINUE` `ELSE` all collide, while `CONST` `THROW` `FOR` `VAR` `LET`
`SWITCH` do not. Which side a paste lands on is an accident of vocabulary
overlap, not a judgement about the code.

So a high `IF` or `CLASS` count is **not** evidence that we should teach the
parser more about `IF`. Confirm what people are actually writing before acting
on this parameter — it narrows the question from 155 undifferentiated
`parser_error` events to a named keyword, and that is all it does. Separating
pasted JavaScript from real ABAP needs a second signal that does not exist
(the same shape as #56, one branch over).

**`(not set)` has at least four causes and cannot distinguish them**: a typo of
a real ABAP word (`SELCT`), a word from another language that happens not to
collide (`const`), an identifier the user invented (`frobnicate`), and a
`parser_error` of a different message shape. That last one is not negligible:
`parser_error` is four different messages, not one. abaplint's rule emits the unknown-statement one this
parameter is about, plus `Statement too long, refactor statement`,
`Macro recursion detected involving "X"` and `Pragmas not allowed in v700`. The
macro one also ends in a quoted token, so keying on `parser_error` alone would
report a macro's name as a statement we cannot parse. The classifier therefore
matches the whole sentence, wildcarding only the version abaplint interpolates
into the middle.

So do not read `(not set)` as a residue to be emptied the way
`transpile_reason`'s `other` is (#43) — but do not read it as an answer either.
It is the bucket this parameter declines to describe, and no share of it can be
attributed to any one cause from this measurement alone.

The usual two traps apply: filter by `outcome = syntax_error` **and**
`syntax_key = parser_error`, or `(not set)` swamps the report for a third
reason; and a new *value* needs no GA4 change while a new *parameter* does.

`syntax_key` is the key of `errors[0]` — the same issue whose message the user
is shown — deliberately, not the "most interesting" one. abaplint promises no
order, and a missing period really does surface `check_syntax` ahead of the
`parser_error` that caused it. Ranking them would bury our own guess about
which error matters inside the measurement, and we would then read that guess
back out as if it were evidence. Reporting what the user saw keeps the number
checkable against the screen; `syntax_error_count` is what separates "one line
broke" from "the whole program did".

**What the buckets mean, and why the split is worth a GA4 registration:**

| `syntax_key` | Means | The work it implies |
|---|---|---|
| `parser_error` | abaplint does not recognise the syntax | support more syntax |
| `check_syntax` | parsed, then the semantic pass rejected it — **anything** from a missing DB table to a type mismatch | not decidable from this key alone — read `check_kind` / `missing_namespace` (section below) |
| `unknown_types` | a type we do not have. **`STRING_TABLE` is one** — but also a variable written where a type belongs | carry more standard artifacts, once `missing_namespace` (section below) says which kind is missing |
| `implement_methods` | structural, e.g. a `CLASS` with no implementation | genuinely the user's bug |
| `structure` | the block structure did not match: `Expected <statement>` (a block never closed, a statement its block does not allow, or a `"` that commented out the closer) or `Unexpected <statement>` (a stray `ENDIF`, a `WHEN` outside `CASE`) | **not decidable yet** — the split is unmeasured (#72 option B) |

`structure` was 25.7% of `syntax_error` over 2026-09-23..10-12, second only to
`check_syntax`. Its `Expected <statement>` form is reported at (1,1) whatever
line the mistake is on, and the statement it names is the **outer** block's
closer, not the open one's (a missing `ENDIF` inside a `METHOD` reports
`Expected ENDMETHOD`). Since #72 the worker replaces that form with an
explanation (`src/workers/structureExplanation.ts`). It names the block that is
actually open, with its line, when a one-pass stack walk over the parsed
statements can tell (`src/workers/openBlock.ts`: the opener/closer table is
derived from abaplint's own `Structures`, and a test pins it); when the walk
finds nothing it keeps the generic text and names no line. The walk cannot see
a closer that failed to parse or that a `"` turned into a comment, so the text
never asserts the closer is absent — it says abaplint did not see one and points
at the closing line. Analytics still read the raw issue, so the bucket's meaning
did not change across either release. It is also often a *consequence*: a
missing period on `ENDIF` produces `structure` as `errors[0]` ahead of the
`parser_error` that caused it.

The `Unexpected <statement>` form is reported at the statement's own line and
is explained too (`src/workers/unexpectedStatement.ts`): which block the
statement belongs inside, or which opener a closer closes, derived from the
parents in abaplint's `Structures` (the derived names are pinned by a test).
Statements that may also stand at the top level, or that would get misleading
advice (`METHODS`, `CLASS-DATA`), keep abaplint's text. On a Run the message
also carries "the next error abaplint reports is on line N" — the next error,
not a guessed cause: picking the cause by position named the wrong line in
three shapes and was removed. The Validator's Syntax stage still shows the raw
text. Analytics read the raw issue here as well.

The first five days of `structure_kind` (2026-10-14..18, 52 events) and the
hand probe of what produces `Expected ENDCLASS` are in #72; the node alone
does not say which shape, the walk's text on screen does, and nothing about
the text is measured.

`parser_error` and `unknown_types` point at opposite investments, and before
this parameter existed the metric could not tell them apart. Do not assume the
answer is "LLMs write broken ABAP": `STRING_TABLE` is a type every ABAP
developer expects to exist, and here it is a `syntax_error`.

**`check_syntax` is the bucket to be careful with, and it will probably be
large.** abaplint raises it from ~72 files across its whole semantic pass, so
it carries missing lookups (`Database table or view "x" not found`,
`Class or type "x" not found`) *and* ordinary type errors
(`Into must be table typed`, `Field x does not exist in table row structure`)
under one key. **A big `check_syntax` share therefore says nothing about
whether the work is "carry more of the SAP standard" or "the user's code is
wrong"** — those are the two answers it merges. `check_kind` and
`missing_namespace` (below, #56) are the second signal that splits it; the key
alone still says nothing, so read it through them.

Two traps, both the same shape as the `transpile_*` ones: filter by
`outcome = syntax_error` and not just `event_name`, or `(not set)` dominates
the report; and a *new value* of `syntax_key` needs no GA4 change, while a new
*parameter* does.

### `structure_kind` / `structure_node`: which block sentence, and which statement it named

`structure` was the second-largest `syntax_key` (25.7% of `syntax_error` over
2026-09-23..10-12, #72) and said nothing past "the blocks did not match". So
`run_result` also carries, on `syntax_error` with `syntax_key = structure`
**only**, both produced by `src/workers/syntaxDiagnostics.ts` from `errors[0]`:

- `structure_kind` — which of the three sentences abaplint's structure check
  builds: `expected` (`Expected ENDIF`, always reported at line 1),
  `unexpected` (`Unexpected WHEN`, at that statement) or
  `unexpected_code_structure`. A message matching none of them sends no kind.
- `structure_node` — the statement class an `expected`/`unexpected` sentence
  names, upper-cased as abaplint prints it (`ENDIF`, `ENDMETHOD`,
  `METHODIMPLEMENTATION`). A class name, not a keyword, so it is **not** the
  vocabulary of `syntax_statement` and must not share its dimension.

Privacy is the `transpile_node` argument again. abaplint builds the name from
`constructor.name`, not from the source, but that is an observation, not the
guarantee: the name travels only if it is a member of `Statements`' export
names upper-cased, and nothing else. A structure can also name four classes
`Statements` does not export (`MACROCALL`, `MACROCONTENT`, `MACRORECURSION`,
`NATIVESQL`); those send the kind with no node, like any other unknown name.
A test walks every exported structure and fails if that outside list changes.
`STRUCTURE_NODE` in `analytics.ts` is a shape backstop — `ZSECRET` satisfies
it.

**Three things the node does not tell you:**

1. **It is not the block the user left open.** Forgetting an `ENDIF` inside a
   `METHOD` reports `Expected ENDMETHOD`: abaplint names the closing statement
   it expected next, which is the *outer* one. Do not read a high `ENDMETHOD`
   as "people forget ENDMETHOD".
2. **Part of it is a `parser_error` in disguise.** abaplint drops a statement
   it could not parse before the structure check runs, so a closing statement
   that is itself broken reads as a missing one — `ENDIF` with no period,
   `ENDFI.`, `ENDDO;` all report `Expected ENDIF`/`ENDDO`, and at line 1 they
   sort first. Two of those three also carry `syntax_repair`
   (`missing_period`, `semicolon`) and a misspelt closing statement carries
   nothing. But the pair is a hint, not a separation: a genuinely unclosed
   block with a semicolon on some other row reports `structure` and
   `semicolon` too, because the repair is accepted on whichever row it fixed.
   `syntax_error_count > 1` is a weaker sign still.
3. **A kind of `expected`/`unexpected` with no node is one of two things**: a
   macro or native-SQL statement (the four classes above), or a statement
   class abaplint renamed (the coverage test should have caught it on the
   bump). Neither is a residue to be emptied.

The usual traps apply: filter by `outcome = syntax_error` **and**
`syntax_key = structure`, or `(not set)` dominates.

### `check_kind` / `missing_namespace`: missing from here, or wrong in the program

`check_syntax` was the largest `syntax_key` (637 of ~1,600 `syntax_error`
over 2026-11-18..12-01) and merged "a class/table/type we do not carry" with
"the user's code is wrong" (#56). `run_result` now carries, both produced by
`src/workers/checkSyntaxKind.ts` from `errors[0]`:

- `check_kind`, on `syntax_key = check_syntax` only: `missing_object` (a
  class, table or type this environment lacks), `undeclared` (a variable,
  attribute, method or FORM the program never declared), `interface_method`
  (`Method definition "intf~m" not found` — interface missing or method not
  declared; one sentence for both), `other` (type errors **and** every
  sentence no template matches).
- `missing_namespace`, on `check_syntax` with `missing_object` /
  `interface_method`, and on `unknown_types`: the prefix class of the missing
  name — `namespaced` (`/X/`, SAP's own `/UI2/` included), `local` (a prefix
  guess: `LCL`/`LIF`/... alone or with `_`, `LT_`, `TY_`, ...), `customer`
  (`Z`/`Y`), `sap` (none of those).

Privacy: there is no closed set of DDIC or class names to test against, so
the name never travels at all — it is matched out of a known sentence, reduced
to the prefix class, and dropped. Only the two enums leave.

The rule is **no wrong bucket, not full coverage**: abaplint builds these
sentences at hundreds of call sites; templates were taken from ~300 probed
programs (`src/workers/fixtures/checkSyntaxShapes.sources.json`), and a
sentence none of them knows becomes `other` / no namespace — residue, like
`transpile_reason`'s `other`. Sentences that cannot tell a missing class from
the user's mistake are `other` on purpose, and they are common — so a large
`other` is not "type errors":

- a slot that holds no object name (`NEW #( )`'s `#`, `lcl=>ty_b`, `me`);
- `CREATE OBJECT lo` on `TYPE REF TO <missing class>` (`Target type unknown, lo`);
- a method call on a reference to a missing class, which abaplint reports
  exactly like a misspelt method (`Method "run" not found, methodCallChain`,
  `... MethodSource`). The fixture test pins reviewed verdicts by hand and
snapshots the rest; a core bump that rewords a sentence shows up there.

**Read `sap` as "none of the other three", never as "SAP standard".** Known
limits, each pinned in the fixture:

1. Hallucinated names (`cl_abap_json_helper`) are `sap`; nothing here knows
   which SAP classes exist. So are unprefixed local names used before their
   definition (`CLASS child DEFINITION INHERITING FROM base` above `base`).
2. A **variable** written where a class or type belongs — `app=>run( )` for
   `->`, `TYPE count` for `LIKE`, `FROM itab` without `@`, a missing
   `REF TO` — produces the same sentence as a missing object, so it is
   `missing_object` / `unknown_types` — `sap` when unprefixed, `local` when
   it has a variable prefix (`lv_`, `lt_`, `go_`). Separating
   it needs a declared-variable check in the worker (not done; decide from the
   `sap` share first).
3. Type-group constants open-abap lacks (`icon_okay`, `cntl_true`) are
   `undeclared`.
4. A missing **function module** is not here at all: open-abap reports no
   error for `CALL FUNCTION 'NOPE'`.
5. On `unknown_types`, `(not set)` mixes unrecognised sentences with the
   user's own errors (`LO_OBJ not found in scope`).

Filter by `outcome = syntax_error` **and** `syntax_key`, as for the other
syntax parameters.

### `syntax_repair` says what to change, and it is the only one that does

`syntax_key` answers "which rule", `syntax_statement` answers "which keyword",
and the pair still does not say what is wrong with the line. Measured
2026-09-04..07, `WRITE` was 87 of ~292 `parser_error` events — the largest
identified bucket — and probing it locally showed the keyword was a red
herring: all 20 real forms of the statement parse (`WRITE / x`,
`WRITE 5(10) x`, `WRITE x COLOR 3`, `WRITE x DECIMALS 2`, ...). What fails is
punctuation borrowed from another language.

So `run_result` also carries `syntax_repair` on `syntax_error` **only**: which
one-line edit would have made the parse succeed. It is an enum —
`double_quote`, `semicolon`, `missing_period`, `data_value_assign` — so unlike
the three parameters above it needs no membership test: nothing the user
writes can reach the wire through it.

**The two statement-end kinds (#67) use a stricter acceptance rule than
`double_quote`, and the difference is load-bearing.** Appending a period makes
almost any line look like a finished statement: `console.log('a')` is two
errors on one row and a period turns it into one, so "the count went down"
would tell someone who pasted JavaScript that they forgot a period. They are
kept only if the count went down **and** no error is left covering a row of
an error they rewrote (`src/workers/strictAcceptance.ts`, shared with the
declaration search below). The rule has a
price, and it is measured: over 58 probe inputs it stopped two wrong hints
(both pasted `console.log`), and a later probe found a real repair it gives
up — consecutive semicolons that abaplint merges into a single error with a
misspelt keyword on the next row, pinned in `statementEndRepair.test.ts`.
`double_quote` keeps the plain count, because its data has been flowing since
2026-09-08 and changing what it reports would break the comparison across that
date. The same strictness is why their hints state the fix flatly while
`double_quote`'s stays conditional. The search order is `double_quote` →
`semicolon` → `missing_period`, first hit wins. Known limit: a missing period
concealed behind an end-of-line comment (`WRITE 'a' " note`) is out of reach —
the appended period lands in the comment.

**The value is produced by re-parsing, never by reading the line, and that is
not a style preference.** A scanner that decides "comment or string?" from the
text of one line is wrong on ordinary ABAP, and not at the margins:

| the user wrote | a line scanner says | the truth |
|---|---|---|
| `WRITE "hello".` | misused quote | misused quote |
| `* he said "hello" here` | misused quote | a full-line comment |
| `WRITE 'a'. " note "x" now` | misused quote | an end-of-line comment |
| `WRITE \|He said "hi"\|.` | misused quote | a 7.40 string template |
| `lo->m( iv = 1 " first` | misused quote | a comment inside a statement |

`src/workers/syntaxRepair.ts` therefore makes no judgement about the line: it
rewrites one `"..."` pair as `'...'`, hands the edited source back to abaplint,
and keeps the edit only if abaplint's own error count went down. Each of the
four correct programs above stays quiet because the rewrite removes no error.

**One candidate rewrites every pair at once, and it is not an optimisation.**
It reaches two shapes nothing else does. abaplint collapses consecutive
swallowed statements into a *single* error, so with two misused quotes on
adjacent lines no one-line edit lowers the count; and a line can be wrong
twice (`WRITE "a" && "b".`), where fixing half of it leaves the parse exactly
as broken. Between them that is probably the commonest shape in pasted output.

**That candidate reports no line, deliberately — every time it wins, even
where it touched a single row.** The score says the rewrite fixed the parse
and attributes that to none of the edits in particular (a single row can hold
several pairs), so the row it could name is just the first quoted row in the
file — put a correct
`* note "x"` above the real mistake and that row is the comment. The hint
drops the row instead (`SyntaxRepair.line` is optional), because a confident
wrong row is worse than none. The all-at-once candidate goes last so a
single-line diagnosis, which *can* name the row, still wins where there is
one.

Three traps if you touch it:

1. **The score is the plain Error-severity count — for `double_quote`; the
   two statement-end kinds add the stricter test described above — and
   probing it under `Config.getDefault()` will mislead you.** This worker configures abaplint
   from `@abaplint/transpiler`'s own `config`, which enables almost no style
   rules — `implicit_start_of_selection`, `check_comments` and `keyword_case`
   all fire under the default config and none of them fire here. A probe run
   against the default config inverted the answer once while choosing how to
   take the score.
2. **The `WRITE: "hello".` and `WRITE: 'a', "b".` forms are out of reach by
   construction.** A comment that eats a chained operand leaves a program that
   parses, runs, and prints less than the user wrote, with abaplint reporting
   nothing at all — so there is no error count for a repair to improve, and
   the run is counted as `success`. That failure is invisible to this
   parameter; `silent_loss` below is the one that sees it (#68).
3. **A dropped `\r` makes the whole feature silent, with nothing to notice.**
   The source is split on `\n` alone, so under CRLF every line ends in `\r` —
   and JavaScript's `.` does not match `\r`, so a tail of `.*$` produced zero
   candidates for anyone pasting from a CRLF editor. There is no EOL
   normalisation anywhere in the app. Keep the regex tail as `[\s\S]*`.

**The parameter counts repairs that worked, not mistakes the user made, and
those come apart.** External review found this program, where the comment is
correct ABAP and the real mistake is CONCATENATE's missing second operand:

```abap
CONCATENATE " explanatory note "
  'a' INTO result.
```

Rewriting the comment removes the error, so the search fires and
`syntax_repair` counts it. Structurally it is the same program as
`WRITE "hello".` — a quote swallows the rest of a statement, and rewriting it
makes the statement parse — so no amount of parsing separates them; only
intent does, and we do not have it. This is why the hint offers the fix
**conditionally** ("if you meant that as literal data") instead of asserting
what the user meant: the misfire is then harmless to read. Do not "fix" that
wording into a verdict.

**The search no longer sits between the user and the answer.** Since #75 the
worker replies to a Run twice: the verdict first (`transpile-error` /
`transpile-result`), then whatever the searches found, on a `syntax-hint` or
`silent-loss` message carrying the same `requestId`. Before that split, a
heavy paste could push the verdict past the 20s watchdog in `App.tsx` and a
real `syntax_error` was shown and counted as `stalled`. Measured 2026-09-12
against the production build (Chromium, 16 kB of `foo(1, "x");` on every
row): the error reached the screen about 250 ms after the Run while the
worker stayed busy searching for another 3.3 s — one run, so read it as the
gap between the two, not as a latency figure. `App.tsx` holds `run_result` until the follow-up
lands, so the event is still one event with `syntax_repair` on it. Three
outcomes do not wait, because nobody is looking at a verdict they could
explain: `stalled` (the worker is by definition not answering), `stopped` (the
user gave up, and their message is not in the error slot at all) and
`cancelled` (the other mode took the sandbox). Those are sent at once, as
before.

Two consequences for reading the numbers. A `run_result` for a failing Run is
now sent up to 20s after the run ended, so a closed tab can lose it — rare,
and `pagehide` flushes what it can, but the 1:1 with `run_click` is no longer
true by construction. And a hint can be SHOWN without being counted: if the
follow-up arrives after that 20s backstop, the hint is still appended to the
error on screen while `syntax_repair` is already gone with the event. Both
only happen where a search ran long, so `syntax_repair` under-reports heavy
pastes specifically — not at random.

The search costs a bounded number of extra parses — at most 44 across the
four kinds — and only on the Run path, never on `lint`, which fires on every
keystroke. It is skipped entirely above 16 kB of source (`MAX_SOURCE_CHARS`;
64 kB until #75). What the caps now protect is `lint`, not the outcome:
abaplint's `parseAsync` does not yield to the event loop (0 macrotasks during
a 1,220 ms parse, Node, 2026-09-12), so every keystroke's lint is frozen
while a search runs. The candidate cap bounds the parses but not the work, and
the work of one parse grows far faster than the source: `WRITE 'value#';` on
every row took 120 ms to parse at 16 kB and 1,249 ms at 64 kB (Node,
2026-09-12), and `x` on every row took 1.4 s at 16 kB and 9.4 s at 32 kB. So
every search in a Run also shares a 3 s deadline
(`src/workers/searchDeadline.ts`): once it has passed no new re-parse starts.
Neither cap is a guarantee, and the shape of what is left is the durable
part: the deadline cannot stop a parse already running, only refuse to start
the next one, so a search costs at most the budget plus one parse — whatever
one parse of that shape costs on that machine. Measured 2026-09-12 (Node,
`x` on 8,192 rows) that came to a 4.0 s search after a 1.0 s first parse, so
5.0 s in which `lint` is frozen; the same first parse came out between 1.0
and 1.4 s across runs of the same script, and an earlier session put one
candidate parse of that shape at 5.8 s. Take the bound, not the digits.
Since #75 neither cap needs to be a guarantee anyway: overrunning costs a
hint and some editor latency, not a wrong `outcome`. A paste over 16 kB —
roughly 400 lines — gets no hint at all.

Reading it: filter by `outcome = syntax_error`, same trap as the rest. A
falling `syntax_repair` share is the intended outcome (the hint reaches people
and they stop making the mistake), which means it cannot be read on its own —
compare it against `syntax_statement = WRITE` over the same period.

Since #67 the three kinds split the `WRITE` bucket three ways, so compare
their sum against `syntax_statement = WRITE`, not `double_quote` alone. A line
with two of the mistakes at once (`WRITE "hello";`) gets no hint from any
kind, so the sum undercounts what that bucket holds. One more caveat from
#75: the 3 s deadline can cut a search short on a heavy paste, so
`double_quote`'s own rate has a small discontinuity at that release too.

**Heavy pastes depress the share the same way the hint working does, and
nothing in the data separates the two.** Unlike `silent_loss`, this
parameter has no `none` value and the `syntax-hint` message carries no
"the search finished" flag, so a search cut off by the 3 s deadline, one whose
answer missed the 20s backstop, and a Run where there was simply nothing to
repair all arrive as the same absence. That is deliberate — the dimension's
documented meaning is "the edit that made the parse succeed", and a `none`
would have to stand for several unlike things at once — but it means a fall
has to be read against the sum above and against the size of what people are
pasting, not on its own.

### `data_value_assign` is the first repair that is not about punctuation

The three kinds above all answer "how does this statement end", and on the
`DATA` bucket they answer nothing: measured 2026-09-08..21, it was the
second-largest `parser_error` keyword at 66 events, and **65 of them carried
no `syntax_repair` at all** — against `WRITE`, where 48 of 201 got a hint.

That pair of numbers is all GA4 can say. It does **not** say what those 65
programs looked like: the parameter records which repair worked, so a missing
value means only that none of the three was accepted. What the shapes are is a
separate, weaker piece of evidence — a by-hand probe of 33 ways to write a
declaration (2026-09-22), which found `=`-as-initialiser alongside `INITIAL`,
a comma chain missing its `:`, and `varchar(10)` / `ARRAY OF`. The probe says
those shapes fail; it does not say how often users write them. Read a fall in
this bucket against `syntax_statement = DATA`, not as proof that `=` was the
whole of it.

What is wrong is the initialiser. Most languages declare with `=`; ABAP spells
that `VALUE`, and `=` there is a parse error rather than a style choice. So
`run_result` carries a fourth value, produced by `src/workers/valueAssignRepair.ts`
under the same stricter acceptance as the statement ends.

**It does not look for `DATA`.** The rule is "an error row holds an `=`", and
abaplint decides — the same refusal to read the line that syntaxRepair.ts is
built on. `CONSTANTS` and `CLASS-DATA` take `VALUE` in the same position and
are therefore repaired too, and `FORM f USING p = 1.` — **not a declaration at
all** — is repaired as well: consequences of the rule, not further rules. So
do not read the value as a count of `DATA` statements, and note that the hint
is worded to survive this. It states what the rewrite did (writing `VALUE` in
place of this `=` makes it parse) rather than diagnosing a declaration,
because a flat claim about declarations would be false on the `FORM` shape and
false again on ABAP's own inline `DATA(lv) = 5.`, which does initialise with
`=`.

Measured 2026-09-22 against the real config, over the shapes probed by hand:
the rewrite took each `=`-initialised declaration to zero errors and fired on
none of `lv = 5.`, `IF 1 = 1`, `let x = 1`, `const o = { a: 1 }`, `f(a = 1)`
or `SELECT ... WHERE x = 1`, whether those parsed or not. That is a list of
inputs, not a survey of what users write.

Two things to know before reading it:

1. **It was appended to the search order, not inserted, and that is what keeps
   the other three comparable.** It runs only when they all found nothing, so
   it cannot take the deadline away from them, and it does not contend with
   them anyway: a declaration written with `=` ends in a period, so it is a
   candidate of neither statement-end kind. What the shared 3 s deadline now
   has to cover is one search more, so the kind that can run out of budget is
   this one — the existing three are unaffected.
2. **Only the first `=` on a row is rewritten.** That is what keeps
   `DATA lv TYPE string = 'a = b'.` repairable, and it is also the limit: a
   row whose own literal holds the first `=` is out of reach, for the same
   reason the double quote leaves `WRITE: 'he said "hi"', "b".` alone. Finding
   the `=` that is outside a literal means writing ABAP's lexer, which is the
   thing these searches exist not to write.

### `silent_loss` sees the failure that leaves no trace at all

`WRITE: "hello".` is a chain whose only operand the comment eats. What is left
is an empty chain, which is legal ABAP: abaplint reports nothing, the
transpiler emits working JS, the run is a `success`, and the program prints
nothing. No error, no warning, no output — the only failure in this app where
the user has *nothing* to go on, and until now neither did we. Every one of
these runs was indistinguishable in GA4 from a program with nothing to print.

`run_result` therefore carries `silent_loss`, produced by `findSilentLoss` in
`src/workers/syntaxRepair.ts`. It is found the same way `syntax_repair` is —
rewrite one `"..."` pair as a text literal, hand it back to abaplint, keep the
edit only if the verdict improved — with a different score, because the error
count cannot move when it starts at zero. The score that moves is the number of
statements abaplint recognised as code: a rewrite that turns a comment back
into an operand adds the statement the user actually wrote. Correct programs
stay quiet because rewriting the pair in `* he said "hello"` or
`"! <p class="shorttext">` leaves a comment a comment, and rewriting the one in
`WRITE |He said "hi"|.` breaks the template.

**Four things to know before reading it:**

1. **It is not outcome-scoped, and it is the only parameter here that isn't.**
   The failure leaves no error, so it usually rides on a `success`; the same
   program can also time out or throw for reasons of its own. Do not filter by
   `outcome` the way the `syntax_*` and `transpile_*` parameters require.
2. **`none` is a value; absence is not — and absence is mostly one specific
   thing.** `none` means the search ran to the end and found nothing. Absent
   means it never ran, and the largest cause of that is **every `syntax_error`
   run** — about a third of all runs — because the worker answers those from
   the branch above and the search is never reached. The other causes are a
   search that gave up part way, a source over 16 kB (64 kB until #75, so
   absence rises slightly across that release), a search cut off by the 3 s
   search deadline, a run that ended before the parse (`stalled`, or a Stop
   pressed before transpiling), a Stop pressed in the first seconds of
   execution — since #75 the search runs alongside the program instead of
   before it, and a stopped run does not wait for its answer — and a search
   whose answer arrived after the 20 s backstop had already sent the event. So
   `(not set)` here is dominated by syntax errors: do not read it as "the run
   stalled", and do not compute a rate over all runs. Merge `none` into it and
   the denominator is gone entirely — the `(not set)` trap `transpile_node` is
   already documented for, headed off in advance.
3. **A small number is not evidence of a small problem, and not evidence of a
   broken detector either — most of this shape is already caught elsewhere.**
   Measured against the real config: the same mistake inside `IF`, `LOOP`,
   `FORM`, `WHILE`, `DO` or `METHOD` produces a `structure` error, and two of
   them on separate lines produce `check_syntax`. Both go down the
   `syntax_error` path, where the #69 search already finds the repair and shows
   a hint. **Only a chain written at the top level of a report is silent**, and
   that is the whole population of `silent_loss`.
4. **It reaches only operands where a text literal is grammatically legal.**
   `WRITE:`, `SKIP:` and `APPEND:` chains are found; `DATA: lv1 TYPE i,
   "lv2 TYPE i".` and `CLEAR: lv, "lv".` are not, because `'lv2 TYPE i'` is not
   a declaration, so the candidate fails to parse and is discarded. One more
   shape is out of reach for a different reason: a line whose own single-quoted
   literal contains double quotes (`WRITE: 'he said "hi"', "b".`), because the
   single-line candidate rewrites the *first* pair on the line — the one inside
   the literal — and the all-at-once candidate breaks it too, so neither scores
   better. All of these stay silent by construction and `syntaxRepair.test.ts`
   fixes those facts in place — a green suite is not a claim that #68 is fully
   solved.

`SILENT_LOSSES` is deliberately **not** part of `SYNTAX_REPAIRS`. That array is
the enum of the registered `syntax_repair` dimension, whose documented meaning
is "the one-line edit that made a failing parse succeed" and whose readers are
told to filter by `outcome = syntax_error`. Nothing here failed to parse.
Sharing the dimension would put two definitions behind one name, and GA4
registration is not retroactive, so they could never be separated afterwards.

The search runs on the Run path only, and only after a parse that produced no
errors — but since #75 it runs AFTER transpilation and after the reply that
carries the JS, on its own `silent-loss` message, so a successful Run starts
executing before the search rather than after it. The answer still exists
whether the transpiler succeeded or threw, because both exits are ahead of it.
One consequence to know when reading the numbers: a Stop pressed in the
seconds between the program starting and that message arriving now ends the
run without waiting, so those runs report no `silent_loss` where they used to
report one. It searches the same candidates as the double-quote repair (10
plus one that rewrites every pair, skipped above 16 kB), but unlike that
search it runs on runs that are going to *succeed*: measured 2026-09-08,
+97 ms on a 165-line class with 40 ABAPDoc comments, +147 ms on 150 lines of
end-of-line comments containing quote pairs. A pre-filter to avoid that was
written and thrown away — it dropped three real shapes (a `WRITE:` header line
with its operands below, a comment line inside a chain) and did not help the
chained-declaration case anyway, which is the one this feature is about.

Only Playground is instrumented. `handleValidate` catches the same throws but
`validate_result` carries no `transpile_reason`; that is a scope call, not an
oversight — Playground carries the volume this section is about.

The vocabulary lives in `src/types/diagnostics.ts`, apart from the classifier,
because `analytics.ts` needs the enum and is reachable from the entry chunk —
importing `@abaplint/core` there would put 2.7 MB back into `index-*.js`.

**Do not compare any `run_result` outcome share across the release that added
`src/workers/topLevelInline.ts`** (#95; `git log --diff-filter=A --format=%ad --
src/workers/topLevelInline.ts` gives the date). Before it, a report with an
inline declaration at the top level (`DATA(x) = ...` outside any
METHOD/FORM/LOOP) died with `x is not defined` on its first use and counted as
`runtime_error`. After it, the same program runs on, so it can end as
`success`, but also as a later `runtime_error` with a different cause, a
`timeout`, or `stopped`. The shift is therefore not confined to
`runtime_error`.

**Do not compare `timeout` rates across 2026-08-08** (#28, #41). Before that
date the sandbox iframe ran the transpiled JS directly with `srcdoc`, sharing
the parent's main thread: a CPU-bound ABAP loop froze the whole tab and the
watchdog never got a turn to fire — the page died before it could report
anything. `timeout` from that era therefore does not mean endless loops were
rare; it means the page usually couldn't tell you about them. As of #28 the
transpiled JS runs in a Worker inside the frame, so the frame and the parent
both stay free and the watchdog reliably fires (now at 15s — see
`EXECUTION_TIMEOUT_MS` in `src/components/ExecutionSandbox.tsx`). A `timeout`
count from before that change and one from after are not the same
measurement; do not chart them as one series.

`output_lines` is the count the sandbox reports in its terminal message
(`done`, `stopped`, or the timeout path), not the number of `output` messages
received: display stops at 10,000 lines, so counting messages would report
every runaway loop as exactly 10,001. Since #28 this count is a real number on
every exit path, including a killed run — before that, a run torn down by the
watchdog frequently reported nothing because the frame that knew the count was
already unresponsive. It is not the same kind of number on every path, though:
`done`/`error` report the executor's own uncapped `total`, while `stopped` and
the timeout path report the supervisor's `linesRelayed` — only what actually
made it out in a batch before the worker was terminated, which flattens at
`MAX_LINES` (10,000) the same way the display does. For a runaway loop killed
past that point, the reported number is the capped relayed count, not the true
total produced.

Two `stopped` paths report a hard `0` from the parent rather than any count at
all: `ExecutionSandbox.stop()`'s no-frame branch, and `handleStopClick`'s
fallback for a Stop pressed before the sandbox owned the run. Both cover a run
that had not begun executing, so `0` is the truth — but they are not the
supervisor's count and will never be nonzero.

**A loop that never writes a real newline inflates `output_lines` to roughly
`elapsed_ms / 50`, not the number of `WRITE`s it executed.** The execution
worker (`src/sandbox/executor.js`) flushes output every 500 buffered lines or
50ms, whichever comes first; a program shaped like `DO. WRITE 'x'. ENDDO.`
(no `WRITE /` or explicit `NEW-LINE`) never produces a `"\n"` on its own, so
the 50ms timer is the only thing that ever turns its output into a "line" —
each flush interval that elapses counts as one more. This matches what the UI
displays and what the supervisor's own relayed-line count would say, so it is
not a bug, but do not read a 15-second `timeout` with `output_lines: 300` as
"300 `WRITE` statements ran" — it more likely means one `WRITE` ran continuously
for 15 seconds with no line break.

Also keep Enhanced Measurement's **browser-history / hash-routing** options OFF
for this property. The URL hash carries user source, and those options can make
GA4 treat a fragment change as a page view.

## Known Gotchas

- abaplint packages assume Node.js APIs. `@abaplint/core` calls `Buffer.from(..., "hex")` during built-in symbol init — polyfill via `import { Buffer } from "buffer"; globalThis.Buffer = Buffer` in `src/main.tsx` and `src/workers/abaplintWorker.ts`.
- **Top-level inline declarations are declared by us, not by the transpiler.**
  `@abaplint/transpiler` emits the `let` for `DATA(x)` / `FIELD-SYMBOL(<fs>)` only
  inside METHOD, FORM, FUNCTION and LOOP; upstream's answer is "wrap it in a FORM"
  (abaplint/transpiler#1665). `src/workers/topLevelInline.ts` prepends the missing
  declarations, built with the transpiler's own `TranspileTypes.declare`, through
  **deep imports into `@abaplint/transpiler/build/src/`**. Four things to know:
  - It must run after `transpiler.run(reg)`: the run rearranges the program tree in
    place, and the walk reads that tree. `buildRunnableJs(reg, output)` takes the
    output so a call before the run cannot be written.
  - The result is compiled (not run) before it is used; any error returns the
    transpiler's plain output. A duplicate `let` would be a SyntaxError, which is
    worse than the ReferenceError it replaces.
  - **When upstream starts declaring these itself, the tripwire in
    `topLevelInline.test.ts` goes red. Delete the feature then; do not adjust it.**
  - Known gaps, kept on purpose: a LOOP's inline variable read after an enclosing
    top-level IF, DO, WHILE, CASE or TRY (upstream declares it inside that block;
    declaring it again at the top would shadow it and print a stale value),
    mixed-case field-symbols (`<FS>` declared, `<fs>` read), namespaced names
    (`/abc/x`), and mixed-case names that are JS globals (`DATA(Date)`: no alias, so
    it fails exactly as it did before).
  - **The compile check cannot see shadowing.** A top-level `let` named like an
    identifier the generated JS uses without declaring compiles cleanly and changes
    what every reference means (`let undefined` made a failed ASSIGN succeed).
    `RESERVED_BY_GENERATED_CODE` is a hand-kept list of those names; nothing checks
    it against the emitted JS, so re-read it on a transpiler bump.
- Vite 8's rolldown minifier collapses class names to single letters by default. abaplint identifies its 166 statement handlers via `handler.constructor.name`, so without `keepNames: true` in `vite.config.ts` (both `build.rolldownOptions` and `worker.rolldownOptions`), the worker dies on boot with `syntax.ts duplicate statement syntax handler`.
- `@monaco-editor/react` defaults to fetching Monaco from `cdn.jsdelivr.net`, which is blocked by our CSP. `src/components/MonacoEditor.tsx` calls `loader.config({ monaco })` at module scope with a locally imported `monaco-editor/esm/vs/editor/editor.api.js` to short-circuit the CDN fetch. The `.api.js` entry skips TS/CSS/HTML/JSON language workers (~10 MB of unused chunks). That setup has to stay in the same module as the `<Editor>` it configures — the dynamic import is what guarantees it runs before the editor mounts.
- Monaco is loaded lazily, so it must not be imported from the entry chunk. `src/components/EditorPanel.tsx` imports `./MonacoEditor` dynamically at the first idle moment and shows `EditorSkeleton` (a real textarea) until then. Importing Monaco anywhere eagerly puts 2.7 MB back into the entry chunk and undoes it — check `npm run build` output: `index-*.js` should stay around 350 kB with a separate `MonacoEditor-*.js`.
- The skeleton is deliberately not a `<Suspense fallback>`. A fallback is a separate subtree, so React unmounts and remounts the textarea when switching — dropping focus, caret and in-flight IME composition.
- Web Worker imports use Vite's `?worker` suffix.
- **The syntax version is `open-abap`, not 7.02.** `@abaplint/transpiler`'s
  exported `config.syntax.version` is what `abaplintWorker.ts` feeds `Config`,
  and it reads `open-abap` — verify with
  `node -e 'console.log(require("@abaplint/transpiler").config.syntax)'` rather
  than trusting this line. This matters because "we pin 7.02" is the obvious
  explanation for a `syntax_error` rate of 32%, and it is the wrong one: modern
  expressions parse. What fails is the semantic pass, and part of that is
  artifacts we do not carry — `STRING_TABLE`, a DDIC table, a `CL_*` class —
  because open-abap-core holds a fraction of the SAP standard. Downport rules
  address none of it. How much of the 32% is that missing-artifact half rather
  than ordinary type errors is what `check_kind` / `missing_namespace` measure
  (see the Analytics section; abaplint files both under `check_syntax`).
- **`src/index.css` is a bare `@import "tailwindcss"` with no `source(none)`, so Tailwind v4
  automatically detects sources — it scans the project's non-ignored files rather than the files
  the build imports** (`.gitignore`d paths, `node_modules`, CSS, binaries and common lockfiles are
  excluded). An ordinary English word in a comment can therefore become a utility class in
  production CSS (`lowercase`, `shrink`; measured 2026-09-02, twice in one session — see #44 and
  the note in `src/types/messages.ts`).

  Two consequences when you try to isolate which change caused a CSS size delta:

  - **A plain `git stash` does not give you a baseline.** It leaves untracked files on disk, and
    disk is what v4 detects from, so a new untracked `*.ts` keeps contributing classes after the
    stash. Either stash them too (`git stash -u`) or **move the files out of the repo**
    (`mv src/workers/foo.ts /tmp/x/`) before building.
  - **Diff the CSS with the rules split onto lines**, or a one-rule delta is invisible inside one
    long line (verified 2026-09-03 by deleting a real rule and watching it appear):

    ```bash
    diff <(tr "}" "\n" < before.css) <(tr "}" "\n" < after.css)
    # > .shrink{flex-shrink:1
    ```

- DB operations (SELECT etc.) require in-memory DB simulation in browser.
- Security headers (CSP, HSTS, etc.) live in `public/_headers` — Cloudflare Pages-specific format. `vite preview` does NOT apply them, so CSP-related breakage only shows in production. Test with Playwright + production build before claiming a deploy is safe.
- **Cloudflare Pages 308-redirects `/x.html` to `/x`.** The extensionless URL is the only one that serves 200, so it is the one every `rel="canonical"`, `og:url`, `sitemap.xml` entry and internal `href` must use. Declaring the `.html` form told Google the canonical was a redirecting URL, and Search Console duly indexed both forms of the same page as separate URLs. `/docs/index.html` redirects to `/docs/`, so directory pages keep the trailing slash. `vite preview` resolves extensionless URLs to the `.html` file too, so this is verifiable locally — but the redirect itself only exists in production.
- **Both files in `src/sandbox/` that are not the runtime bundle are inlined as
  raw text and never parsed as modules.** `executor.js` goes via `?raw` into
  the `blob:` URL the execution Worker is built from (concatenated after the
  runtime bundle); `supervisor.js` goes via `?raw` into an inline `<script>` in
  the iframe's `srcdoc`. Neither runs through Vite/Babel/TS transforms. Adding
  an `import`/`export` to either, or writing syntax that depends on a bundler
  transform, does not fail the build: it fails silently at runtime inside the
  sandboxed iframe, as an unexplained Run failure with nothing in the console
  the parent page can see.

## Git Workflow

- Branch names: `feature/xxx` or `fix/xxx` (kebab-case)
- Commit messages: present tense, start with verb ("Add", "Fix", "Update")
- Small focused commits over monolithic changes

## Reference

- Full product spec: @ABAP-DOJO-HANDOFF.md
- abaplint docs: https://abaplint.org
- abaplint GitHub: https://github.com/abaplint/abaplint
