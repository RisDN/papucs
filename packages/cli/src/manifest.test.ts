import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveProjectContext } from "./context";
import {
  collectSourceManifest,
  describeSourceManifest,
  parseLayerConfigEntry,
} from "./manifest";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function serverConfig(layers: string[]): string {
  return JSON.stringify({
    name: "spawn",
    image: "example/server",
    compose_service: "app",
    instance_name: "%project%-%server_type%-%index%",
    papucs_port_base: 25565,
    layers,
  });
}

const projectYaml = `version: 1
project: manifest-test
runtime: { dir: .runtime }
sources: { layers: layers, servers: servers }
compose:
  file: docker-compose.yml
  shared_server_template: servers/_template/minecraft-server-base.yml
build:
  dockerfile_template: Dockerfile.template
  image: example/%server_type%
  tags: ["%ref%"]
preserve_paths: []
replaceable_text_extensions: [.yml]
`;
const pluginProjectYaml = `${projectYaml}plugins: { dir: jars }\n`;

async function fixture(
  overrides: Record<string, string | null> = {},
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "papucs-manifest-"));
  directories.push(root);
  const files: Record<string, string | null> = {
    "papucs.yml": projectYaml,
    "layers/base/_layer.yml": "name: base\n",
    "layers/base/config.yml": "source: base\n",
    "layers/dev/_layer.yml": "name: dev\n",
    "layers/dev/config.yml": "source: dev\n",
    "servers/spawn/spawn.yml": serverConfig(["base", "dev --skip-build"]),
    "servers/spawn/data/config.yml": "source: server\n",
    ...overrides,
  };
  for (const [relative, content] of Object.entries(files)) {
    if (content === null) {
      continue;
    }
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return root;
}

describe("source manifest", () => {
  test("parses layer flags and rejects unsupported arguments", () => {
    expect(parseLayerConfigEntry("dev --skip-build")).toEqual({
      name: "dev",
      skipBuild: true,
    });
    expect(() => parseLayerConfigEntry("dev --unknown")).toThrow(
      "Unsupported layer arguments",
    );
  });

  test("merges layers and server data deterministically", async () => {
    const context = await resolveProjectContext({ project: await fixture() });
    const manifest = await collectSourceManifest(context, "spawn");
    expect(manifest.files.get("config.yml")?.source).toBe("data:spawn");
    expect(manifest.overrides).toHaveLength(2);
  });

  test("optional file filtering retains layer precedence and omits unrelated files", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "layers/base/plugins/example-binary.bin": "binary fixture",
        "layers/base/extra.yml": "enabled: true\n",
      }),
    });
    const manifest = await collectSourceManifest(context, "spawn", {
      includeFile: (relative) => relative.endsWith(".yml"),
    });
    expect([...manifest.files.keys()].sort()).toEqual([
      "config.yml",
      "extra.yml",
    ]);
    expect(manifest.files.get("config.yml")?.source).toBe("data:spawn");
    expect(manifest.overrides).toHaveLength(2);
  });

  test("omits skip-build layers only during build", async () => {
    const context = await resolveProjectContext({ project: await fixture() });
    const runtime = await collectSourceManifest(context, "spawn");
    const build = await collectSourceManifest(context, "spawn", {
      skipBuildLayers: true,
    });
    expect(runtime.overrides.some((entry) => entry.to === "layer:dev")).toBe(
      true,
    );
    expect(build.overrides.some((entry) => entry.to === "layer:dev")).toBe(
      false,
    );
  });

  test("merges nested layers depth-first, followed by the parent, siblings, and server data", async () => {
    const root = await fixture({
      "layers/base/_layer.yml": "name: base\nlayers: [middle]\n",
      "layers/middle/_layer.yml": "name: middle\nlayers: [deep]\n",
      "layers/middle/config.yml": "source: middle\n",
      "layers/middle/parent.yml": "source: middle\n",
      "layers/deep/_layer.yml": "name: deep\n",
      "layers/deep/config.yml": "source: deep\n",
      "layers/deep/parent.yml": "source: deep\n",
      "layers/deep/plugins/example/settings.yml": "enabled: true\n",
      "layers/base/parent.yml": "source: base\n",
      "layers/base/sibling.yml": "source: base\n",
      "layers/dev/sibling.yml": "source: dev\n",
    });
    const context = await resolveProjectContext({ project: root });
    const manifest = await collectSourceManifest(context, "spawn");

    expect(manifest.files.get("config.yml")?.source).toBe("data:spawn");
    expect(manifest.files.get("parent.yml")?.source).toBe("layer:base");
    expect(manifest.files.get("sibling.yml")?.source).toBe("layer:dev");
    expect(
      manifest.overrides.filter(({ relPath }) => relPath === "config.yml"),
    ).toEqual([
      { relPath: "config.yml", from: "layer:deep", to: "layer:middle" },
      { relPath: "config.yml", from: "layer:middle", to: "layer:base" },
      { relPath: "config.yml", from: "layer:base", to: "layer:dev" },
      { relPath: "config.yml", from: "layer:dev", to: "data:spawn" },
    ]);
    const nestedFile = manifest.files.get("plugins/example/settings.yml");
    expect(nestedFile).toMatchObject({
      source: "layer:deep",
      absPath: path.join(root, "layers/deep/plugins/example/settings.yml"),
    });
    expect(await readFile(nestedFile!.absPath, "utf8")).toBe("enabled: true\n");
    expect([...manifest.files.keys()].sort()).toEqual([
      "config.yml",
      "parent.yml",
      "plugins/example/settings.yml",
      "sibling.yml",
    ]);
    expect(
      manifest.overrides.some(({ relPath }) => relPath === "_layer.yml"),
    ).toBe(false);
  });

  test("applies child layers in their listed order even when the parent has no files", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["bundle"]),
        "servers/spawn/data/config.yml": null,
        "layers/bundle/_layer.yml": "name: bundle\nlayers: [base, dev]\n",
      }),
    });
    const manifest = await collectSourceManifest(context, "spawn");

    expect(manifest.files.get("config.yml")?.source).toBe("layer:dev");
    expect(manifest.overrides).toEqual([
      { relPath: "config.yml", from: "layer:base", to: "layer:dev" },
    ]);
  });

  test("accepts an empty child list and preserves additional layer metadata", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["base"]),
        "servers/spawn/data/config.yml": null,
        "layers/base/_layer.yml":
          "name: base\nlayers: []\ndescription: Shared files\n",
      }),
    });
    const manifest = await collectSourceManifest(context, "spawn");

    expect(manifest.files.get("config.yml")?.source).toBe("layer:base");
    expect(manifest.files.has("_layer.yml")).toBe(false);
  });

  test("reapplies shared dependencies and repeated roots in configured order", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["left", "right", "left"]),
        "servers/spawn/data/config.yml": null,
        "layers/left/_layer.yml": "name: left\nlayers: [base]\n",
        "layers/left/config.yml": "source: left\n",
        "layers/right/_layer.yml": "name: right\nlayers: [base]\n",
        "layers/right/config.yml": "source: right\n",
      }),
    });
    const manifest = await collectSourceManifest(context, "spawn");

    expect(manifest.files.get("config.yml")?.source).toBe("layer:left");
    expect(manifest.overrides).toEqual([
      { relPath: "config.yml", from: "layer:base", to: "layer:left" },
      { relPath: "config.yml", from: "layer:left", to: "layer:base" },
      { relPath: "config.yml", from: "layer:base", to: "layer:right" },
      { relPath: "config.yml", from: "layer:right", to: "layer:base" },
      { relPath: "config.yml", from: "layer:base", to: "layer:left" },
    ]);
  });

  test("skips the full nested skip-build subtree while retaining its parent and siblings", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["base"]),
        "layers/base/_layer.yml":
          'name: base\nlayers: ["  dev   --skip-build  ", release]\n',
        "layers/base/base.txt": "base\n",
        "layers/dev/_layer.yml": "name: dev\nlayers: [deep]\n",
        "layers/dev/dev.txt": "dev\n",
        "layers/deep/_layer.yml": "name: deep\n",
        "layers/deep/deep.txt": "deep\n",
        "layers/release/_layer.yml": "name: release\n",
        "layers/release/release.txt": "release\n",
      }),
    });
    const runtime = await collectSourceManifest(context, "spawn");
    const build = await collectSourceManifest(context, "spawn", {
      skipBuildLayers: true,
    });

    expect(runtime.files.get("deep.txt")?.source).toBe("layer:deep");
    expect(runtime.files.get("dev.txt")?.source).toBe("layer:dev");
    expect([...build.files.keys()].sort()).toEqual([
      "base.txt",
      "config.yml",
      "release.txt",
    ]);
    expect(build.files.get("base.txt")?.source).toBe("layer:base");
    expect(build.files.get("release.txt")?.source).toBe("layer:release");
  });

  test("includes an independently referenced child of a skipped root during build", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["base --skip-build", "deep"]),
        "layers/base/_layer.yml": "name: base\nlayers: [dev]\n",
        "layers/base/base.txt": "base\n",
        "layers/dev/_layer.yml": "name: dev\nlayers: [deep]\n",
        "layers/dev/dev.txt": "dev\n",
        "layers/deep/_layer.yml": "name: deep\n",
        "layers/deep/deep.txt": "deep\n",
      }),
    });
    const runtime = await collectSourceManifest(context, "spawn");
    const build = await collectSourceManifest(context, "spawn", {
      skipBuildLayers: true,
    });

    expect(runtime.files.get("base.txt")?.source).toBe("layer:base");
    expect(runtime.files.get("dev.txt")?.source).toBe("layer:dev");
    expect(runtime.files.get("deep.txt")?.source).toBe("layer:deep");
    expect([...build.files.keys()].sort()).toEqual(["config.yml", "deep.txt"]);
    expect(build.files.get("deep.txt")?.source).toBe("layer:deep");
  });

  test.each<{
    name: string;
    metadata: Record<string, string>;
    message: string;
  }>([
    {
      name: "direct",
      metadata: {
        "layers/base/_layer.yml": "name: base\nlayers: [base]\n",
      },
      message: "Circular layer reference: base -> base.",
    },
    {
      name: "transitive",
      metadata: {
        "layers/base/_layer.yml": "name: base\nlayers: [middle]\n",
        "layers/middle/_layer.yml": "name: middle\nlayers: [deep]\n",
        "layers/deep/_layer.yml": "name: deep\nlayers: [base]\n",
      },
      message: "Circular layer reference: base -> middle -> deep -> base.",
    },
  ])(
    "rejects $name cycles with their reference path",
    async ({ metadata, message }) => {
      const context = await resolveProjectContext({
        project: await fixture(metadata),
      });

      await expect(
        collectSourceManifest(context, "spawn"),
      ).rejects.toMatchObject({
        name: "PapucsError",
        message,
      });
    },
  );

  test("does not traverse a skipped cyclic reference during build", async () => {
    const context = await resolveProjectContext({
      project: await fixture({
        "servers/spawn/spawn.yml": serverConfig(["base"]),
        "layers/base/_layer.yml": 'name: base\nlayers: ["base --skip-build"]\n',
      }),
    });

    await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
      "Circular layer reference: base -> base.",
    );
    const build = await collectSourceManifest(context, "spawn", {
      skipBuildLayers: true,
    });
    expect(build.overrides).toEqual([
      { relPath: "config.yml", from: "layer:base", to: "data:spawn" },
    ]);
  });

  test.each(
    [
      null,
      "dev",
      42,
      { name: "dev" },
      [42],
      [true],
      [null],
      [{}],
      [""],
      ["   "],
    ].map((layers) => ({ layers })),
  )(
    "rejects malformed nested layer lists with the metadata path: $layers",
    async ({ layers }) => {
      const root = await fixture({
        "layers/base/_layer.yml": JSON.stringify({ name: "base", layers }),
      });
      const context = await resolveProjectContext({ project: root });
      const metadataPath = path.join(root, "layers/base/_layer.yml");

      await expect(
        collectSourceManifest(context, "spawn"),
      ).rejects.toMatchObject({
        name: "PapucsError",
        message: expect.stringContaining(
          `Invalid configuration '${metadataPath}': layers`,
        ),
      });
    },
  );

  test.each([
    ["../outside", "Layer name must match"],
    ["/outside", "Layer name must match"],
    ["dev --unknown", "Unsupported layer arguments for 'dev': --unknown."],
  ])("rejects invalid nested layer reference %s", async (entry, message) => {
    const context = await resolveProjectContext({
      project: await fixture({
        "layers/base/_layer.yml": JSON.stringify({
          name: "base",
          layers: [entry],
        }),
      }),
    });

    await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
      message,
    );
  });

  test("reports missing metadata for a nested layer", async () => {
    const root = await fixture({
      "layers/base/_layer.yml": "name: base\nlayers: [child]\n",
      "layers/child/config.yml": "source: child\n",
    });
    const context = await resolveProjectContext({ project: root });

    await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
      `Layer 'child' is missing mandatory metadata: ${path.join(root, "layers/child/_layer.yml")}`,
    );
  });

  test("reports a mismatched nested metadata name", async () => {
    const root = await fixture({
      "layers/base/_layer.yml": "name: base\nlayers: [child]\n",
      "layers/child/_layer.yml": "name: other\n",
    });
    const context = await resolveProjectContext({ project: root });

    await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
      `Layer metadata name must equal folder name 'child': ${path.join(root, "layers/child/_layer.yml")}`,
    );
  });

  test.each(["description: Missing name\n", "name: 42\n"])(
    "rejects invalid nested metadata names: %j",
    async (metadata) => {
      const root = await fixture({
        "layers/base/_layer.yml": "name: base\nlayers: [child]\n",
        "layers/child/_layer.yml": metadata,
      });
      const context = await resolveProjectContext({ project: root });

      await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
        `Invalid configuration '${path.join(root, "layers/child/_layer.yml")}': name`,
      );
    },
  );
  test("keeps the effective manifest unchanged without plugins.dir", async () => {
    const root = await fixture({
      "servers/spawn/spawn.yml": serverConfig(["bundle", "dev --skip-build"]),
      "layers/bundle/_layer.yml":
        "name: bundle\nlayers: [base]\nplugins_note: kept\n",
      "layers/bundle/plugins/alpha.jar": "alpha bundle\n",
      "layers/base/plugins/beta.jar": "beta base\n",
      "layers/dev/plugins/alpha.jar": "alpha dev\n",
      "servers/spawn/data/plugins/gamma.jar": "gamma data\n",
    });
    const context = await resolveProjectContext({ project: root });
    const snapshot = async (skipBuildLayers: boolean) => {
      const manifest = await collectSourceManifest(context, "spawn", {
        skipBuildLayers,
      });
      return {
        files: [...manifest.files.values()].map((file) => [
          file.relPath,
          file.source,
          file.hash,
          path.relative(root, file.absPath).split(path.sep).join("/"),
        ]),
        overrides: manifest.overrides,
      };
    };
    // Recorded from collectSourceManifest before plugin lists existed.
    expect({
      runtime: await snapshot(false),
      build: await snapshot(true),
    }).toEqual({
      runtime: {
        files: [
          [
            "config.yml",
            "data:spawn",
            "fe47cc8eeda97e697ec743aae227927a59e5dc5e643e3767a2c903ea56aaef57",
            "servers/spawn/data/config.yml",
          ],
          [
            "plugins/beta.jar",
            "layer:base",
            "50daadbbf9b4cfbcfbbf5d9f702438ba5568f6d22c62e66ad5589f40cc6b9126",
            "layers/base/plugins/beta.jar",
          ],
          [
            "plugins/alpha.jar",
            "layer:dev",
            "107a455ebbc33545cf2c50f9f259508ad0d7680233059e9ec16acf6eba048888",
            "layers/dev/plugins/alpha.jar",
          ],
          [
            "plugins/gamma.jar",
            "data:spawn",
            "2b53264219d14b8a5101b5a01993472474b8697c1ac66986cd283ceb2762f0b3",
            "servers/spawn/data/plugins/gamma.jar",
          ],
        ],
        overrides: [
          { relPath: "config.yml", from: "layer:base", to: "layer:dev" },
          {
            relPath: "plugins/alpha.jar",
            from: "layer:bundle",
            to: "layer:dev",
          },
          { relPath: "config.yml", from: "layer:dev", to: "data:spawn" },
        ],
      },
      build: {
        files: [
          [
            "config.yml",
            "data:spawn",
            "fe47cc8eeda97e697ec743aae227927a59e5dc5e643e3767a2c903ea56aaef57",
            "servers/spawn/data/config.yml",
          ],
          [
            "plugins/beta.jar",
            "layer:base",
            "50daadbbf9b4cfbcfbbf5d9f702438ba5568f6d22c62e66ad5589f40cc6b9126",
            "layers/base/plugins/beta.jar",
          ],
          [
            "plugins/alpha.jar",
            "layer:bundle",
            "0cf08ee3403f1f2cba475fd640c5d8570f75efe814af98481ab6935f9ee1b84f",
            "layers/bundle/plugins/alpha.jar",
          ],
          [
            "plugins/gamma.jar",
            "data:spawn",
            "2b53264219d14b8a5101b5a01993472474b8697c1ac66986cd283ceb2762f0b3",
            "servers/spawn/data/plugins/gamma.jar",
          ],
        ],
        overrides: [
          { relPath: "config.yml", from: "layer:base", to: "data:spawn" },
        ],
      },
    });
  });
});

describe("plugin lists", () => {
  async function pluginFixture(
    overrides: Record<string, string | null> = {},
  ): Promise<string> {
    return await fixture({
      "papucs.yml": pluginProjectYaml,
      "jars/alpha.jar": "alpha\n",
      "jars/beta.jar": "beta\n",
      "jars/gamma.jar": "gamma\n",
      "jars/delta.jar": "delta\n",
      ...overrides,
    });
  }

  test("adds the union of layer and server lists in layer file order", async () => {
    const root = await pluginFixture({
      "servers/spawn/spawn.yml": JSON.stringify({
        ...JSON.parse(serverConfig(["bundle", "dev --skip-build", "bundle"])),
        plugins: ["delta.jar"],
      }),
      "layers/bundle/_layer.yml":
        "name: bundle\nlayers: [base]\nplugins: [alpha.jar]\n",
      "layers/base/_layer.yml": "name: base\nplugins: [beta.jar]\n",
      "layers/dev/_layer.yml": "name: dev\nplugins: [gamma.jar]\n",
    });
    const context = await resolveProjectContext({ project: root });
    const entries = async (skipBuildLayers: boolean) =>
      [
        ...(
          await collectSourceManifest(context, "spawn", { skipBuildLayers })
        ).files.values(),
      ]
        .filter(({ relPath }) => relPath.startsWith("plugins/"))
        .map(({ relPath, source, absPath }) => [
          relPath,
          source,
          path.relative(root, absPath),
        ]);

    expect(await entries(false)).toEqual([
      ["plugins/beta.jar", "plugins:layer:base", path.join("jars", "beta.jar")],
      [
        "plugins/alpha.jar",
        "plugins:layer:bundle",
        path.join("jars", "alpha.jar"),
      ],
      [
        "plugins/gamma.jar",
        "plugins:layer:dev",
        path.join("jars", "gamma.jar"),
      ],
      [
        "plugins/delta.jar",
        "plugins:server:spawn",
        path.join("jars", "delta.jar"),
      ],
    ]);
    expect((await entries(true)).map(([relPath]) => relPath)).toEqual([
      "plugins/beta.jar",
      "plugins/alpha.jar",
      "plugins/delta.jar",
    ]);
    const manifest = await collectSourceManifest(context, "spawn");
    expect(manifest.files.get("plugins/alpha.jar")?.hash).toBe(
      createHash("sha256").update("alpha\n").digest("hex"),
    );
    expect(
      manifest.overrides.some(({ relPath }) => relPath.startsWith("plugins/")),
    ).toBe(false);
  });

  test("allows a plugin directory without lists", async () => {
    const context = await resolveProjectContext({
      project: await pluginFixture(),
    });
    const manifest = await collectSourceManifest(context, "spawn");
    expect([...manifest.files.keys()]).toEqual(["config.yml"]);
  });

  test("validates filtered plugin entries without adding them", async () => {
    const root = await pluginFixture({
      "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar]\n",
    });
    const context = await resolveProjectContext({ project: root });
    const manifest = await collectSourceManifest(context, "spawn", {
      includeFile: (relative) => relative.endsWith(".yml"),
    });
    expect(manifest.files.has("plugins/alpha.jar")).toBe(false);

    await mkdir(path.join(root, "layers/dev/plugins"));
    await writeFile(path.join(root, "layers/dev/plugins/alpha.jar"), "old\n");
    await expect(
      collectSourceManifest(context, "spawn", {
        includeFile: (relative) => relative.endsWith(".yml"),
        includeDirectory: (relative) => relative !== "plugins",
      }),
    ).rejects.toThrow(
      "Plugin file 'alpha.jar' listed in layers/base/_layer.yml conflicts with layers/dev/plugins/alpha.jar.",
    );
  });

  test.each([
    {
      name: "missing file",
      files: { "layers/base/_layer.yml": "name: base\nplugins: [omega.jar]\n" },
      message:
        "Plugin file 'omega.jar' listed in layers/base/_layer.yml was not found in jars.",
    },
    {
      name: "name repeated in one file",
      files: {
        "layers/base/_layer.yml":
          "name: base\nplugins: [alpha.jar, alpha.jar]\n",
      },
      message:
        "Plugin file 'alpha.jar' is listed twice in layers/base/_layer.yml.",
    },
    {
      name: "name repeated in two files",
      files: {
        "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar]\n",
        "servers/spawn/spawn.yml": JSON.stringify({
          ...JSON.parse(serverConfig(["base"])),
          plugins: ["alpha.jar"],
        }),
      },
      message:
        "Plugin file 'alpha.jar' is listed in both layers/base/_layer.yml and servers/spawn/spawn.yml.",
    },
    {
      name: "physical file in a later layer",
      files: {
        "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar]\n",
        "layers/dev/plugins/alpha.jar": "old\n",
      },
      message:
        "Plugin file 'alpha.jar' listed in layers/base/_layer.yml conflicts with layers/dev/plugins/alpha.jar.",
    },
    {
      name: "physical file in server data",
      files: {
        "servers/spawn/spawn.yml": JSON.stringify({
          ...JSON.parse(serverConfig(["base"])),
          plugins: ["beta.jar"],
        }),
        "servers/spawn/data/plugins/beta.jar": "old\n",
      },
      message:
        "Plugin file 'beta.jar' listed in servers/spawn/spawn.yml conflicts with servers/spawn/data/plugins/beta.jar.",
    },
    {
      name: "list without plugins.dir",
      files: {
        "papucs.yml": projectYaml,
        "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar]\n",
      },
      message:
        "Plugin list in layers/base/_layer.yml requires plugins.dir in papucs.yml.",
    },
    {
      name: "name with a separator",
      files: {
        "layers/base/_layer.yml": "name: base\nplugins: [sub/alpha.jar]\n",
      },
      message: "plugins.0: Plugin file name must be a plain file name.",
    },
    {
      name: "parent reference",
      files: { "layers/base/_layer.yml": "name: base\nplugins: [..]\n" },
      message: "plugins.0: Plugin file name must be a plain file name.",
    },
    {
      name: "directory instead of a file",
      files: {
        "layers/base/_layer.yml": "name: base\nplugins: [nested]\n",
        "jars/nested/file.txt": "x\n",
      },
      message: "Plugin file 'nested' in jars must be a regular file.",
    },
  ] as Array<{ name: string; files: Record<string, string>; message: string }>)(
    "rejects $name",
    async ({ files, message }) => {
      const context = await resolveProjectContext({
        project: await pluginFixture(files),
      });
      await expect(collectSourceManifest(context, "spawn")).rejects.toThrow(
        message,
      );
    },
  );

  test("rejects a plugin directory outside the project root", async () => {
    const root = await pluginFixture({
      "papucs.yml": `${projectYaml}plugins: { dir: ../jars }\n`,
    });
    await expect(resolveProjectContext({ project: root })).rejects.toThrow(
      "plugins.dir escapes the project root.",
    );
  });

  test("rejects symbolic links for the plugin directory and plugin files", async () => {
    const root = await pluginFixture({
      "layers/base/_layer.yml": "name: base\nplugins: [alpha.jar]\n",
      "papucs.yml": `${projectYaml}plugins: { dir: linked/jars }\n`,
      "real/jars/alpha.jar": "alpha\n",
    });
    await symlink(path.join(root, "real"), path.join(root, "linked"));
    const linkedDir = await resolveProjectContext({ project: root });
    await expect(collectSourceManifest(linkedDir, "spawn")).rejects.toThrow(
      "plugins.dir must not contain a symbolic link.",
    );

    await writeFile(path.join(root, "papucs.yml"), pluginProjectYaml);
    await rm(path.join(root, "jars/alpha.jar"));
    await symlink(
      path.join(root, "real/jars/alpha.jar"),
      path.join(root, "jars/alpha.jar"),
    );
    const linkedFile = await resolveProjectContext({ project: root });
    await expect(collectSourceManifest(linkedFile, "spawn")).rejects.toThrow(
      "Plugin file 'alpha.jar' in jars must be a regular file.",
    );
  });
});

describe("manifest report", () => {
  test("lists every effective file sorted by path with content hashes", async () => {
    const root = await fixture({
      "papucs.yml": pluginProjectYaml,
      "jars/beta.jar": "beta\n",
      "jars/Alpha.jar": "alpha\n",
      "layers/base/_layer.yml": "name: base\nplugins: [beta.jar, Alpha.jar]\n",
      "layers/base/a.yml": "a: 1\n",
    });
    const context = await resolveProjectContext({ project: root });
    const sha256 = (content: string) =>
      createHash("sha256").update(content).digest("hex");

    const first = await describeSourceManifest(context, "spawn");
    expect(first).toEqual({
      serverType: "spawn",
      files: [
        { path: "a.yml", source: "layer:base", sha256: sha256("a: 1\n") },
        {
          path: "config.yml",
          source: "data:spawn",
          sha256: sha256("source: server\n"),
        },
        {
          path: "plugins/Alpha.jar",
          source: "plugins:layer:base",
          sha256: sha256("alpha\n"),
        },
        {
          path: "plugins/beta.jar",
          source: "plugins:layer:base",
          sha256: sha256("beta\n"),
        },
      ],
    });
    expect(JSON.stringify(await describeSourceManifest(context, "spawn"))).toBe(
      JSON.stringify(first),
    );
  });

  test("rejects an invalid server type", async () => {
    const context = await resolveProjectContext({ project: await fixture() });
    await expect(describeSourceManifest(context, "../spawn")).rejects.toThrow(
      "Server type",
    );
  });
});
