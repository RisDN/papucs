import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { readLayerMeta, readServerConfig } from "./config";
import { PapucsError } from "./errors";
import { listFilesRecursive, sha256File, toPosix } from "./fs";
import { validateIdentifier } from "./naming";
import type {
  ProjectContext,
  Reporter,
  ServerConfig,
  SourceFile,
  SourceManifest,
} from "./types";

export interface LayerConfigEntry {
  name: string;
  skipBuild: boolean;
}

export function parseLayerConfigEntry(value: string): LayerConfigEntry {
  const [rawName, ...args] = value.trim().split(/\s+/);
  const name = validateIdentifier(rawName ?? "", "Layer name");
  const unsupported = args.filter((arg) => arg !== "--skip-build");
  if (unsupported.length > 0) {
    throw new PapucsError(
      `Unsupported layer arguments for '${name}': ${unsupported.join(", ")}.`,
    );
  }
  return { name, skipBuild: args.includes("--skip-build") };
}

export function serverConfigPath(
  context: ProjectContext,
  serverType: string,
): string {
  const safeType = validateIdentifier(serverType, "Server type");
  return path.join(context.serversDir, safeType, `${safeType}.yml`);
}

export async function loadServerConfig(
  context: ProjectContext,
  serverType: string,
): Promise<ServerConfig> {
  const filePath = serverConfigPath(context, serverType);
  if (!existsSync(filePath)) {
    throw new PapucsError(`Server configuration not found: ${filePath}`);
  }
  return await readServerConfig(filePath);
}

export async function listServerTypes(
  context: ProjectContext,
): Promise<string[]> {
  if (!existsSync(context.serversDir)) {
    throw new PapucsError(`Servers directory not found: ${context.serversDir}`);
  }
  const entries = await readdir(context.serversDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith("_") &&
        existsSync(serverConfigPath(context, entry.name)),
    )
    .map((entry) => entry.name)
    .sort();
}

export async function listActionsBuildServerTypes(
  context: ProjectContext,
): Promise<string[]> {
  const result: string[] = [];
  for (const serverType of await listServerTypes(context)) {
    if ((await loadServerConfig(context, serverType)).actions_build === true) {
      result.push(serverType);
    }
  }
  return result;
}

export async function collectSourceManifest(
  context: ProjectContext,
  serverType: string,
  options: {
    skipBuildLayers?: boolean;
    includeFile?: (relativePath: string) => boolean;
    includeDirectory?: (relativePath: string) => boolean;
    onSymbolicLink?: (relativePath: string, absolutePath: string) => void;
    onReadError?: (
      relativePath: string,
      absolutePath: string,
      error: unknown,
    ) => void;
  } = {},
): Promise<SourceManifest> {
  const rejectLinkedMetadata = async (
    root: string,
    absolutePath: string,
  ): Promise<void> => {
    if (!options.onSymbolicLink) return;
    let current = root;
    for (const segment of path.relative(root, absolutePath).split(path.sep)) {
      current = path.join(current, segment);
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          throw new PapucsError(
            "Symbolic links in source metadata paths are not supported during configuration comparison.",
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
    }
  };
  await rejectLinkedMetadata(
    context.serversDir,
    serverConfigPath(context, serverType),
  );
  const config = await loadServerConfig(context, serverType);
  const files = new Map<string, SourceFile>();
  const overrides: SourceManifest["overrides"] = [];
  const activeLayers: string[] = [];
  const display = (absolutePath: string): string =>
    toPosix(path.relative(context.root, absolutePath));
  // Directories whose own plugins/<name> files would compete with a listed plugin.
  const appliedDirectories: string[] = [];
  const pluginOwners = new Map<string, string>();
  let pluginsDirChecked = false;

  const addPlugins = async (
    names: string[],
    declaredIn: string,
    source: string,
  ): Promise<void> => {
    if (names.length === 0) return;
    const declaration = display(declaredIn);
    const pluginsDir = context.pluginsDir;
    if (pluginsDir === undefined) {
      throw new PapucsError(
        `Plugin list in ${declaration} requires plugins.dir in papucs.yml.`,
      );
    }
    if (!pluginsDirChecked) {
      await rejectLinkedPluginsDir(context.root, pluginsDir);
      pluginsDirChecked = true;
    }
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) {
        throw new PapucsError(
          `Plugin file '${name}' is listed twice in ${declaration}.`,
        );
      }
      seen.add(name);
      const owner = pluginOwners.get(name);
      // A layer applied more than once declares the same plugins again.
      if (owner === declaration) continue;
      if (owner !== undefined) {
        throw new PapucsError(
          `Plugin file '${name}' is listed in both ${owner} and ${declaration}.`,
        );
      }
      pluginOwners.set(name, declaration);
      const absolutePath = path.join(pluginsDir, name);
      let info;
      try {
        info = await lstat(absolutePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new PapucsError(
          `Plugin file '${name}' listed in ${declaration} was not found in ${display(pluginsDir)}.`,
        );
      }
      if (!info.isFile()) {
        throw new PapucsError(
          `Plugin file '${name}' in ${display(pluginsDir)} must be a regular file.`,
        );
      }
      const relPath = `plugins/${name}`;
      if (options.includeFile?.(relPath) === false) continue;
      files.set(relPath, {
        absPath: absolutePath,
        relPath,
        hash: await sha256File(absolutePath),
        source,
      });
    }
  };

  const addDirectory = async (
    directory: string,
    source: string,
  ): Promise<void> => {
    const relative = (absolutePath: string): string =>
      toPosix(path.relative(directory, absolutePath));
    for (const absolutePath of await listFilesRecursive(directory, {
      includeDirectory: options.includeDirectory
        ? (absolutePath) => options.includeDirectory!(relative(absolutePath))
        : undefined,
      onSymbolicLink: options.onSymbolicLink
        ? (absolutePath) =>
            options.onSymbolicLink!(relative(absolutePath), absolutePath)
        : undefined,
      onReadError: options.onReadError
        ? (absolutePath, error) =>
            options.onReadError!(relative(absolutePath), absolutePath, error)
        : undefined,
    })) {
      const relPath = toPosix(path.relative(directory, absolutePath));
      if (
        relPath === "_layer.yml" ||
        options.includeFile?.(relPath) === false
      ) {
        continue;
      }
      const previous = files.get(relPath);
      let hash: string;
      try {
        hash = await sha256File(absolutePath);
      } catch (error) {
        if (!options.onReadError) throw error;
        options.onReadError(relPath, absolutePath, error);
        continue;
      }
      const entry: SourceFile = {
        absPath: absolutePath,
        relPath,
        hash,
        source,
      };
      if (previous) {
        overrides.push({ relPath, from: previous.source, to: source });
      }
      files.set(relPath, entry);
    }
  };

  const addLayer = async (rawLayer: string): Promise<void> => {
    const layer = parseLayerConfigEntry(rawLayer);
    if (options.skipBuildLayers && layer.skipBuild) {
      return;
    }
    if (activeLayers.includes(layer.name)) {
      throw new PapucsError(
        `Circular layer reference: ${[...activeLayers, layer.name].join(" -> ")}.`,
      );
    }
    const layerDir = path.join(context.layersDir, layer.name);
    if (
      options.onSymbolicLink &&
      existsSync(layerDir) &&
      (await lstat(layerDir)).isSymbolicLink()
    ) {
      options.onSymbolicLink("", layerDir);
      return;
    }
    const metadataPath = path.join(layerDir, "_layer.yml");
    await rejectLinkedMetadata(context.layersDir, metadataPath);
    if (!existsSync(metadataPath)) {
      throw new PapucsError(
        `Layer '${layer.name}' is missing mandatory metadata: ${metadataPath}`,
      );
    }
    const metadata = await readLayerMeta(metadataPath);
    if (metadata.name !== layer.name) {
      throw new PapucsError(
        `Layer metadata name must equal folder name '${layer.name}': ${metadataPath}`,
      );
    }
    // Track only the current branch: shared layers must retain list-order precedence.
    activeLayers.push(layer.name);
    try {
      for (const childLayer of metadata.layers ?? []) {
        await addLayer(childLayer);
      }
      await addDirectory(layerDir, `layer:${layer.name}`);
      appliedDirectories.push(layerDir);
      await addPlugins(
        metadata.plugins ?? [],
        metadataPath,
        `plugins:layer:${layer.name}`,
      );
    } finally {
      activeLayers.pop();
    }
  };

  for (const rawLayer of config.layers ?? []) {
    await addLayer(rawLayer);
  }

  const dataDir = path.join(context.serversDir, serverType, "data");
  await addDirectory(dataDir, `data:${serverType}`);
  appliedDirectories.push(dataDir);
  await addPlugins(
    config.plugins ?? [],
    serverConfigPath(context, serverType),
    `plugins:server:${serverType}`,
  );

  // Checked on disk so source filters cannot hide a second source for one target.
  for (const [name, declaration] of pluginOwners) {
    for (const directory of appliedDirectories) {
      const physical = path.join(directory, "plugins", name);
      if (await pathExists(physical)) {
        throw new PapucsError(
          `Plugin file '${name}' listed in ${declaration} conflicts with ${display(physical)}.`,
        );
      }
    }
  }

  return { config, files, overrides };
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await lstat(absolutePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function rejectLinkedPluginsDir(
  root: string,
  pluginsDir: string,
): Promise<void> {
  let current = root;
  for (const segment of path.relative(root, pluginsDir).split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      if (!(await lstat(current)).isSymbolicLink()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new PapucsError("plugins.dir must not contain a symbolic link.");
  }
}

export interface ManifestReport {
  serverType: string;
  files: Array<{ path: string; source: string; sha256: string }>;
}

export async function describeSourceManifest(
  context: ProjectContext,
  serverTypeValue: string,
): Promise<ManifestReport> {
  const serverType = validateIdentifier(serverTypeValue, "Server type");
  const manifest = await collectSourceManifest(context, serverType);
  return {
    serverType,
    // Code-unit order keeps the report byte-stable across locales.
    files: [...manifest.files.values()]
      .sort((left, right) =>
        left.relPath < right.relPath
          ? -1
          : left.relPath > right.relPath
            ? 1
            : 0,
      )
      .map((file) => ({
        path: file.relPath,
        source: file.source,
        sha256: file.hash,
      })),
  };
}

export function reportOverrides(
  reporter: Reporter,
  overrides: SourceManifest["overrides"],
): void {
  if (overrides.length === 0) {
    return;
  }
  reporter.verbose("Overridden files (later source wins):");
  for (const override of overrides) {
    reporter.verbose(
      `- ${override.relPath}: ${override.from} -> ${override.to}`,
    );
  }
}
