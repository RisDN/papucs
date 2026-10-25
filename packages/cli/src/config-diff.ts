import path from "node:path";
import { Temporal } from "@js-temporal/polyfill";
import { Properties } from "properties-file/parser";
import { parse as parseToml } from "smol-toml";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { SemanticDifference } from "./diff-types";

export type ConfigFormat = "yaml" | "json" | "toml" | "properties";

type ScalarKind =
  | "null"
  | "string"
  | "boolean"
  | "integer"
  | "float"
  | "number"
  | "date"
  | "time"
  | "local-datetime"
  | "offset-datetime";

export type ConfigValue =
  | { kind: "map"; entries: ReadonlyMap<string, ConfigValue> }
  | { kind: "list"; items: readonly ConfigValue[] }
  | { kind: ScalarKind; value: string | boolean | null };

const MAX_DEPTH = 128;
const MAX_NODES = 100_000;
const MAX_ALIASES = 100;
const YAML_TAG_PREFIX = "tag:yaml.org,2002:";
const SCALAR_TAGS = new Set(["null", "str", "bool", "int", "float"]);

export function configFormat(filePath: string): ConfigFormat | undefined {
  switch (path.extname(filePath).toLowerCase()) {
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".json":
      return "json";
    case ".toml":
      return "toml";
    case ".properties":
      return "properties";
    default:
      return undefined;
  }
}

// Keep decimal tokens exact: converting to Number can hide changed large values.
function decimalValue(token: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (!match || (!match[2] && !match[3])) {
    throw new Error("Unsupported number.");
  }
  let digits = `${match[2] ?? ""}${match[3] ?? ""}`.replace(/^0+/, "");
  if (!digits) {
    return match[1] === "-" ? "-0" : "0";
  }
  let exponent = BigInt(match[4] ?? "0") - BigInt(match[3]?.length ?? 0);
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
  if (trailing) {
    digits = digits.slice(0, -trailing);
    exponent += BigInt(trailing);
  }
  return `${match[1] === "-" ? "-" : ""}${digits}e${exponent}`;
}

function floatingValue(value: number): string {
  return Object.is(value, -0) ? "-0" : String(value);
}

function parseYamlOrJson(format: "yaml" | "json", text: string): ConfigValue {
  if (format === "json") {
    // This validates JSON grammar only. Values come from the lossless AST below.
    JSON.parse(text);
  }
  const document = parseDocument(text, {
    version: "1.2",
    schema: format === "json" ? "json" : "core",
    intAsBigInt: true,
    uniqueKeys: true,
    prettyErrors: false,
  });
  if (
    document.errors.length ||
    document.warnings.length ||
    document.directives.yaml.version !== "1.2"
  ) {
    throw new Error("Unsupported document.");
  }

  const active = new Set<object>();
  let nodes = 0;
  let aliases = 0;
  const visit = (node: unknown, depth: number): ConfigValue => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      throw new Error("Document limit exceeded.");
    }
    if (node === null) {
      return { kind: "null", value: null };
    }
    if (typeof node !== "object" || active.has(node)) {
      throw new Error("Unsupported document node.");
    }
    active.add(node);
    try {
      if (isAlias(node)) {
        if (++aliases > MAX_ALIASES) {
          throw new Error("Alias limit exceeded.");
        }
        return visit(node.resolve(document), depth + 1);
      }
      if (isMap(node)) {
        if (node.tag && node.tag !== `${YAML_TAG_PREFIX}map`) {
          throw new Error("Unsupported mapping tag.");
        }
        const entries = new Map<string, ConfigValue>();
        for (const pair of node.items) {
          const key = visit(pair.key, depth + 1);
          if (key.kind !== "string" || typeof key.value !== "string") {
            throw new Error("Unsupported mapping key.");
          }
          if (entries.has(key.value)) {
            throw new Error("Duplicate mapping key.");
          }
          entries.set(key.value, visit(pair.value, depth + 1));
        }
        return { kind: "map", entries };
      }
      if (isSeq(node)) {
        if (node.tag && node.tag !== `${YAML_TAG_PREFIX}seq`) {
          throw new Error("Unsupported sequence tag.");
        }
        return {
          kind: "list",
          items: node.items.map((item) => visit(item, depth + 1)),
        };
      }
      if (!isScalar(node)) {
        throw new Error("Unsupported scalar.");
      }
      if (
        node.tag &&
        (!node.tag.startsWith(YAML_TAG_PREFIX) ||
          !SCALAR_TAGS.has(node.tag.slice(YAML_TAG_PREFIX.length)))
      ) {
        throw new Error("Unsupported scalar tag.");
      }
      const value: unknown = node.value;
      if (value === null) {
        return { kind: "null", value: null };
      }
      if (typeof value === "string" || typeof value === "boolean") {
        return {
          kind: typeof value === "string" ? "string" : "boolean",
          value,
        };
      }
      if (typeof value === "bigint" || typeof value === "number") {
        if (format === "json") {
          return { kind: "number", value: decimalValue(node.source ?? "") };
        }
        return typeof value === "bigint"
          ? { kind: "integer", value: String(value) }
          : {
              kind: "float",
              value: /^[-+]?\.(?:inf|nan)$/i.test(node.source ?? "")
                ? floatingValue(value)
                : decimalValue(node.source ?? ""),
            };
      }
      throw new Error("Unsupported scalar value.");
    } finally {
      active.delete(node);
    }
  };
  return visit(document.contents, 0);
}

function parseTomlConfig(text: string): ConfigValue {
  const globals = globalThis as typeof globalThis & {
    Temporal?: typeof Temporal;
  };
  const temporal = (globals.Temporal ??= Temporal);
  const parsed = parseToml(text, {
    integersAsBigInt: true,
    useLegacyDate: false,
    maxDepth: MAX_DEPTH,
  });
  let nodes = 0;
  const visit = (value: unknown, depth: number): ConfigValue => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      throw new Error("Document limit exceeded.");
    }
    if (typeof value === "string" || typeof value === "boolean") {
      return { kind: typeof value === "string" ? "string" : "boolean", value };
    }
    if (typeof value === "bigint") {
      return { kind: "integer", value: String(value) };
    }
    if (typeof value === "number") {
      return { kind: "float", value: floatingValue(value) };
    }
    if (value instanceof temporal.ZonedDateTime) {
      return { kind: "offset-datetime", value: String(value.epochNanoseconds) };
    }
    if (value instanceof temporal.PlainDateTime) {
      return { kind: "local-datetime", value: value.toString() };
    }
    if (value instanceof temporal.PlainDate) {
      return { kind: "date", value: value.toString() };
    }
    if (value instanceof temporal.PlainTime) {
      return { kind: "time", value: value.toString() };
    }
    if (Array.isArray(value)) {
      return {
        kind: "list",
        items: value.map((item) => visit(item, depth + 1)),
      };
    }
    if (
      value &&
      typeof value === "object" &&
      (Object.getPrototypeOf(value) === null ||
        Object.getPrototypeOf(value) === Object.prototype)
    ) {
      return {
        kind: "map",
        entries: new Map(
          Object.entries(value).map(([key, child]) => [
            key,
            visit(child, depth + 1),
          ]),
        ),
      };
    }
    throw new Error("Unsupported TOML value.");
  };
  return visit(parsed, 0);
}

export function parseConfig(format: ConfigFormat, text: string): ConfigValue {
  try {
    switch (format) {
      case "yaml":
      case "json":
        return parseYamlOrJson(format, text);
      case "toml":
        return parseTomlConfig(text);
      case "properties": {
        const entries = new Map<string, ConfigValue>();
        for (const node of new Properties(text).nodes) {
          if (node.type === "property") {
            entries.set(node.key, { kind: "string", value: node.value });
          }
        }
        return { kind: "map", entries };
      }
    }
  } catch {
    // Parser diagnostics may quote credentials or whole source lines.
    throw new Error(
      `Invalid or unsupported ${format.toUpperCase()} configuration.`,
    );
  }
}

function equalValues(source: ConfigValue, runtime: ConfigValue): boolean {
  if (source.kind !== runtime.kind) {
    return false;
  }
  if (source.kind === "map" && runtime.kind === "map") {
    return (
      source.entries.size === runtime.entries.size &&
      [...source.entries].every(([key, value]) => {
        const other = runtime.entries.get(key);
        return other !== undefined && equalValues(value, other);
      })
    );
  }
  if (source.kind === "list" && runtime.kind === "list") {
    return (
      source.items.length === runtime.items.length &&
      source.items.every((value, index) =>
        equalValues(value, runtime.items[index]!),
      )
    );
  }
  return (
    "value" in source && "value" in runtime && source.value === runtime.value
  );
}

export function compareConfigValues(
  source: ConfigValue,
  runtime: ConfigValue,
): SemanticDifference[] {
  const differences: SemanticDifference[] = [];
  const compare = (
    left: ConfigValue,
    right: ConfigValue,
    pointer: string,
  ): void => {
    if (left.kind !== right.kind) {
      differences.push({ category: "types", kind: "type-changed", pointer });
      return;
    }
    if (left.kind === "map" && right.kind === "map") {
      const keys = [
        ...new Set([...left.entries.keys(), ...right.entries.keys()]),
      ].sort();
      for (const key of keys) {
        const childPointer = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        const before = left.entries.get(key);
        const after = right.entries.get(key);
        if (before === undefined || after === undefined) {
          differences.push({
            category: "keys",
            kind:
              before === undefined
                ? "key-missing-in-source"
                : "key-missing-in-runtime",
            pointer: childPointer,
          });
        } else {
          compare(before, after, childPointer);
        }
      }
    } else if (!equalValues(left, right)) {
      differences.push({ category: "values", kind: "value-changed", pointer });
    }
  };
  compare(source, runtime, "");
  return differences;
}
