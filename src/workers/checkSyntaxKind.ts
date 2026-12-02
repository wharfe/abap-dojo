/**
 * Split `check_syntax` and `unknown_types` into "something this environment
 * does not carry" and "the program is wrong" (#56).
 *
 * Both keys interpolate the user's own source into the message
 * (`Database table or view "zcust_secret" not found`), and unlike the
 * `transpile_node` / `syntax_statement` cases there is no closed set the name
 * could be tested against — DDIC and class names are whatever the user typed.
 * So the name never travels at all. It is matched out of a known sentence,
 * reduced to one of four prefix classes (`MISSING_NAMESPACES`), and dropped;
 * what leaves is two enums. A crafted name can steer which enum value is
 * reported, never whether its own text can be one.
 *
 * The sentences are matched whole, anchored at both ends, and the rule is
 * "no wrong bucket" rather than "every sentence": abaplint builds these
 * messages at hundreds of call sites, and a sentence no template knows
 * becomes `other` (or no namespace), which shows up as residue in GA4 instead
 * of distorting a bucket. Templates were taken from probing real programs, not
 * guessed — widen them the same way.
 *
 * Known limits, also in CLAUDE.md:
 *   - A missing function module is not here: open-abap reports no error for
 *     `CALL FUNCTION 'NOPE'`.
 *   - `interface_method` cannot tell a missing interface from an undeclared
 *     method; the namespace of the interface part is what narrows it.
 *   - A variable written where a class or type belongs (`app=>run( )`,
 *     `TYPE count`, `FROM itab` without `@`) produces the same sentence as a
 *     missing object, so it counts as one — as `sap` when unprefixed.
 *   - Type-group constants open-abap lacks (`icon_okay`) read as `undeclared`.
 */
import type { CheckKind, MissingNamespace } from "../types/diagnostics";

/**
 * An ABAP object name, optionally in a `/X/` namespace. `#` (from `NEW #( )`)
 * and `lcl=>ty_b` are not, and neither is anything with a space.
 */
const IDENTIFIER = /^(?:\/[A-Za-z0-9_]+\/)?[A-Za-z][A-Za-z0-9_]*$/;

const NAMESPACED = /^\/[^/]+\//;
// Class/interface prefixes are local on their own too (`lcl`, `lif2`), since
// a bare `lcl` is the commonest local class name; the rest need the `_`.
// Several of these are VARIABLE prefixes (LV_, LO_, GT_, ...): a prefixed
// variable written where a type or table belongs also lands in `local`.
const LOCAL_PREFIX =
  /^(?:(?:LCL|LIF|LCX|LTC|LTD)(?:_|\d|$)|(?:LTY|LTT|LT|LS|LV|LO|GTY|GTT|GT|GS|GV|GO|TTY|TY|TT)_)/i;
const CUSTOMER = /^[ZY]/i;

/**
 * The prefix class of an object name, or undefined if it is not one. `me` is
 * an identifier but never an object name: a sentence naming it means `me`
 * was used where a class belongs, not that anything is missing.
 */
export function namespaceOf(name: string): MissingNamespace | undefined {
  if (!IDENTIFIER.test(name) || name.toUpperCase() === "ME") return undefined;
  if (NAMESPACED.test(name)) return "namespaced";
  if (LOCAL_PREFIX.test(name)) return "local";
  if (CUSTOMER.test(name)) return "customer";
  return "sap";
}

const MISSING_OBJECT: readonly RegExp[] = [
  /^Class or type "([^"]+)" not found$/,
  /^Class (\S+) not found$/,
  /^TYPE "([^"]+)" not found$/,
  /^Database table or view "([^"]+)" not found$/,
  /^Super class "([^"]+)" not found or contains errors$/,
  /^CATCH, unknown class (\S+)$/,
  /^RAISE, unknown class (\S+)$/,
  /^Unknown class (\S+)$/,
];

const INTERFACE_METHOD = /^Method definition "([^"~]*)~[^"]*" not found$/;

// Not here, on purpose: `Method "x" not found, methodCallChain` and
// `Method or attribute "x" not found, MethodSource`. They are what a call on a
// reference to a MISSING class produces first (`TYPE REF TO zcl_util` then
// `lo->run( )`), as well as a misspelt method, so they stay `other`.
const UNDECLARED: readonly RegExp[] = [
  /^Method definition "[^"]*" not found$/,
  /^"[^"]*" not found, (?:findTop|Target|FSTarget|SourceFieldSymbol|Unassign)$/,
  /^Component "[^"]*" not found in structure$/,
  /^Attribute "[^"]*" not found$/,
  /^Attribute or constant "[^"]*" not found in "[^"]*"$/,
  /^\S+ not found in scope$/,
  /^FORM definition "[^"]*" not found$/,
  /^Class definition for "[^"]*" not found$/,
  /^Component "[^"]*" not found in data reference structure$/,
];

/** Classify a `check_syntax` message. Only enum values are returned. */
export function classifyCheckSyntax(message: string): {
  checkKind: CheckKind;
  missingNamespace?: MissingNamespace;
} {
  for (const template of MISSING_OBJECT) {
    const name = template.exec(message)?.[1];
    if (name === undefined) continue;
    // A slot that holds no object name (`#`, `lcl=>ty_b`, `me`) means the
    // target type failed to resolve for some reason we cannot see; counting
    // it as a missing object would be a wrong bucket, not a residue.
    const namespace = namespaceOf(name);
    if (namespace === undefined) return { checkKind: "other" };
    return { checkKind: "missing_object", missingNamespace: namespace };
  }
  const intf = INTERFACE_METHOD.exec(message);
  if (intf !== null) {
    const namespace = namespaceOf(intf[1]);
    return namespace === undefined
      ? { checkKind: "interface_method" }
      : { checkKind: "interface_method", missingNamespace: namespace };
  }
  if (UNDECLARED.some((template) => template.test(message))) {
    return { checkKind: "undeclared" };
  }
  return { checkKind: "other" };
}

const UNKNOWN_TYPE =
  /^(?:(?:Variable|Type) "[^"]*" contains unknown: |Contains unknown, )?(?:REF, unable to resolve (\S+)|(?:TYPE LINE OF, unknown type, )?(\S+) not found, lookup(?:DataElement|Table|View|TableType)?|Could not resolve top (\S+), resolveTypeChain)$/;
const BARE_UNKNOWN = /^(\S+) unknown$/;

/**
 * The prefix class of the type an `unknown_types` message names, or
 * undefined when the sentence is not one we recognise. That includes the
 * user's own errors (`LO_OBJ not found in scope`), which cannot be told from
 * an unrecognised sentence here.
 */
export function unknownTypeNamespace(message: string): MissingNamespace | undefined {
  const match = UNKNOWN_TYPE.exec(message);
  const name = match
    ? (match[1] ?? match[2] ?? match[3])
    : BARE_UNKNOWN.exec(message)?.[1];
  return name === undefined ? undefined : namespaceOf(name);
}
