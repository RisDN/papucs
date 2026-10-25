import { lstat, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import { resolveInstanceExact } from "../compose";
import { compareConfigValues, configFormat, parseConfig } from "../config-diff";
import { createDiffMatchers, resolveDiffSettings } from "../diff-settings";
import type { DiffIssue, DiffResult } from "../diff-types";
import {
  buildRuntimeTemplateContext,
  interpolateText,
  loadMergedEnv,
} from "../env";
import { PapucsError } from "../errors";
import { toPosix } from "../fs";
import { resolveGitMetadata } from "../git";
import { collectSourceManifest } from "../manifest";
import { loadStateReadOnly } from "../state";
import type { ProjectContext } from "../types";

function isWithin(relative: string, parent: string): boolean {
  return !parent || relative === parent || relative.startsWith(`${parent}/`);
}

function createDirectoryMatcher(
  patterns: string[],
): (relative: string) => boolean {
  const options = { windows: false, dot: true, nonegate: true };
  const compiled = patterns.map((pattern) => {
    const scanned = picomatch.scan(pattern, { parts: true });
    const parts = scanned.parts?.length ? scanned.parts : [pattern];
    return parts.map((part) => ({ part, matches: picomatch(part, options) }));
  });
  return (relative) => {
    const segments = relative.split("/");
    return compiled.some((pattern) => {
      for (let index = 0; index < segments.length; index++) {
        const token = pattern[index];
        if (!token) return false;
        // A globstar can consume any remaining directories.
        if (token.part === "**") return true;
        if (!token.matches(segments[index]!)) return false;
      }
      // A directory must leave at least one pattern segment for a child file.
      return segments.length < pattern.length;
    });
  };
}

function insideDirectory(absolutePath: string, directory: string): boolean {
  const relative = path.relative(directory, absolutePath);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function linkedAncestor(
  absolutePath: string,
  anchor: string,
): Promise<boolean> {
  const absolute = path.resolve(absolutePath);
  let current = path.resolve(anchor);
  if (!insideDirectory(absolute, current)) {
    throw new PapucsError(
      "The selected configuration path escapes its comparison root.",
    );
  }
  // Host aliases above the selected project or external runtime are outside
  // the comparison scope. The anchor itself and every descendant remain checked.
  if ((await lstat(current)).isSymbolicLink()) return true;
  for (const component of path.relative(current, absolute).split(path.sep)) {
    if (!component) continue;
    current = path.join(current, component);
    if ((await lstat(current)).isSymbolicLink()) return true;
  }
  return false;
}

async function readStableFile(
  absolutePath: string,
  relativePath: string,
  side: DiffIssue["side"],
  anchor: string,
  report: (issue: DiffIssue) => void,
): Promise<string | undefined> {
  try {
    if (await linkedAncestor(absolutePath, anchor)) {
      report({
        file: relativePath,
        side,
        code: "unsupported-link",
        message:
          "Symbolic links are not followed during configuration comparison.",
      });
      return undefined;
    }
    const before = await lstat(absolutePath, { bigint: true });
    if (!before.isFile()) {
      report({
        file: relativePath,
        side,
        code: "read-error",
        message: "The selected configuration path is not a regular file.",
      });
      return undefined;
    }
    const content = await readFile(absolutePath, "utf8");
    const after = await lstat(absolutePath, { bigint: true });
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      report({
        file: relativePath,
        side,
        code: "changed-during-read",
        message:
          "The configuration file changed while it was being read. Run the comparison again.",
      });
      return undefined;
    }
    return content;
  } catch {
    report({
      file: relativePath,
      side,
      code: "read-error",
      message: "The selected configuration file could not be read reliably.",
    });
    return undefined;
  }
}

export async function commandDiff(
  context: ProjectContext,
  target: string,
  options: { runtimeDir?: string } = {},
): Promise<DiffResult> {
  const state = await loadStateReadOnly(context);
  const instance = resolveInstanceExact(state, target);
  const runtimeDir =
    options.runtimeDir === undefined
      ? path.resolve(context.runtimeRoot, instance.runtimeDataDir)
      : path.resolve(context.root, options.runtimeDir);
  const runtimeAnchor =
    options.runtimeDir !== undefined &&
    !insideDirectory(runtimeDir, context.root)
      ? runtimeDir
      : context.root;
  const result: DiffResult = {
    instanceId: instance.id,
    serverType: instance.serverType,
    runtimeDir,
    baseline: "current-sources",
    filesChecked: 0,
    hasDifferences: false,
    findings: [],
    errors: [],
  };
  const issueKeys = new Set<string>();
  const report = (issue: DiffIssue): void => {
    const key = JSON.stringify([issue.file, issue.side, issue.code]);
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    result.errors.push(issue);
  };
  try {
    if (await linkedAncestor(runtimeDir, runtimeAnchor)) {
      report({
        file: ".",
        side: "runtime",
        code: "unsupported-link",
        message:
          "The selected runtime directory contains a symbolic link in its path.",
      });
      return result;
    }
    if (!(await lstat(runtimeDir)).isDirectory()) {
      throw new PapucsError("The selected runtime path is not a directory.");
    }
  } catch (error) {
    if (error instanceof PapucsError) throw error;
    throw new PapucsError(
      "The selected runtime directory does not exist or cannot be read.",
    );
  }

  const settings = resolveDiffSettings(context.config.diff);
  const matchers = createDiffMatchers(settings);
  const selectedChanges = new Set(settings.changes);
  const blockedSource = new Set<string>();
  const blockedRuntime = new Set<string>();
  const sourceLinks = new Map<string, string>();
  const supported = (relative: string): boolean =>
    configFormat(relative) !== undefined && !matchers.exclude(relative);
  for (const sourceRoot of [context.layersDir, context.serversDir]) {
    let linked = false;
    try {
      linked = await linkedAncestor(sourceRoot, context.root);
    } catch {
      // Manifest loading diagnoses a missing or unreadable source root.
    }
    if (linked) {
      report({
        file: ".",
        side: "source",
        code: "unsupported-link",
        message:
          "A configuration source directory contains a symbolic link in its path.",
      });
      return result;
    }
  }
  const manifest = await collectSourceManifest(context, instance.serverType, {
    includeFile: supported,
    includeDirectory: (relative) =>
      !matchers.exclude(relative) && !matchers.exclude(`${relative}/`),
    onSymbolicLink(relative, absolute) {
      if (matchers.exclude(relative) || matchers.exclude(`${relative}/`))
        return;
      sourceLinks.set(relative, absolute);
    },
    onReadError(relative) {
      if (matchers.exclude(relative) || matchers.exclude(`${relative}/`))
        return;
      blockedSource.add(relative);
      report({
        file: relative || ".",
        side: "source",
        code: "read-error",
        message: "The configuration source could not be inspected reliably.",
      });
    },
  });
  for (const [relative, absolute] of sourceLinks) {
    try {
      // Inspect target metadata only to distinguish unsupported file links from
      // directories that may contain configs. Never read or walk the target.
      const target = await stat(absolute);
      if (relative && target.isFile() && configFormat(relative) === undefined)
        continue;
    } catch {
      // A broken or inaccessible link has unknown contents and is not clean.
    }
    blockedSource.add(relative);
    report({
      file: relative || ".",
      side: "source",
      code: "unsupported-link",
      message: "Symbolic links are not followed in configuration sources.",
    });
  }
  const sourceDirectories = new Set<string>();
  for (const relative of manifest.files.keys()) {
    let directory = path.posix.dirname(relative);
    while (directory !== ".") {
      sourceDirectories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  const canDiscoverBelow = createDirectoryMatcher(settings.include_runtime);
  const shouldVisit = (relative: string): boolean =>
    sourceDirectories.has(relative) || canDiscoverBelow(relative);
  const runtimeFiles = new Set<string>();
  const scanRuntime = async (relativeRoot = ""): Promise<void> => {
    const absoluteRoot = path.join(runtimeDir, relativeRoot);
    let entries;
    try {
      if (await linkedAncestor(absoluteRoot, runtimeDir)) {
        blockedRuntime.add(relativeRoot);
        report({
          file: relativeRoot || ".",
          side: "runtime",
          code: "unsupported-link",
          message:
            "Symbolic links are not followed in runtime configuration paths.",
        });
        return;
      }
      entries = await readdir(absoluteRoot, { withFileTypes: true });
    } catch {
      blockedRuntime.add(relativeRoot);
      report({
        file: relativeRoot || ".",
        side: "runtime",
        code: "read-error",
        message:
          "The selected runtime directory could not be inspected reliably.",
      });
      return;
    }
    for (const entry of entries) {
      const relative = relativeRoot
        ? `${relativeRoot}/${entry.name}`
        : entry.name;
      if (matchers.exclude(relative) || matchers.exclude(`${relative}/`))
        continue;
      const selectedFile =
        supported(relative) &&
        (manifest.files.has(relative) || matchers.includeRuntime(relative));
      const selectedDirectory = shouldVisit(relative);
      if (entry.isSymbolicLink()) {
        if (selectedFile || selectedDirectory) {
          blockedRuntime.add(relative);
          report({
            file: relative,
            side: "runtime",
            code: "unsupported-link",
            message:
              "Symbolic links are not followed in runtime configuration paths.",
          });
        }
      } else if (entry.isDirectory()) {
        if (selectedDirectory) await scanRuntime(relative);
        if (manifest.files.has(relative)) {
          blockedRuntime.add(relative);
          report({
            file: relative,
            side: "runtime",
            code: "read-error",
            message:
              "A directory occupies the path of a source configuration file.",
          });
        }
      } else if (selectedFile) {
        runtimeFiles.add(relative);
      } else if (selectedDirectory && sourceDirectories.has(relative)) {
        blockedRuntime.add(relative);
        report({
          file: relative,
          side: "runtime",
          code: "read-error",
          message:
            "A non-directory path prevents reading source configuration counterparts.",
        });
      }
    }
  };
  await scanRuntime();

  const mergedEnv = await loadMergedEnv(
    context,
    instance.serverType,
    manifest.config,
  );
  const git = await resolveGitMetadata(context);
  const variables = buildRuntimeTemplateContext({
    serverType: instance.serverType,
    instanceId: instance.id,
    index: instance.index,
    instanceName: instance.serverName,
    portBase: manifest.config.papucs_port_base,
    mergedEnv: { ...mergedEnv, REF_TAG: git.ref, SHA_TAG: git.sha },
  });
  const replaceableExtensions = new Set(
    context.config.replaceable_text_extensions.map((extension) =>
      extension.toLowerCase(),
    ),
  );
  const candidates = [
    ...new Set([...manifest.files.keys(), ...runtimeFiles]),
  ].sort();
  for (const relative of candidates) {
    if (
      [...blockedSource].some((blocked) => isWithin(relative, blocked)) ||
      [...blockedRuntime].some((blocked) => isWithin(relative, blocked))
    )
      continue;
    result.filesChecked++;
    const source = manifest.files.get(relative);
    const runtimeExists = runtimeFiles.has(relative);
    const provenance = source
      ? {
          path: toPosix(path.relative(context.root, source.absPath)),
          origin: source.source,
        }
      : undefined;
    const sourceText = source
      ? await readStableFile(
          source.absPath,
          relative,
          "source",
          context.root,
          report,
        )
      : undefined;
    const runtimeText = runtimeExists
      ? await readStableFile(
          path.join(runtimeDir, relative),
          relative,
          "runtime",
          runtimeDir,
          report,
        )
      : undefined;
    if (
      (source && sourceText === undefined) ||
      (runtimeExists && runtimeText === undefined)
    )
      continue;
    const format = configFormat(relative)!;
    let sourceValue: ReturnType<typeof parseConfig> | undefined;
    let runtimeValue: ReturnType<typeof parseConfig> | undefined;
    if (sourceText !== undefined) {
      try {
        const rendered = replaceableExtensions.has(
          path.extname(relative).toLowerCase(),
        )
          ? interpolateText(sourceText, variables)
          : sourceText;
        sourceValue = parseConfig(format, rendered);
      } catch {
        report({
          file: relative,
          side: "source",
          code: "parse-error",
          message: "The source configuration could not be parsed.",
        });
      }
    }
    if (runtimeText !== undefined) {
      try {
        runtimeValue = parseConfig(format, runtimeText);
      } catch {
        report({
          file: relative,
          side: "runtime",
          code: "parse-error",
          message: "The runtime configuration could not be parsed.",
        });
      }
    }
    if (!source || !runtimeExists) {
      if (selectedChanges.has("files")) {
        result.findings.push({
          file: relative,
          category: "files",
          kind: source ? "missing-in-runtime" : "missing-in-source",
          ...(provenance ? { source: provenance } : {}),
        });
      }
      continue;
    }
    if (sourceValue === undefined || runtimeValue === undefined) continue;
    for (const difference of compareConfigValues(sourceValue, runtimeValue)) {
      if (selectedChanges.has(difference.category)) {
        result.findings.push({
          file: relative,
          ...difference,
          source: provenance,
        });
      }
    }
  }
  result.findings.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      (left.pointer ?? "").localeCompare(right.pointer ?? "") ||
      left.kind.localeCompare(right.kind),
  );
  result.errors.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.side.localeCompare(right.side) ||
      left.code.localeCompare(right.code),
  );
  result.hasDifferences = result.findings.length > 0;
  return result;
}

export function formatDiff(result: DiffResult): string[] {
  const lines = [
    `Instance: ${result.instanceId}; baseline: current sources`,
    `Runtime directory: ${result.runtimeDir}`,
    `Checked ${result.filesChecked} configuration file(s); ${result.findings.length} difference(s); ${result.errors.length} error(s).`,
  ];
  for (const finding of result.findings) {
    const pointer =
      finding.pointer === undefined ? "" : ` ${finding.pointer || "/"}`;
    const source = finding.source
      ? ` [${finding.source.origin}: ${finding.source.path}]`
      : "";
    lines.push(`${finding.kind}: ${finding.file}${pointer}${source}`);
  }
  for (const issue of result.errors) {
    lines.push(
      `ERROR ${issue.code}: ${issue.side} ${issue.file}: ${issue.message}`,
    );
  }
  return lines;
}
