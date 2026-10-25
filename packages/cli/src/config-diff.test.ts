import { describe, expect, test } from "vitest";
import { compareConfigValues, configFormat, parseConfig } from "./config-diff";
import type { ConfigFormat } from "./config-diff";

function diff(format: ConfigFormat, source: string, runtime: string) {
  return compareConfigValues(
    parseConfig(format, source),
    parseConfig(format, runtime),
  );
}

describe("configuration formats", () => {
  test.each([
    ["plugins/example-travel/config.yml", "yaml"],
    ["config.YAML", "yaml"],
    ["config.json", "json"],
    ["config.toml", "toml"],
    ["server.properties", "properties"],
    ["data.db", undefined],
    ["plugin.jar", undefined],
    ["config", undefined],
  ])("detects %s", (file, expected) => {
    expect(configFormat(file!)).toBe(expected);
  });

  test.each<ConfigFormat>(["yaml", "json", "toml", "properties"])(
    "%s compares decoded values and ignores map order and presentation",
    (format) => {
      const fixtures: Record<ConfigFormat, [string, string]> = {
        yaml: [
          "message: 'Hello'\ncount: 2\n",
          '# comment\ncount: 2\nmessage: "Hello"\n',
        ],
        json: [
          '{"message":"Hello","count":2}',
          '{ "count": 2.0, "message": "\\u0048ello" }',
        ],
        toml: [
          "message = 'Hello'\ncount = 2\n",
          '# comment\ncount = 2\nmessage = "Hello"\n',
        ],
        properties: [
          "message=Hello\ncount=2\n",
          "! comment\ncount : 2\nmessage : \\u0048ello\n",
        ],
      };
      expect(diff(format, ...fixtures[format])).toEqual([]);
    },
  );
});

describe("semantic differences", () => {
  test("reports missing nested keys in both directions and keeps null distinct from absence", () => {
    expect(
      diff("yaml", "messages:\n  old: null\n", "messages:\n  added: null\n"),
    ).toEqual([
      {
        category: "keys",
        kind: "key-missing-in-source",
        pointer: "/messages/added",
      },
      {
        category: "keys",
        kind: "key-missing-in-runtime",
        pointer: "/messages/old",
      },
    ]);
  });

  test("reports an absent subtree once", () => {
    expect(
      diff("json", "{}", '{"messages":{"title":"Hello","body":"Text"}}'),
    ).toEqual([
      { category: "keys", kind: "key-missing-in-source", pointer: "/messages" },
    ]);
  });

  test("escapes JSON Pointer keys without interpreting dots", () => {
    expect(diff("json", "{}", '{"a.b":{"~/":"text"}}')).toEqual([
      { category: "keys", kind: "key-missing-in-source", pointer: "/a.b" },
    ]);
    expect(diff("json", '{"a.b":{}}', '{"a.b":{"~/":"text"}}')).toEqual([
      { category: "keys", kind: "key-missing-in-source", pointer: "/a.b/~0~1" },
    ]);
  });

  test("preserves scalar types and whitespace", () => {
    expect(
      diff(
        "yaml",
        'enabled: true\ntext: "Hi "\n',
        'enabled: "true"\ntext: "Hi"\n',
      ),
    ).toEqual([
      { category: "types", kind: "type-changed", pointer: "/enabled" },
      { category: "values", kind: "value-changed", pointer: "/text" },
    ]);
    expect(diff("yaml", "value: 1\n", "value: 1.0\n")).toEqual([
      { category: "types", kind: "type-changed", pointer: "/value" },
    ]);
  });

  test("reports list order, length and nested changes once per list", () => {
    for (const changed of [
      "[2,1]",
      "[1,2,3]",
      '[{"extra":true},2]',
      '["1",2]',
    ]) {
      expect(diff("json", '{"items":[1,2]}', `{"items":${changed}}`)).toEqual([
        { category: "values", kind: "value-changed", pointer: "/items" },
      ]);
    }
    expect(diff("json", '[{"a":1,"b":2}]', '[{"b":2,"a":1}]')).toEqual([]);
  });

  test("uses an empty pointer for a root change", () => {
    expect(diff("json", "null", "[]")).toEqual([
      { category: "types", kind: "type-changed", pointer: "" },
    ]);
  });

  test.each<ConfigFormat>(["yaml", "json", "toml"])(
    "%s does not round adjacent large integers into equality",
    (format) => {
      const document = (value: string) =>
        format === "json"
          ? `{"value":${value}}`
          : `value${format === "toml" ? " = " : ": "}${value}\n`;
      expect(
        diff(
          format,
          document("9223372036854775807"),
          document("9223372036854775808"),
        ),
      ).toEqual([
        { category: "values", kind: "value-changed", pointer: "/value" },
      ]);
    },
  );
});

describe("YAML", () => {
  test("resolves bounded noncyclic aliases", () => {
    expect(
      diff(
        "yaml",
        "original: &item {text: Hello}\ncopy: *item\n",
        "original: {text: Hello}\ncopy: {text: Hello}\n",
      ),
    ).toEqual([]);
  });

  test("uses YAML 1.2 and preserves meaningful quote differences", () => {
    expect(diff("yaml", "value: yes\n", 'value: "yes"\n')).toEqual([]);
    expect(diff("yaml", "value: 'a\\nb'\n", 'value: "a\\nb"\n')).toEqual([
      { category: "values", kind: "value-changed", pointer: "/value" },
    ]);
    expect(diff("yaml", "value: 1e1000\n", "value: 2e1000\n")).toHaveLength(1);
  });

  test.each([
    "value: one\nvalue: two\n",
    "value: !custom token\n",
    "value: !!timestamp 2020-01-01\n",
    "one: 1\n---\ntwo: 2\n",
    "true: value\n",
    "? [one, two]\n: value\n",
    "%YAML 1.1\n---\nvalue: yes\n",
    "value: *missing\n",
    "value: &cycle {again: *cycle}\n",
    "value: &item text\nitems: [" + Array(101).fill("*item").join(",") + "]\n",
  ])("rejects an unsupported or ambiguous document", (text) => {
    expect(() => parseConfig("yaml", text)).toThrow(
      "Invalid or unsupported YAML configuration.",
    );
  });
});

describe("JSON", () => {
  test("compares exact decimal tokens without changing numeric meaning", () => {
    expect(
      diff("json", '{"value":100000000000000000000}', '{"value":1e20}'),
    ).toEqual([]);
    expect(
      diff(
        "json",
        '{"value":9007199254740992.0}',
        '{"value":9007199254740993.0}',
      ),
    ).toHaveLength(1);
    expect(diff("json", '{"value":1e400}', '{"value":2e400}')).toHaveLength(1);
    expect(diff("json", '{"value":1.23000}', '{"value":123e-2}')).toEqual([]);
    expect(diff("json", '{"value":-0}', '{"value":-0.0}')).toEqual([]);
  });

  test.each([
    '{"value":1,"value":2}',
    '{"value":1,"\\u0076alue":2}',
    '{"value":1,}',
    "{value: 1}",
    '{"value":NaN}',
    '{"value":01}',
    '// comment\n{"value":1}',
  ])("rejects non-JSON or duplicate keys", (text) => {
    expect(() => parseConfig("json", text)).toThrow(
      "Invalid or unsupported JSON configuration.",
    );
  });
});

describe("TOML", () => {
  test("keeps integers distinct from floats and handles special floats", () => {
    expect(diff("toml", "value = 1\n", "value = 1.0\n")).toEqual([
      { category: "types", kind: "type-changed", pointer: "/value" },
    ]);
    expect(diff("toml", "value = nan\n", "value = nan\n")).toEqual([]);
    expect(diff("toml", "value = inf\n", "value = -inf\n")).toHaveLength(1);
  });

  test("preserves nanosecond precision and normalizes equivalent instants", () => {
    expect(
      diff(
        "toml",
        "value = 2020-01-01T12:00:00.123456789Z\n",
        "value = 2020-01-01T13:00:00.123456789+01:00\n",
      ),
    ).toEqual([]);
    expect(
      diff(
        "toml",
        "value = 12:00:00.123456788\n",
        "value = 12:00:00.123456789\n",
      ),
    ).toHaveLength(1);
    expect(
      diff(
        "toml",
        "value = 2020-01-01T12:00:00.123456788\n",
        "value = 2020-01-01T12:00:00.123456789\n",
      ),
    ).toHaveLength(1);
    expect(
      diff("toml", "value = 2020-01-01\n", "value = 2020-01-01T00:00:00\n"),
    ).toEqual([{ category: "types", kind: "type-changed", pointer: "/value" }]);
  });

  test.each([
    "value = 1\nvalue = 2\n",
    'value = "\\q"\n',
    "value = 2020-02-30\n",
    "value = 12:00:00.1234567891\n",
  ])(
    "rejects duplicates, invalid escapes and unrepresentable dates",
    (text) => {
      expect(() => parseConfig("toml", text)).toThrow(
        "Invalid or unsupported TOML configuration.",
      );
    },
  );
});

describe("Java properties", () => {
  test("decodes Unicode, escapes, continuations and separators", () => {
    expect(
      diff(
        "properties",
        "message=Hello\\\n  world\npath\\:key=\\u00e9\\q\n",
        "path\\:key : éq\nmessage Helloworld\n",
      ),
    ).toEqual([]);
  });

  test("uses last-wins duplicates and retains ordinary string content", () => {
    expect(diff("properties", "count=1\ncount=2\n", "count=2\n")).toEqual([]);
    expect(
      diff("properties", "value='Hello'\n", 'value="Hello"\n'),
    ).toHaveLength(1);
    expect(
      diff("properties", "value=Hello # text\n", "value=Hello\n"),
    ).toHaveLength(1);
    expect(diff("properties", "value=01\n", "value=1\n")).toHaveLength(1);
  });

  test("preserves prototype-like keys in the comparison map", () => {
    expect(
      diff(
        "properties",
        "__proto__=one\nconstructor=two\n",
        "__proto__=changed\nconstructor=two\n",
      ),
    ).toEqual([
      { category: "values", kind: "value-changed", pointer: "/__proto__" },
    ]);
  });
});

describe("safe parse errors", () => {
  test.each<[ConfigFormat, string]>([
    ["yaml", 'password: "private-canary\\q"'],
    ["json", '{"password":"private-canary",}'],
    ["toml", 'password = "private-canary\\q"'],
    ["properties", "password=private-canary\\u00XX"],
  ])("%s errors never expose source snippets or values", (format, text) => {
    try {
      parseConfig(format, text);
      expect.fail("Expected parsing to fail.");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `Invalid or unsupported ${format.toUpperCase()} configuration.`,
      );
      expect((error as Error).stack).not.toContain("private-canary");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
