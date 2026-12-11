import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { resolveProjectContext } from "./context";
import { collectSourceManifest } from "./manifest";
import type { ProjectContext, SourceManifest, SyncCache } from "./types";
import {
  applySync,
  hasPendingSync,
  replaceRuntimeDataFromManifest,
} from "./sync";

describe("incremental sync", () => {
  test("updates, deletes, interpolates, and preserves configured paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "papucs-sync-"));
    const source = path.join(root, "source");
    const runtime = path.join(root, "runtime");
    await mkdir(path.join(runtime, "libraries"), { recursive: true });
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "config.yml"), "name=${NAME}\n");
    await writeFile(path.join(runtime, "old.yml"), "old\n");
    await writeFile(path.join(runtime, "libraries", "keep.jar"), "keep\n");
    const context = {
      config: {
        preserve_paths: ["libraries"],
        replaceable_text_extensions: [".yml"],
      },
    } as ProjectContext;
    const manifest: SourceManifest = {
      config: {} as SourceManifest["config"],
      overrides: [],
      files: new Map([
        [
          "config.yml",
          {
            absPath: path.join(source, "config.yml"),
            relPath: "config.yml",
            hash: "new",
            source: "layer:base",
          },
        ],
      ]),
    };
    const cache: SyncCache = {
      instanceId: "spawn-1",
      serverType: "spawn",
      updatedAt: "",
      files: {
        "old.yml": { hash: "old", source: "layer:base" },
        "libraries/keep.jar": { hash: "old", source: "runtime" },
      },
    };

    const result = await applySync(context, runtime, manifest, cache, {
      dryRun: false,
      replacementVariables: { NAME: "Papucs" },
    });
    expect(result.changed).toEqual(["config.yml"]);
    expect(result.deleted).toEqual(["old.yml"]);
    expect(await readFile(path.join(runtime, "config.yml"), "utf8")).toBe(
      "name=Papucs\n",
    );
    expect(
      await readFile(path.join(runtime, "libraries", "keep.jar"), "utf8"),
    ).toBe("keep\n");
  });

  test("restores a missing managed file even when its cached hash matches", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "papucs-sync-"));
    const source = path.join(root, "source.yml");
    const runtime = path.join(root, "runtime");
    await writeFile(source, "managed\n");
    const context = {
      config: {
        preserve_paths: [] as string[],
        replaceable_text_extensions: [".yml"],
      },
    } as ProjectContext;
    const manifest: SourceManifest = {
      config: {} as SourceManifest["config"],
      overrides: [],
      files: new Map([
        [
          "source.yml",
          {
            absPath: source,
            relPath: "source.yml",
            hash: "same",
            source: "layer:base",
          },
        ],
      ]),
    };

    const result = await applySync(
      context,
      runtime,
      manifest,
      {
        instanceId: "spawn-1",
        serverType: "spawn",
        updatedAt: "",
        files: {
          "source.yml": { hash: "same", source: "layer:base" },
        },
      },
      { dryRun: false, replacementVariables: {} },
    );

    expect(result.changed).toEqual(["source.yml"]);
    expect(await readFile(path.join(runtime, "source.yml"), "utf8")).toBe(
      "managed\n",
    );
  });

  test("replaces managed data without moving preserved directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "papucs-sync-"));
    const source = path.join(root, "source.yml");
    const runtime = path.join(root, "runtime");
    await mkdir(path.join(runtime, "libraries"), { recursive: true });
    await writeFile(source, "name=${NAME}\n");
    await writeFile(path.join(runtime, "obsolete.yml"), "remove\n");
    await writeFile(path.join(runtime, "libraries", "keep.jar"), "keep\n");
    const context = {
      config: {
        preserve_paths: ["libraries"],
        replaceable_text_extensions: [".yml"],
      },
    } as ProjectContext;
    const manifest: SourceManifest = {
      config: {} as SourceManifest["config"],
      overrides: [],
      files: new Map([
        [
          "source.yml",
          {
            absPath: source,
            relPath: "source.yml",
            hash: "new",
            source: "layer:base",
          },
        ],
      ]),
    };

    await replaceRuntimeDataFromManifest(context, runtime, manifest, {
      replacementVariables: { NAME: "Papucs" },
    });

    expect(existsSync(path.join(runtime, "obsolete.yml"))).toBe(false);
    expect(await readFile(path.join(runtime, "source.yml"), "utf8")).toBe(
      "name=Papucs\n",
    );
    expect(
      await readFile(path.join(runtime, "libraries", "keep.jar"), "utf8"),
    ).toBe("keep\n");
  });

  test("copies, updates and removes listed plugin files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "papucs-sync-"));
    const files: Record<string, string> = {
      "papucs.yml": JSON.stringify({
        version: 1,
        project: "sync-test",
        runtime: { dir: ".runtime" },
        sources: { layers: "layers", servers: "servers" },
        compose: {
          file: "docker-compose.yml",
          shared_server_template: "servers/_template/server.yml",
        },
        build: {
          dockerfile_template: "Dockerfile.template",
          image: "example/%server_type%",
          tags: ["test"],
        },
        plugins: { dir: "jars" },
        replaceable_text_extensions: [".yml"],
      }),
      "jars/alpha.jar": "alpha 1\n",
      "jars/beta.jar": "beta\n",
      "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar, beta.jar]\n",
      "servers/spawn/spawn.yml": JSON.stringify({
        name: "spawn",
        image: "example/base",
        compose_service: "minecraft",
        instance_name: "test-spawn-%index%",
        papucs_port_base: 25565,
        layers: ["base"],
      }),
    };
    for (const [relative, contents] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await writeFile(path.join(root, relative), contents);
    }
    try {
      const context = await resolveProjectContext({ project: root });
      const runtime = path.join(root, "runtime");
      const cache: SyncCache = {
        instanceId: "spawn-1",
        serverType: "spawn",
        updatedAt: "",
        files: await replaceRuntimeDataFromManifest(
          context,
          runtime,
          await collectSourceManifest(context, "spawn"),
        ),
      };
      expect(
        await readFile(path.join(runtime, "plugins/beta.jar"), "utf8"),
      ).toBe("beta\n");

      await writeFile(path.join(root, "jars/alpha.jar"), "alpha 2\n");
      await writeFile(
        path.join(root, "layers/base/_layer.yml"),
        "name: base\nplugins: [alpha.jar]\n",
      );
      const manifest = await collectSourceManifest(context, "spawn");
      expect(hasPendingSync(context, manifest, cache)).toBe(true);
      const options = { replacementVariables: {} };
      const planned = await applySync(context, runtime, manifest, cache, {
        ...options,
        dryRun: true,
      });
      expect(planned).toEqual({
        changed: ["plugins/alpha.jar"],
        deleted: ["plugins/beta.jar"],
      });
      expect(
        await readFile(path.join(runtime, "plugins/alpha.jar"), "utf8"),
      ).toBe("alpha 1\n");
      expect(existsSync(path.join(runtime, "plugins/beta.jar"))).toBe(true);

      await expect(
        applySync(context, runtime, manifest, cache, {
          ...options,
          dryRun: false,
        }),
      ).resolves.toEqual(planned);
      expect(
        await readFile(path.join(runtime, "plugins/alpha.jar"), "utf8"),
      ).toBe("alpha 2\n");
      expect(existsSync(path.join(runtime, "plugins/beta.jar"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
