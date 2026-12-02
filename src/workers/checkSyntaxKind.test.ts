import { describe, it, expect } from "vitest";
import {
  classifyCheckSyntax,
  namespaceOf,
  unknownTypeNamespace,
} from "./checkSyntaxKind";
import { CHECK_KINDS, MISSING_NAMESPACES } from "../types/diagnostics";

// Messages are verbatim abaplint 2.120.42 output under the transpiler config
// (probed 2026-12-02), or the exact shape the source in
// node_modules/@abaplint/core/build/src/abap/5_syntax builds.

describe("classifyCheckSyntax: missing_object", () => {
  it.each([
    ['Class or type "cl_abap_nonexistent" not found', "sap"],
    ["Class cl_salv_table not found", "sap"],
    ['TYPE "cl_foo" not found', "sap"],
    ['Database table or view "mara" not found', "sap"],
    ['Class or type "zcl_my_util" not found', "customer"],
    ["Class zcl_my_util not found", "customer"],
    ['Class or type "ycl_x" not found', "customer"],
    ['Class or type "/abc/cl_x" not found', "namespaced"],
    ['Database table or view "zcustomer" not found', "customer"],
    ['Database table or view "/abc/tab" not found', "namespaced"],
    ["Class /ui2/cl_json not found", "namespaced"],
    ['Class or type "lcl_app" not found', "local"],
    ["Class lcl_app not found", "local"],
    ['Class or type "ty_x" not found', "local"],
    ['Database table or view "lt_data" not found', "local"],
    ['Super class "cx_static_check" not found or contains errors', "sap"],
    ["CATCH, unknown class CX_SY_ZERODIVIDE", "sap"],
    ["RAISE, unknown class cx_missing", "sap"],
    ["Unknown class cl_abap_char_utilities", "sap"],
  ])("%s -> %s", (message, missingNamespace) => {
    expect(classifyCheckSyntax(message)).toEqual({
      checkKind: "missing_object",
      missingNamespace,
    });
  });
});

describe("classifyCheckSyntax: interface_method", () => {
  it.each([
    ['Method definition "if_oo_adt_classrun~main" not found', "sap"],
    ['Method definition "lif_x~run" not found', "local"],
    ['Method definition "zif_x~run" not found', "customer"],
  ])("%s -> %s", (message, missingNamespace) => {
    expect(classifyCheckSyntax(message)).toEqual({
      checkKind: "interface_method",
      missingNamespace,
    });
  });
});

describe("classifyCheckSyntax: undeclared", () => {
  it.each([
    '"lv_x" not found, findTop',
    'Method definition "other" not found',
    'Component "b" not found in structure',
    'Attribute "mv_x" not found',
    "lv_y not found in scope",
    '"lv_x" not found, Target',
    '"<fs>" not found, FSTarget',
    '"<fs>" not found, SourceFieldSymbol',
    '"<fs>" not found, Unassign',
    'FORM definition "do_it" not found',
    'Attribute or constant "mx" not found in "lcl"',
    'Class definition for "lcl" not found',
    'Component "b" not found in data reference structure',
  ])("%s", (message) => {
    expect(classifyCheckSyntax(message)).toEqual({ checkKind: "undeclared" });
  });
});

describe("classifyCheckSyntax: other", () => {
  it.each([
    "ComponentChain, not a structure, IntegerType",
    "Append, target not a table type (IntegerType)",
    "Incompatible types",
    "Loop, not a table type",
    "",
    'Class or type "x" not found, extra',
    // A missing_object template whose slot is not an object name: the cause
    // may be any unresolvable target type, so it must not count as missing.
    'Class or type "#" not found',
    'Class or type "lcl=>ty_b" not found',
    "Class me not found",
    "Unknown class me",
    // Its name is a variable, so it is not a template at all.
    "Target type unknown, lo_grid",
    // A method the receiver lacks — but the receiver's class may be the
    // thing that is missing (`TYPE REF TO zcl_util` + `lo->run( )` gives this
    // sentence first). The sentence cannot tell, so it is not `undeclared`.
    'Method "missing" not found, methodCallChain',
    'Method or attribute "b" not found, MethodSource',
  ])("%j", (message) => {
    expect(classifyCheckSyntax(message)).toEqual({ checkKind: "other" });
  });
});

describe("unknownTypeNamespace", () => {
  it.each([
    ['Variable "LO" contains unknown: REF, unable to resolve cl_http_client', "sap"],
    ['Variable "LO" contains unknown: REF, unable to resolve zcl_my_util', "customer"],
    ['Variable "LO" contains unknown: REF, unable to resolve /abc/cl_x', "namespaced"],
    ['Variable "LO" contains unknown: REF, unable to resolve lcl_app', "local"],
    ["STRING_TABLE not found, lookup", "sap"],
    ['Type "TY" contains unknown: STRING_TABLE not found, lookup', "sap"],
    ["Contains unknown, STRING_TABLE not found, lookup", "sap"],
    ['Variable "LV" contains unknown: MARA not found, lookupView', "sap"],
    ['Variable "LV" contains unknown: ZCUSTOMER not found, lookupView', "customer"],
    [
      'Variable "LS" contains unknown: TYPE LINE OF, unknown type, TT_MISSING not found, lookup',
      "local",
    ],
    [
      'Variable "LV" contains unknown: Could not resolve top CL_ABAP_TYPEDESCR, resolveTypeChain',
      "sap",
    ],
    ["TTY_ROWS not found, lookup", "local"],
    ["GTY_T_DATA not found, lookup", "local"],
    ['Variable "LT" contains unknown: STRING_TABLE not found, lookup', "sap"],
    ['Variable "LV" contains unknown: ZTY_X not found, lookup', "customer"],
    ["IF_OO_ADT_CLASSRUN unknown", "sap"],
  ])("%s -> %s", (message, namespace) => {
    expect(unknownTypeNamespace(message)).toBe(namespace);
  });

  it.each([
    'Variable "X" contains unknown: LO_OBJ not found in scope',
    'Variable "X" contains unknown: something else',
    'Variable "X" contains unknown: REF, unable to resolve me',
    "",
  ])("unmatched %j -> undefined", (message) => {
    expect(unknownTypeNamespace(message)).toBeUndefined();
  });
});

describe("namespaceOf", () => {
  it.each([
    ["Zcl_x", "customer"],
    ["zcl_x", "customer"],
    ["YCL", "customer"],
    ["/ABC/cl", "namespaced"],
    ["/ui2/cl_json", "namespaced"],
    ["LCL_APP", "local"],
    ["lif_x", "local"],
    ["lt_data", "local"],
    ["ty_x", "local"],
    ["TT_ROWS", "local"],
    ["TTY_ROWS", "local"],
    ["GTY_T_DATA", "local"],
    ["lcl", "local"],
    ["LIF", "local"],
    ["lcl2", "local"],
    ["ltc", "local"],
    ["cl_salv_table", "sap"],
    ["MARA", "sap"],
    ["STRING_TABLE", "sap"],
    ["LIKP", "sap"],
    ["LCLASS", "sap"],
  ])("%s -> %s", (name, namespace) => {
    expect(namespaceOf(name)).toBe(namespace);
  });

  it.each(["#", "a b", "1abc", "", "me", "ME"])("%j -> undefined", (name) => {
    expect(namespaceOf(name)).toBeUndefined();
  });
});

describe("only enum values leave", () => {
  it("a crafted name does not travel", () => {
    const result = classifyCheckSyntax('Class or type "zsecret not found" not found');
    expect(JSON.stringify(result)).not.toContain("zsecret");
    expect(CHECK_KINDS).toContain(result.checkKind);
    if (result.missingNamespace !== undefined) {
      expect(MISSING_NAMESPACES).toContain(result.missingNamespace);
    }
  });
});
