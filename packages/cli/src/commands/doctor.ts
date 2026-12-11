import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readYamlObject } from "../config";
import { resolveServerComposeTemplatePath } from "../compose";
import { resolveServerRuntimeScriptPath } from "../context";
import { collectSourceManifest, listServerTypes } from "../manifest";
import { runCommand } from "../process";
import type { DoctorCheck, ProjectContext } from "../types";

function check(
  id: string,
  status: DoctorCheck["status"],
  message: string,
): DoctorCheck {
  return { id, status, message };
}

export async function commandDoctor(
  context: ProjectContext,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push(
    check(
      "node",
      major >= 22 ? "ok" : "error",
      `Node.js ${process.versions.node}${major >= 22 ? "" : " is unsupported; 22+ required"}.`,
    ),
  );
  checks.push(
    check(
      "config",
      "ok",
      `papucs.yml v${context.config.version}: ${context.config.project}.`,
    ),
  );

  for (const [id, filePath] of [
    ["compose", context.composeFilePath],
    ["server-template", context.sharedServerComposeTemplatePath],
    ["dockerfile-template", context.dockerfileTemplatePath],
  ] as const) {
    checks.push(
      check(
        id,
        existsSync(filePath) ? "ok" : "error",
        existsSync(filePath) ? `${id} found.` : `${id} missing: ${filePath}`,
      ),
    );
  }
  checks.push(
    check(
      "env",
      existsSync(context.envPath) ? "ok" : "warn",
      existsSync(context.envPath)
        ? ".env found."
        : ".env missing; copy .env.example or rerun initializer with --accept-eula.",
    ),
  );

  const docker = await runCommand("docker", ["--version"], {
    cwd: context.root,
  });
  checks.push(
    check(
      "docker-cli",
      docker.code === 0 ? "ok" : "error",
      docker.code === 0
        ? docker.stdout
        : `Docker CLI unavailable: ${docker.stderr}`,
    ),
  );
  if (docker.code === 0) {
    const compose = await runCommand("docker", ["compose", "version"], {
      cwd: context.root,
    });
    checks.push(
      check(
        "docker-compose",
        compose.code === 0 ? "ok" : "error",
        compose.code === 0
          ? compose.stdout
          : `Docker Compose unavailable: ${compose.stderr}`,
      ),
    );
    const daemon = await runCommand(
      "docker",
      ["info", "--format", "{{.ServerVersion}}"],
      { cwd: context.root },
    );
    checks.push(
      check(
        "docker-daemon",
        daemon.code === 0 ? "ok" : "error",
        daemon.code === 0
          ? `Docker daemon ${daemon.stdout}.`
          : `Docker daemon unavailable: ${daemon.stderr}`,
      ),
    );
  }

  let usesDefaultRuntimeScript = false;
  const checkedScripts = new Set<string>();
  try {
    await readYamlObject(context.composeFilePath);
    const serverTypes = await listServerTypes(context);
    const listedPlugins = new Set<string>();
    for (const serverType of serverTypes) {
      const manifest = await collectSourceManifest(context, serverType);
      for (const file of manifest.files.values()) {
        if (file.source.startsWith("plugins:")) {
          listedPlugins.add(path.basename(file.relPath));
        }
      }
      const composePath = resolveServerComposeTemplatePath(context, serverType);
      await readYamlObject(composePath);
      const customScript = manifest.config.build?.runtime_script !== undefined;
      const scriptCheckId = customScript
        ? `runtime-script:${serverType}`
        : "runtime-script";
      if (!checkedScripts.has(scriptCheckId)) {
        checkedScripts.add(scriptCheckId);
        try {
          resolveServerRuntimeScriptPath(context, manifest.config);
          checks.push(check(scriptCheckId, "ok", `${scriptCheckId} found.`));
          usesDefaultRuntimeScript ||= !customScript;
        } catch (error) {
          checks.push(
            check(
              scriptCheckId,
              "error",
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      }
    }
    if (context.pluginsDir !== undefined) {
      checks.push(await pluginFilesCheck(context.pluginsDir, listedPlugins));
    }
    checks.push(
      check(
        "project-sources",
        serverTypes.length > 0 ? "ok" : "error",
        `${serverTypes.length} server type(s) validated.`,
      ),
    );
  } catch (error) {
    checks.push(
      check(
        "project-sources",
        "error",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  if (usesDefaultRuntimeScript) {
    const script = await readFile(context.runtimeReplaceScriptPath, "utf8");
    checks.push(
      check(
        "runtime-perl-contract",
        script.includes("perl ") && script.includes('exec "$@"')
          ? "ok"
          : "error",
        "Runtime script requires a Linux image with sh, find, grep, and perl.",
      ),
    );
  }
  return checks;
}

async function pluginFilesCheck(
  pluginsDir: string,
  listed: Set<string>,
): Promise<DoctorCheck> {
  let names: string[];
  try {
    names = await readdir(pluginsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    names = [];
  }
  const unlisted = names.filter((name) => !listed.has(name)).sort();
  return unlisted.length === 0
    ? check("plugin-files", "ok", `${listed.size} plugin file(s) listed.`)
    : check(
        "plugin-files",
        "warn",
        `${unlisted.length} file(s) in plugins.dir are not listed by any server: ${unlisted.join(", ")}.`,
      );
}

export async function commandConfigValidate(
  context: ProjectContext,
): Promise<{ project: string; serverTypes: string[] }> {
  await readYamlObject(context.composeFilePath);
  const serverTypes = await listServerTypes(context);
  for (const serverType of serverTypes) {
    const manifest = await collectSourceManifest(context, serverType);
    if (manifest.config.build?.runtime_script !== undefined) {
      resolveServerRuntimeScriptPath(context, manifest.config);
    }
    await readYamlObject(resolveServerComposeTemplatePath(context, serverType));
  }
  return { project: context.config.project, serverTypes };
}

export function doctorHasErrors(checks: DoctorCheck[]): boolean {
  return checks.some((entry) => entry.status === "error");
}
