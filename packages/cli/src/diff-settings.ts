import picomatch from "picomatch";
import { z } from "zod";
import type { DiffSettings } from "./diff-types";

const globOptions = {
  windows: false,
  nocase: false,
  dot: true,
  nonegate: true,
  strictBrackets: true,
  debug: true,
};

function validPattern(value: string): boolean {
  if (
    value.startsWith("/") ||
    value.startsWith("!") ||
    /^[A-Za-z]:/.test(value) ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").includes("..")
  ) {
    return false;
  }
  try {
    picomatch(value, globOptions);
    // Each segment must be a complete glob so discovery can prune safely.
    for (const segment of value.split("/")) {
      if (segment) picomatch(segment, globOptions);
    }
    return true;
  } catch {
    return false;
  }
}

const patternSchema = z.string().trim().min(1).refine(validPattern, {
  message:
    "Expected a valid relative glob using '/' separators and complete glob segments; absolute paths, '..' and leading '!' are not allowed.",
});

export const diffSettingsSchema = z
  .object({
    include_runtime: z.array(patternSchema).default([]),
    exclude: z.array(patternSchema).default([]),
    changes: z
      .array(z.enum(["files", "keys", "values", "types"]))
      .default(["files", "keys", "values", "types"]),
  })
  .strict();

export function resolveDiffSettings(settings?: DiffSettings): DiffSettings {
  return diffSettingsSchema.parse(settings ?? {});
}

export function createDiffMatchers(settings: DiffSettings): {
  includeRuntime: (relative: string) => boolean;
  exclude: (relative: string) => boolean;
} {
  const matcher = (patterns: string[]): ((relative: string) => boolean) =>
    patterns.length === 0 ? () => false : picomatch(patterns, globOptions);
  return {
    includeRuntime: matcher(settings.include_runtime),
    exclude: matcher(settings.exclude),
  };
}
