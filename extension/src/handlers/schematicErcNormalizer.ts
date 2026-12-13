import { isRecord, pickString, sanitize, stringOrUndefined, toArray } from "../helpers.js";

type Severity = "error" | "warning";
type Context = { rule?: string; severity?: Severity; nativeSeverity?: string };

const ruleDescriptions: Record<string, string> = {
  CHECKFLOATPIN: "Unconnected component pin",
  ATTRMATCHCODE: "Component properties do not match the supplier part number; check component standardization",
  IRRREFDES: "Invalid component designator",
  AUTOREFDES: "Component designator has not been assigned",
  REPEATREFDES: "Duplicate component designator"
};

function severityOf(record: Record<string, unknown>, context: Context): Pick<Context, "severity" | "nativeSeverity"> {
  const nativeSeverity = pickString(record, ["severity", "level", "type"]);
  if (!nativeSeverity || !/^(warn(ing)?|error|fatalerror|fatal)$/i.test(nativeSeverity)) {
    return { severity: context.severity, nativeSeverity: context.nativeSeverity };
  }
  return { severity: /^warn/i.test(nativeSeverity) ? "warning" : "error", nativeSeverity };
}

function describeRule(rule?: string): string {
  if (!rule) return "Electrical rule violation";
  if (ruleDescriptions[rule.toUpperCase()]) return ruleDescriptions[rule.toUpperCase()];
  if (/^(IN|OUT|IO|BI|POWER|PASSIVE|OPEN|UNDEFINED)-(IN|OUT|IO|BI|POWER|PASSIVE|OPEN|UNDEFINED)$/i.test(rule)) {
    return `Pin electrical types conflict (${rule})`;
  }
  return `Electrical rule violation (${rule})`;
}

export function normalizeSchematicErc(rawResult: unknown) {
  const violations: Array<Record<string, any>> = [];
  let recognized = false;
  let incomplete = false;
  let nativePassed: boolean | undefined;

  function visit(value: unknown, context: Context = {}): void {
    if (Array.isArray(value)) {
      recognized = true;
      for (const child of value) visit(child, context);
      return;
    }
    if (typeof value === "boolean") {
      recognized = true;
      nativePassed = value;
      return;
    }
    if (typeof value !== "string" && !isRecord(value)) {
      incomplete = true;
      return;
    }
    const record = isRecord(value) ? value : {};
    if (typeof record.passed === "boolean") nativePassed = record.passed;
    else if (typeof record.success === "boolean") nativePassed = record.success;
    if (nativePassed !== undefined) recognized = true;

    const rule = pickString(record, ["rule", "ruleCode", "code"]) ?? context.rule;
    const severity = severityOf(record, context);
    let hasChildren = false;
    const childKeys = Array.isArray(record.violations) ? ["violations"] : ["children", "items", "errors", "warnings"];
    for (const key of childKeys) {
      if (!Array.isArray(record[key])) continue;
      hasChildren = true;
      visit(record[key], {
        rule,
        ...severity,
        ...(key === "warnings" ? { severity: "warning", nativeSeverity: "warn" } : {})
      });
    }
    if (hasChildren) return;
    const nativeMessage =
      typeof value === "string" ? value : pickString(record, ["message", "desc", "description", "text", "detail"]);
    if (!nativeMessage && !rule && !Array.isArray(record.primitives)) {
      if (typeof record.passed !== "boolean" && typeof record.success !== "boolean") incomplete = true;
      return;
    }
    recognized = true;
    const primitives = toArray(record.primitives)
      .filter(isRecord)
      .map((primitive) => ({
        primitiveId: stringOrUndefined(primitive.primitiveId ?? primitive.id),
        designator: stringOrUndefined(primitive.designator),
        name: stringOrUndefined(primitive.name),
        sheet: stringOrUndefined(primitive.sheet ?? primitive.pageId ?? primitive.sheetId)
      }));
    const primitiveIds = [
      ...new Set(
        [
          ...toArray(record.primitiveIds ?? record.primitiveId).map(stringOrUndefined),
          ...primitives.map((primitive) => primitive.primitiveId)
        ].filter((id): id is string => Boolean(id))
      )
    ];
    const pageIds = [
      ...new Set(
        [
          stringOrUndefined(record.pageId ?? record.sheetId ?? record.sheet),
          ...primitives.map((primitive) => primitive.sheet)
        ].filter((id): id is string => Boolean(id))
      )
    ];
    const net = stringOrUndefined(record.net ?? record.netName);
    const references = primitives
      .map((primitive) => [primitive.designator, primitive.name].filter(Boolean).join(".") || primitive.primitiveId)
      .filter(Boolean);
    const message =
      nativeMessage ??
      `${describeRule(rule)}${references.length ? `: ${references.join(", ")}` : ""}${net ? ` (net: ${net})` : ""}.`;
    violations.push({
      rule,
      message,
      description: message,
      descriptionSource: nativeMessage ? "native" : "rule_explanation",
      severity: severity.severity ?? "error",
      nativeSeverity: severity.nativeSeverity,
      primitiveIds,
      primitives,
      pageId: pageIds[0],
      pageIds,
      net,
      raw: sanitize(value)
    });
  }

  visit(rawResult);
  const errors = violations.filter((violation) => violation.severity === "error");
  const warningViolations = violations.filter((violation) => violation.severity === "warning");
  const detailsAvailable =
    Array.isArray(rawResult) ||
    (isRecord(rawResult) &&
      ["errors", "warnings", "violations", "children", "items"].some((key) => Array.isArray(rawResult[key]))) ||
    violations.length > 0;
  // Native strict ERC treats warning-only designs as failing too.
  const passed = recognized && !incomplete && violations.length === 0 && (nativePassed ?? detailsAvailable);
  const status = !recognized || incomplete ? "inconclusive" : passed ? "passed" : "violations_found";
  const warnings: string[] = [];
  if (!recognized || incomplete)
    warnings.push(
      "Native ERC returned an unrecognized or incomplete result; some violation details could not be decoded."
    );
  else if (!detailsAvailable && !passed)
    warnings.push(
      "Native ERC reports violations but did not provide their details; error and warning counts are unknown."
    );
  return {
    passed,
    status,
    violationsCount: violations.length,
    errorsCount: errors.length,
    warningsCount: warningViolations.length,
    violations,
    errors,
    warningViolations,
    detailsAvailable,
    countsKnown: !incomplete && (detailsAvailable || passed),
    warnings
  };
}
