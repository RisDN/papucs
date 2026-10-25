import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { resolveProjectContext } from "../context";
import type { DiffSettings } from "../diff-types";
import { commandDiff, formatDiff } from "./diff";

vi.mock("../git", () => ({
  resolveGitMetadata: vi.fn(async () => ({
    ref: "main",
    sha: "example-sha",
    githubOwner: "example",
  })),
}));

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function put(
  root: string,
  relative: string,
  content: string,
): Promise<void> {
  const absolute = path.join(root, relative);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

const runtime = ".runtime/instances/spawn-1/data";

async function fixture(
  files: Record<string, string> = {},
  diff?: Partial<DiffSettings>,
  projectSubdirectory = "",
) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "papucs-diff-"));
  roots.push(temporaryRoot);
  const root = path.join(temporaryRoot, projectSubdirectory);
  const project = {
    version: 1,
    project: "sample",
    runtime: { dir: ".runtime" },
    sources: { layers: "layers", servers: "servers" },
    compose: {
      file: "docker-compose.yml",
      shared_server_template: "servers/_template/base.yml",
    },
    build: {
      dockerfile_template: "Dockerfile.template",
      image: "example/%server_type%",
      tags: ["%ref%"],
    },
    preserve_paths: ["libraries"],
    replaceable_text_extensions: [
      ".yml",
      ".yaml",
      ".json",
      ".toml",
      ".properties",
    ],
    ...(diff ? { diff } : {}),
  };
  const initialFiles = {
    "papucs.yml": JSON.stringify(project),
    "layers/base/_layer.yml": "name: base\n",
    "servers/spawn/spawn.yml": JSON.stringify({
      name: "spawn",
      image: "example/server",
      compose_service: "app",
      instance_name: "%project%-%server_type%-%index%",
      papucs_port_base: 25565,
      layers: ["base"],
      interpolate_variables: { MESSAGE: "from-server-config" },
    }),
    ".runtime/state.json": JSON.stringify({
      version: 1,
      instances: [
        {
          id: "spawn-1",
          serverType: "spawn",
          index: 1,
          serverName: "sample-spawn-1",
          serviceName: "spawn-1",
          runtimeDataDir: "instances/spawn-1/data",
          templateServiceName: "app",
          composeService: {},
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }),
    ...files,
  };
  for (const [relative, content] of Object.entries(initialFiles)) {
    await put(root, relative, content);
  }
  await mkdir(path.join(root, runtime), { recursive: true });
  return { root, context: await resolveProjectContext({ project: root }) };
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll(path.sep, "/");
      const metadata = await stat(absolute, { bigint: true });
      if (entry.isDirectory()) {
        result[`${relative}/`] = String(metadata.mtimeNs);
        await walk(absolute);
      } else {
        result[relative] =
          `${metadata.mtimeNs}:${(await readFile(absolute)).toString("base64")}`;
      }
    }
  };
  await walk(root);
  return result;
}

describe("comparison setup failures", () => {
  test("invalid runtime state never echoes source text", async () => {
    const { root, context } = await fixture();
    await put(
      root,
      ".runtime/state.json",
      '{"secret":"private-canary",BROKEN}',
    );
    try {
      await commandDiff(context, "spawn-1");
      expect.fail("Expected invalid state");
    } catch (error) {
      expect(String(error)).toContain("Runtime state");
      expect(String(error)).not.toContain("private-canary");
    }
  });

  test("invalid source metadata never echoes scalar values", async () => {
    const { root, context } = await fixture();
    await put(
      root,
      "servers/spawn/spawn.yml",
      'interpolate_variables:\n  TOKEN: "private-canary\\q"\n',
    );
    try {
      await commandDiff(context, "spawn-1");
      expect.fail("Expected invalid metadata");
    } catch (error) {
      expect(String(error)).toContain("Invalid YAML");
      expect(String(error)).not.toContain("private-canary");
    }
  });

  test("a dangling server data junction is an inspection error", async () => {
    const { root, context } = await fixture();
    await symlink(
      path.join(root, "missing-directory"),
      path.join(root, "servers/spawn/data"),
      "junction",
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: "source", code: "unsupported-link" }),
      ]),
    );
  });
});

describe("read-only configuration comparison", () => {
  test("compares the winning full file and reports its provenance", async () => {
    const { context } = await fixture({
      "layers/base/config.yml": "message: base\nbase-only: true\n",
      "servers/spawn/data/config.yml": "message: server\n",
      [`${runtime}/config.yml`]: 'message: "server"\n',
    });
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      filesChecked: 1,
      findings: [],
      errors: [],
    });
    await put(context.root, `${runtime}/config.yml`, "message: changed\n");
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings).toEqual([
      {
        file: "config.yml",
        category: "values",
        kind: "value-changed",
        pointer: "/message",
        source: { path: "servers/spawn/data/config.yml", origin: "data:spawn" },
      },
    ]);
  });

  test("discovers entirely new configured plugin directories and missing keys", async () => {
    const { context } = await fixture(
      {
        "layers/base/plugins/sample-tools/config.yml": "enabled: true\n",
        [`${runtime}/plugins/sample-tools/config.yml`]:
          "enabled: true\nmessage: added\n",
        [`${runtime}/plugins/sample-travel/translations/en.yml`]:
          "title: Travel\nbutton: Go\n",
        [`${runtime}/plugins/unselected/config.yml`]: "value: ignored\n",
        [`${runtime}/plugins/sample-travel/plugin.jar`]: "not a config",
      },
      { include_runtime: ["plugins/sample-*/**"] },
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual([]);
    expect(result.filesChecked).toBe(2);
    expect(result.findings).toEqual([
      expect.objectContaining({
        file: "plugins/sample-tools/config.yml",
        kind: "key-missing-in-source",
        pointer: "/message",
      }),
      {
        file: "plugins/sample-travel/translations/en.yml",
        category: "files",
        kind: "missing-in-source",
      },
    ]);
  });

  test("reports missing runtime files when their complete directory is absent", async () => {
    const { context } = await fixture({
      "layers/base/plugins/sample-tools/translations/en.yml": "hello: Hello\n",
      "layers/base/plugins/sample-tools/translations/de.yml": "hello: Hallo\n",
    });
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual([]);
    expect(
      result.findings.map((finding) => [finding.file, finding.kind]),
    ).toEqual([
      ["plugins/sample-tools/translations/de.yml", "missing-in-runtime"],
      ["plugins/sample-tools/translations/en.yml", "missing-in-runtime"],
    ]);
  });

  test("includes source configs outside discovery patterns and excludes userdata on both sides", async () => {
    const { context } = await fixture(
      {
        "layers/base/plugins/third-party/config.yml": "enabled: true\n",
        [`${runtime}/plugins/third-party/config.yml`]: "enabled: false\n",
        "layers/base/plugins/sample-tools/userdata/source.json": "{invalid",
        [`${runtime}/plugins/sample-tools/userdata/runtime.json`]: "{invalid",
      },
      {
        include_runtime: ["plugins/sample-*/**"],
        exclude: ["plugins/**/userdata/**"],
      },
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual([]);
    expect(result.filesChecked).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.file).toBe("plugins/third-party/config.yml");
  });

  test("renders the current source with the instance environment without exposing values", async () => {
    const { root, context } = await fixture({
      ".env": "MESSAGE=from-global\nTOKEN=synthetic-private-value\n",
      "servers/spawn/.env": "MESSAGE=from-server-env\n",
      "layers/base/config.yml":
        'message: "${MESSAGE}"\nname: "${SERVER_NAME}"\nport: ${PAPUCS_PORT}\nref: "${REF_TAG}"\ntoken: "${TOKEN}"\n',
      [`${runtime}/config.yml`]:
        "message: from-server-config\nname: sample-spawn-1\nport: 25565\nref: main\ntoken: synthetic-private-value\n",
    });
    expect((await commandDiff(context, "spawn-1")).findings).toEqual([]);
    await put(
      root,
      `${runtime}/config.yml`,
      "message: changed\nname: sample-spawn-1\nport: 25565\nref: main\ntoken: different-private-value\n",
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("private-value");
    expect(formatDiff(result).join("\n")).not.toContain("private-value");
  });

  test("supports every selected format and ignores unsupported extensions", async () => {
    const { context } = await fixture({
      "layers/base/config.json": '{"enabled":true,"name":"sample"}',
      [`${runtime}/config.json`]: '{ "name": "sample", "enabled": true }',
      "layers/base/config.toml": 'name = "sample"\ncount = 1\n',
      [`${runtime}/config.toml`]: "count = 1\nname = 'sample'\n",
      "layers/base/server.properties": "# source\nname=sample\ncount=1\n",
      [`${runtime}/server.properties`]: "count : 1\nname : sample\n",
      "layers/base/ignored.txt": "before",
      [`${runtime}/ignored.txt`]: "after",
    });
    const result = await commandDiff(context, "spawn-1");
    expect(result).toMatchObject({ filesChecked: 3, findings: [], errors: [] });
  });

  test("uses runtime overrides only as a physical root", async () => {
    const { root, context } = await fixture({
      "layers/base/config.yml":
        'name: "${SERVER_NAME}"\npath: "${PAPUCS_DATA_PATH}"\n',
      [`${runtime}/config.yml`]: "name: staging-value\npath: wrong\n",
      ".persistent/spawn-1/config.yml":
        "name: sample-spawn-1\npath: ./instances/spawn-1/data\n",
    });
    const result = await commandDiff(context, "spawn-1", {
      runtimeDir: ".persistent/spawn-1",
    });
    expect(result).toMatchObject({
      runtimeDir: path.join(root, ".persistent/spawn-1"),
      filesChecked: 1,
      findings: [],
      errors: [],
    });
    expect(
      await commandDiff(context, "spawn-1", {
        runtimeDir: path.join(root, ".persistent/spawn-1"),
      }),
    ).toEqual(result);
  });

  test("never falls back from an invalid runtime override or creates missing runtime state", async () => {
    const { root, context } = await fixture();
    const before = await snapshot(root);
    await expect(
      commandDiff(context, "spawn-1", { runtimeDir: "absent" }),
    ).rejects.toThrow("runtime directory does not exist");
    expect(await snapshot(root)).toEqual(before);
    await rm(context.runtimeStatePath);
    const withoutState = await snapshot(root);
    await expect(commandDiff(context, "spawn-1")).rejects.toThrow(
      "No managed instance found",
    );
    expect(await snapshot(root)).toEqual(withoutState);
  });

  test("keeps source, runtime and Papucs metadata byte-for-byte unchanged", async () => {
    const { root, context } = await fixture({
      "layers/base/config.yml": "enabled: true\n",
      [`${runtime}/config.yml`]: "enabled: false\n",
      ".runtime/cache/spawn-1.json": '{"files":{}}',
    });
    const before = await snapshot(root);
    const result = await commandDiff(context, "spawn-1");
    expect(result.hasDifferences).toBe(true);
    expect(await snapshot(root)).toEqual(before);
  });

  test("reports parse errors without leaking parser snippets even when findings are disabled", async () => {
    const { context } = await fixture(
      {
        "layers/base/source.json": '{"synthetic-sensitive-source":',
        [`${runtime}/source.json`]: "{}",
        [`${runtime}/plugins/sample-tools/runtime.json`]:
          '{"synthetic-sensitive-runtime":',
      },
      { include_runtime: ["plugins/sample-*/**"], changes: [] },
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({
        file: "plugins/sample-tools/runtime.json",
        side: "runtime",
        code: "parse-error",
      }),
      expect.objectContaining({
        file: "source.json",
        side: "source",
        code: "parse-error",
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("synthetic-sensitive");
  });

  test("filters categories while keeping complete file absence a single finding", async () => {
    const { context } = await fixture(
      {
        "layers/base/config.yml": "value: old\ntype: 1\n",
        [`${runtime}/config.yml`]: 'value: new\ntype: "1"\nadded: true\n',
        [`${runtime}/plugins/sample-tools/extra.yml`]: "one: 1\ntwo: 2\n",
      },
      { include_runtime: ["plugins/sample-*/**"], changes: ["keys", "files"] },
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings.map((finding) => finding.kind)).toEqual([
      "key-missing-in-source",
      "missing-in-source",
    ]);
  });

  test("does not follow runtime directory links", async () => {
    const { root, context } = await fixture(
      {
        "external/config.yml": "value: external\n",
      },
      { include_runtime: ["plugins/**"] },
    );
    await mkdir(path.join(root, runtime, "plugins"), { recursive: true });
    await symlink(
      path.join(root, "external"),
      path.join(root, runtime, "plugins/linked"),
      "junction",
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({
        file: "plugins/linked",
        code: "unsupported-link",
      }),
    ]);
    await symlink(
      path.join(root, "external"),
      path.join(root, "linked-runtime"),
      "junction",
    );
    expect(
      await commandDiff(context, "spawn-1", { runtimeDir: "linked-runtime" }),
    ).toMatchObject({
      findings: [],
      errors: [
        expect.objectContaining({
          file: ".",
          side: "runtime",
          code: "unsupported-link",
        }),
      ],
    });
  });

  test("allows a project below a host directory alias", async () => {
    const { root } = await fixture(
      {
        "layers/base/config.yml": "enabled: true\n",
        [`${runtime}/config.yml`]: "enabled: true\n",
      },
      undefined,
      "project",
    );
    const aliasContainer = await mkdtemp(
      path.join(os.tmpdir(), "papucs-host-alias-"),
    );
    roots.push(aliasContainer);
    const alias = path.join(aliasContainer, "host-alias");
    await symlink(path.dirname(root), alias, "junction");
    const context = await resolveProjectContext({
      project: path.join(alias, "project"),
    });
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      filesChecked: 1,
      findings: [],
      errors: [],
    });
  });

  test("rejects an in-project runtime ancestor link below the project root", async () => {
    const { root, context } = await fixture({
      "layers/base/config.yml": "enabled: true\n",
      "external/nested/config.yml": "enabled: true\n",
    });
    await mkdir(path.join(root, ".persistent"));
    await symlink(
      path.join(root, "external"),
      path.join(root, ".persistent/linked"),
      "junction",
    );
    expect(
      await commandDiff(context, "spawn-1", {
        runtimeDir: ".persistent/linked/nested",
      }),
    ).toMatchObject({
      filesChecked: 0,
      findings: [],
      errors: [
        expect.objectContaining({
          file: ".",
          side: "runtime",
          code: "unsupported-link",
        }),
      ],
    });
  });

  test("allows an external runtime below a host alias but rejects selected-root and descendant links", async () => {
    const { context } = await fixture(
      { "layers/base/config.yml": "enabled: true\n" },
      {
        include_runtime: ["plugins/sample-*/**"],
      },
    );
    const externalRoot = await mkdtemp(
      path.join(os.tmpdir(), "papucs-external-runtime-"),
    );
    const aliasContainer = await mkdtemp(
      path.join(os.tmpdir(), "papucs-runtime-alias-"),
    );
    roots.push(externalRoot, aliasContainer);
    await put(externalRoot, "runtime/config.yml", "enabled: true\n");
    const alias = path.join(aliasContainer, "host-alias");
    await symlink(externalRoot, alias, "junction");
    const runtimeDir = path.join(alias, "runtime");
    expect(await commandDiff(context, "spawn-1", { runtimeDir })).toMatchObject(
      {
        filesChecked: 1,
        findings: [],
        errors: [],
      },
    );
    expect(
      await commandDiff(context, "spawn-1", { runtimeDir: alias }),
    ).toMatchObject({
      filesChecked: 0,
      findings: [],
      errors: [
        expect.objectContaining({
          file: ".",
          side: "runtime",
          code: "unsupported-link",
        }),
      ],
    });
    await put(externalRoot, "linked-target/config.yml", "enabled: true\n");
    await mkdir(path.join(externalRoot, "runtime/plugins"));
    await symlink(
      path.join(externalRoot, "linked-target"),
      path.join(externalRoot, "runtime/plugins/sample-tools"),
      "junction",
    );
    expect(await commandDiff(context, "spawn-1", { runtimeDir })).toMatchObject(
      {
        findings: [],
        errors: [
          expect.objectContaining({
            file: "plugins/sample-tools",
            side: "runtime",
            code: "unsupported-link",
          }),
        ],
      },
    );
  });

  test("distinguishes directory collisions from missing files", async () => {
    const { root, context } = await fixture({
      "layers/base/config.yml": "value: source\n",
    });
    await mkdir(path.join(root, runtime, "config.yml"));
    const result = await commandDiff(context, "spawn-1");
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({ file: "config.yml", code: "read-error" }),
    ]);
  });

  test("does not scan unrelated runtime trees", async () => {
    const { root, context } = await fixture({
      "layers/base/config.yml": "value: source\n",
      [`${runtime}/config.yml`]: "value: source\n",
      "external/config.yml": "{malformed",
    });
    await symlink(
      path.join(root, "external"),
      path.join(root, runtime, "world-data"),
      "junction",
    );
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      filesChecked: 1,
      findings: [],
      errors: [],
    });
  });

  test("prunes unselected plugin siblings even when discovery has a shared prefix", async () => {
    const { root, context } = await fixture(
      {
        [`${runtime}/plugins/sample-tools/config.yml`]: "enabled: true\n",
        "external/private.json": "{invalid",
      },
      { include_runtime: ["plugins/sample-*/**"] },
    );
    await symlink(
      path.join(root, "external"),
      path.join(root, runtime, "plugins/unselected"),
      "junction",
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual([]);
    expect(result.findings).toEqual([
      {
        file: "plugins/sample-tools/config.yml",
        category: "files",
        kind: "missing-in-source",
      },
    ]);
  });

  test("a single root-file discovery pattern does not traverse runtime directories", async () => {
    const { root, context } = await fixture(
      {
        [`${runtime}/server.properties`]: "name=sample\n",
        "external/private.json": "{invalid",
      },
      { include_runtime: ["server.properties"] },
    );
    await symlink(
      path.join(root, "external"),
      path.join(root, runtime, "world-data"),
      "junction",
    );
    const result = await commandDiff(context, "spawn-1");
    expect(result.errors).toEqual([]);
    expect(result.findings).toEqual([
      {
        file: "server.properties",
        category: "files",
        kind: "missing-in-source",
      },
    ]);
  });

  test("reports selected source directory links while respecting source exclusions", async () => {
    const { root, context } = await fixture({
      "external/private.json": "{invalid",
    });
    await mkdir(path.join(root, "layers/base/plugins"), { recursive: true });
    await symlink(
      path.join(root, "external"),
      path.join(root, "layers/base/plugins/linked"),
      "junction",
    );
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      findings: [],
      errors: [
        expect.objectContaining({
          file: "plugins/linked",
          side: "source",
          code: "unsupported-link",
        }),
      ],
    });
    context.config.diff = {
      include_runtime: [],
      exclude: ["plugins/linked/**"],
      changes: ["files", "keys", "values", "types"],
    };
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      findings: [],
      errors: [],
    });
  });

  test("ignores links to unsupported source files without reading their contents", async ({
    skip,
  }) => {
    const { root, context } = await fixture({
      "external/asset.bin": "not a config",
    });
    try {
      await symlink(
        path.join(root, "external/asset.bin"),
        path.join(root, "layers/base/asset.bin"),
        "file",
      );
    } catch (error) {
      if (
        ["EPERM", "EACCES"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        skip();
        return;
      }
      throw error;
    }
    expect(await commandDiff(context, "spawn-1")).toMatchObject({
      filesChecked: 0,
      findings: [],
      errors: [],
    });
  });
});
