import { describe, it, expect } from "vitest";
import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

import { Registry, MemoryFile, Config } from "@abaplint/core";
import { config as transpilerConfig } from "@abaplint/transpiler";
import { classifySyntaxError } from "./syntaxDiagnostics";
import sources from "./fixtures/checkSyntaxShapes.sources.json";

/**
 * What `check_kind` / `missing_namespace` report for real programs (#56).
 *
 * The 303 programs are the probes written while designing the classifier
 * (2026-12-02): LLM-typical mistakes, plus adversarial shapes found in three
 * rounds of plan review and the code review (`gate3/`). The classifier matches abaplint's sentences, so the
 * thing most likely to move under us is abaplint's wording on a core bump —
 * and that must show up here as a diff, not as counts quietly sliding into
 * `other`. Two layers:
 *
 *   - `PINNED` is reviewed by hand: each row is the verdict the design
 *     argued for, including the ones that are KNOWN LIMITS (marked). If one
 *     of these changes, read the design notes in checkSyntaxKind.ts first.
 *   - the file snapshot holds every program's verdict as last recorded. It
 *     is a tripwire, not a judgement; re-record with `vitest -u` after a bump
 *     once the diff has been read.
 */
const abaplintConfig = new Config(JSON.stringify(transpilerConfig));

type Verdict = { key?: string; checkKind?: string; missingNamespace?: string } | null;

async function verdictOf(source: string): Promise<Verdict> {
  const reg = new Registry(abaplintConfig);
  reg.addFile(new MemoryFile("ztest.prog.abap", source));
  await reg.parseAsync();
  const errors = reg
    .findIssues()
    .filter((i) => i.getSeverity().toString() === "Error");
  if (errors.length === 0) return null;
  const d = classifySyntaxError(errors[0].getKey(), errors.length, errors[0].getMessage());
  const verdict: Verdict = { key: d.key };
  if (d.checkKind !== undefined) verdict.checkKind = d.checkKind;
  if (d.missingNamespace !== undefined) verdict.missingNamespace = d.missingNamespace;
  return verdict;
}

const CS = "check_syntax";
const UT = "unknown_types";

const PINNED: Record<string, Verdict> = {
  "p56/std_new": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/std_salv": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/std_salv_inline": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/std_callmethod": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/std_createobj": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/db_mara": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "p56/z_new": { key: CS, checkKind: "missing_object", missingNamespace: "customer" },
  "p56/z_static": { key: CS, checkKind: "missing_object", missingNamespace: "customer" },
  "p56/y_new": { key: CS, checkKind: "missing_object", missingNamespace: "customer" },
  "p56/db_z": { key: CS, checkKind: "missing_object", missingNamespace: "customer" },
  "p56/ns_new": { key: CS, checkKind: "missing_object", missingNamespace: "namespaced" },
  "p56/db_ns": { key: CS, checkKind: "missing_object", missingNamespace: "namespaced" },
  "p56/std_typeref": { key: UT, missingNamespace: "sap" },
  "p56/ty_strtab": { key: UT, missingNamespace: "sap" },
  "p56/ty_bapiret": { key: UT, missingNamespace: "sap" },
  "p56/ty_mara": { key: UT, missingNamespace: "sap" },
  "p56/z_typeref": { key: UT, missingNamespace: "customer" },
  "p56/ty_z": { key: UT, missingNamespace: "customer" },
  "p56/ns_typeref": { key: UT, missingNamespace: "namespaced" },
  "p56/intf_classrun": { key: CS, checkKind: "interface_method", missingNamespace: "sap" },
  "p56/undecl_var": { key: CS, checkKind: "undeclared" },
  "p56/undecl_attr": { key: CS, checkKind: "undeclared" },
  "p56/undecl_method_impl": { key: CS, checkKind: "undeclared" },
  "p56/field_not_in_struct": { key: CS, checkKind: "undeclared" },
  "p56/sort_unstruct": { key: CS, checkKind: "other" },
  "p56/into_nontable": { key: CS, checkKind: "other" },
  "p56/incompat_assign": { key: CS, checkKind: "other" },
  "p56/loop_nontable": { key: CS, checkKind: "other" },
  // Non-goal: open-abap reports no error for a function module it lacks.
  "p56/fm_bapi": null,
  "p56/fm_z": null,
  "p56/concat_int": null,
  "g2/lcl_before_def": { key: CS, checkKind: "missing_object", missingNamespace: "local" },
  "g2/lcl_before_def_static": { key: CS, checkKind: "missing_object", missingNamespace: "local" },
  "g2/lcl_typeref_before": { key: UT, missingNamespace: "local" },
  "gate3/static_call_bare_lcl": { key: CS, checkKind: "missing_object", missingNamespace: "local" },
  "g3/select_itab": { key: CS, checkKind: "missing_object", missingNamespace: "local" },
  "g3/ui2_json": { key: CS, checkKind: "missing_object", missingNamespace: "namespaced" },
  "g2/cx_static": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "g2/catch_zero": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "g1/exc_raise": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "g1/const_attr2": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "g1/value_strtab": { key: UT, missingNamespace: "sap" },
  "g1/types_strtab": { key: UT, missingNamespace: "sap" },
  "g1/method_param": { key: UT, missingNamespace: "sap" },
  "r2a/tab_field_type": { key: UT, missingNamespace: "sap" },
  "r2a/value_tty": { key: UT, missingNamespace: "local" },
  "g1/undecl_target": { key: CS, checkKind: "undeclared" },
  "g1/form_missing": { key: CS, checkKind: "undeclared" },
  "g2/lif_missing": { key: CS, checkKind: "interface_method", missingNamespace: "local" },
  // The target type failed to resolve for a reason the sentence does not
  // name; counting these as missing objects would be a wrong bucket.
  "r2a/alv_grid": { key: CS, checkKind: "other" },
  "adv/tgt_like_missing": { key: CS, checkKind: "other" },
  "adv5/new_cls_comp_typo": { key: CS, checkKind: "other" },
  "adv/arrow_me": { key: CS, checkKind: "other" },
  "r2b/new_ref_z_hash": { key: CS, checkKind: "other" },
  // A call on a reference to a missing class and a misspelt method give the
  // same first sentence, so neither may count as undeclared.
  "gate3/call_on_missing_class": { key: CS, checkKind: "other" },
  "gate3/call_method_typo": { key: CS, checkKind: "other" },
  "p56/undecl_method": { key: CS, checkKind: "other" },
  // KNOWN LIMIT: a variable where a class or type belongs reads as a
  // missing object — `sap` when it has no local prefix.
  "adv/arrow_inst_unpref": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "adv/sel_itab_unpref": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  "adv/type_var_unpref": { key: UT, missingNamespace: "sap" },
  // KNOWN LIMIT: the same with a prefixed variable is `local`.
  "gate3/ref_to_prefixed_variable": { key: UT, missingNamespace: "local" },
  // `Super class "x" not found or contains errors` reads as if a broken
  // superclass could land here too. Probed: a broken local superclass
  // reports its own error first, and one whose OWN superclass is missing
  // names that missing class — so missing_object stays right.
  "gate3/super_base_parse_error": { key: "parser_error" },
  "gate3/super_base_super_missing": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  // KNOWN LIMIT: an unprefixed local superclass defined after its child.
  "gate3/super_defined_after": { key: CS, checkKind: "missing_object", missingNamespace: "sap" },
  // KNOWN LIMIT: a type-group constant open-abap lacks reads as undeclared.
  "adv/icon": { key: CS, checkKind: "undeclared" },
};

const all = sources as Record<string, string>;

describe("check_syntax shapes: reviewed verdicts", () => {
  for (const [name, expected] of Object.entries(PINNED)) {
    it(name, async () => {
      expect(all[name], `no source named ${name}`).toBeTypeOf("string");
      expect(await verdictOf(all[name])).toEqual(expected);
    });
  }
});

describe("check_syntax shapes: every probe, as recorded", () => {
  it("matches the recorded verdicts", async () => {
    const verdicts: Record<string, Verdict> = {};
    for (const [name, source] of Object.entries(all)) {
      verdicts[name] = await verdictOf(source);
    }
    await expect(JSON.stringify(verdicts, null, 2) + "\n").toMatchFileSnapshot(
      "./fixtures/checkSyntaxShapes.expected.json",
    );
  });
});
