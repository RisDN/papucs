export type DiffChange = "files" | "keys" | "values" | "types";

export interface DiffSettings {
  include_runtime: string[];
  exclude: string[];
  changes: DiffChange[];
}

export interface SemanticDifference {
  category: Exclude<DiffChange, "files">;
  kind:
    | "key-missing-in-source"
    | "key-missing-in-runtime"
    | "value-changed"
    | "type-changed";
  pointer: string;
}

export interface DiffFinding {
  file: string;
  category: DiffChange;
  kind: SemanticDifference["kind"] | "missing-in-source" | "missing-in-runtime";
  pointer?: string;
  source?: { path: string; origin: string };
}

export interface DiffIssue {
  file: string;
  side: "source" | "runtime";
  code:
    "read-error" | "parse-error" | "unsupported-link" | "changed-during-read";
  message: string;
}

export interface DiffResult {
  instanceId: string;
  serverType: string;
  runtimeDir: string;
  baseline: "current-sources";
  filesChecked: number;
  hasDifferences: boolean;
  findings: DiffFinding[];
  errors: DiffIssue[];
}
