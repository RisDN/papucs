import { describe, expect, test } from "vitest";
import {
  createDiffMatchers,
  diffSettingsSchema,
  resolveDiffSettings,
} from "./diff-settings";

describe("diff settings", () => {
  test("defaults to source files and every finding category", () => {
    expect(resolveDiffSettings()).toEqual({
      include_runtime: [],
      exclude: [],
      changes: ["files", "keys", "values", "types"],
    });
    expect(diffSettingsSchema.parse({ changes: [] }).changes).toEqual([]);
  });

  test("matches relative paths consistently across platforms", () => {
    const matcher = createDiffMatchers(
      diffSettingsSchema.parse({
        include_runtime: ["plugins/example-*/**"],
        exclude: ["**/userdata.yml", "plugins/example-cache/**"],
      }),
    );
    expect(matcher.includeRuntime("plugins/example-travel/config.yml")).toBe(
      true,
    );
    expect(
      matcher.includeRuntime(
        "plugins/example-travel/translation/en/messages.yml",
      ),
    ).toBe(true);
    expect(
      matcher.includeRuntime("plugins/example-travel/.private/config.yml"),
    ).toBe(true);
    expect(matcher.includeRuntime("plugins/other/config.yml")).toBe(false);
    expect(matcher.includeRuntime("plugins/Example-travel/config.yml")).toBe(
      false,
    );
    expect(matcher.exclude("plugins/example-travel/userdata.yml")).toBe(true);
    expect(matcher.exclude("plugins/example-cache/config.yml")).toBe(true);
  });

  test.each([
    "",
    "/etc/**",
    "C:/data/**",
    "../**",
    "plugins/../**",
    "!plugins/**",
    "plugins\\**",
    "[abc",
    "{abc",
    "x\0y",
    "plugins/{one/path,two/path}/**",
    "plugins/@(one/path|two/path)/**",
  ])("rejects invalid path glob %j", (pattern) => {
    expect(
      diffSettingsSchema.safeParse({ include_runtime: [pattern] }).success,
    ).toBe(false);
  });

  test("rejects unsupported categories and misspelled settings", () => {
    expect(
      diffSettingsSchema.safeParse({ changes: ["comments"] }).success,
    ).toBe(false);
    expect(diffSettingsSchema.safeParse({ includes: ["**"] }).success).toBe(
      false,
    );
  });
});
