import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { runCli, main } from "./cli";
import { resolveProjectContext } from "./context";
import { commandStart } from "./commands/start";
import { commandDiff, formatDiff } from "./commands/diff";
import type { DiffResult } from "./diff-types";
import { commandStopPlan, formatStopPlan } from "./commands/stop-plan";
import { commandStopAll } from "./commands/lifecycle";
import {
  collectStopDiagnostics,
  formatStopDiagnostics,
  type StopDiagnostics,
} from "./diagnostics";
import { PapucsError, StopFailure } from "./errors";
import { withProjectLock } from "./lock";
import { describeSourceManifest } from "./manifest";
import { loadStateReadOnly } from "./state";
import type { ProjectContext, RuntimeState } from "./types";

vi.mock("./context", () => ({ resolveProjectContext: vi.fn() }));
vi.mock("./commands/start", () => ({ commandStart: vi.fn() }));
vi.mock("./commands/diff", () => ({
  commandDiff: vi.fn(),
  formatDiff: vi.fn(),
}));
vi.mock("./commands/stop-plan", () => ({
  commandStopPlan: vi.fn(),
  formatStopPlan: vi.fn(),
}));
vi.mock("./commands/lifecycle", () => ({ commandStopAll: vi.fn() }));
vi.mock("./diagnostics", () => ({
  collectStopDiagnostics: vi.fn(),
  formatStopDiagnostics: vi.fn(),
}));
vi.mock("./lock", () => ({ withProjectLock: vi.fn() }));
vi.mock("./state", () => ({ loadStateReadOnly: vi.fn() }));
vi.mock("./manifest", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  describeSourceManifest: vi.fn(),
}));

const project = { root: "/project" } as ProjectContext;
const diagnostics: StopDiagnostics = {
  project: "example",
  collectedAt: "2026-01-01T00:00:00.000Z",
  since: "2025-12-31T23:00:00.000Z",
  until: "2026-01-01T00:00:00.000Z",
  containers: [],
  warnings: [],
};
let output: string;
const initialExitCode = process.exitCode;

beforeEach(() => {
  vi.resetAllMocks();
  output = "";
  process.exitCode = undefined;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(resolveProjectContext).mockResolvedValue(project);
  vi.mocked(withProjectLock).mockImplementation(
    async (_project, _command, action) => await action(),
  );
  vi.mocked(loadStateReadOnly).mockResolvedValue({ version: 1, instances: [] });
  vi.mocked(collectStopDiagnostics).mockResolvedValue(diagnostics);
  vi.mocked(formatStopDiagnostics).mockReturnValue(["shutdown evidence"]);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = initialExitCode;
});

describe("configuration diff CLI", () => {
  const clean: DiffResult = {
    instanceId: "spawn-1",
    serverType: "spawn",
    runtimeDir: "/project/runtime/spawn-1",
    baseline: "current-sources",
    filesChecked: 2,
    hasDifferences: false,
    findings: [],
    errors: [],
  };

  test("reads without a mutation lock and emits one JSON document", async () => {
    vi.mocked(commandDiff).mockResolvedValue(clean);
    await runCli([
      "--project",
      "/project",
      "diff",
      "spawn-1",
      "--runtime-dir",
      "persistent/spawn-1",
      "--json",
    ]);
    expect(commandDiff).toHaveBeenCalledWith(project, "spawn-1", {
      runtimeDir: "persistent/spawn-1",
    });
    expect(withProjectLock).not.toHaveBeenCalled();
    expect(JSON.parse(output)).toEqual({
      schemaVersion: 1,
      ok: true,
      command: "diff",
      data: clean,
      warnings: [],
    });
    expect(process.exitCode).toBeUndefined();
  });

  test.each([false, true])(
    "check=%s controls differences exit status",
    async (check) => {
      vi.mocked(commandDiff).mockResolvedValue({
        ...clean,
        hasDifferences: true,
        findings: [
          {
            file: "config.yml",
            category: "keys",
            kind: "key-missing-in-source",
            pointer: "/message",
          },
        ],
      });
      await runCli([
        "diff",
        "spawn-1",
        "--json",
        ...(check ? ["--check"] : []),
      ]);
      expect(JSON.parse(output).ok).toBe(!check);
      expect(process.exitCode).toBe(check ? 1 : undefined);
    },
  );

  test("incomplete comparison fails even without check", async () => {
    vi.mocked(commandDiff).mockResolvedValue({
      ...clean,
      errors: [
        {
          file: "config.yml",
          side: "runtime",
          code: "parse-error",
          message: "Invalid YAML.",
        },
      ],
    });
    await runCli(["diff", "spawn-1", "--json"]);
    expect(JSON.parse(output).ok).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  test("human output uses the formatter", async () => {
    const printed = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    vi.mocked(commandDiff).mockResolvedValue(clean);
    vi.mocked(formatDiff).mockReturnValue(["Checked 2 configuration files."]);
    await runCli(["diff", "spawn-1"]);
    expect(printed).toHaveBeenCalledWith("Checked 2 configuration files.");
    expect(withProjectLock).not.toHaveBeenCalled();
  });

  test("missing target is a usage error without running a comparison", async () => {
    await main(["diff", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(output).ok).toBe(false);
    expect(commandDiff).not.toHaveBeenCalled();
  });
});

describe("lifecycle CLI contracts", () => {
  test("start locks mutation and prints only a JSON envelope", async () => {
    const result = {
      targets: ["backend-1"],
      layers: [["provider"], ["backend-1"]],
      started: ["provider", "backend-1"],
      alreadyRunning: [],
      completed: [],
    };
    vi.mocked(commandStart).mockResolvedValue(result);
    await runCli([
      "--project",
      "/project",
      "start",
      "backend-1",
      "--wait-timeout",
      "15",
      "--json",
    ]);
    expect(commandStart).toHaveBeenCalledWith(
      project,
      ["backend-1"],
      { waitTimeout: 15 },
      expect.anything(),
    );
    expect(withProjectLock).toHaveBeenCalledWith(
      project,
      "start",
      expect.any(Function),
    );
    expect(JSON.parse(output)).toEqual({
      schemaVersion: 1,
      ok: true,
      command: "start",
      data: result,
      warnings: [],
    });
  });

  test("invalid readiness timeout does not start containers", async () => {
    await expect(
      runCli(["start", "backend-1", "--wait-timeout", "0"]),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(commandStart).not.toHaveBeenCalled();
    expect(withProjectLock).not.toHaveBeenCalled();
  });

  test("dry-run is read-only and does not acquire a mutation lock", async () => {
    const plan = {
      ok: true,
      stopLayers: [["backend-1"]],
      blockers: [],
    } as unknown as Awaited<ReturnType<typeof commandStopPlan>>;
    vi.mocked(commandStopPlan).mockResolvedValue(plan);
    await runCli(["stopall", "--dry-run", "--json"]);
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      command: "stopall",
      data: plan,
    });
    expect(commandStopAll).not.toHaveBeenCalled();
    expect(withProjectLock).not.toHaveBeenCalled();
  });

  test("blocked plan has nonzero exit and false JSON success", async () => {
    vi.mocked(commandStopPlan).mockResolvedValue({
      ok: false,
      blockers: [{ code: "previous-stop", message: "exit137" }],
    } as Awaited<ReturnType<typeof commandStopPlan>>);
    await runCli(["stopall", "--dry-run", "--json"]);
    expect(JSON.parse(output).ok).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  test("human plan uses its formatter", async () => {
    const printed = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    vi.mocked(commandStopPlan).mockResolvedValue({ ok: true } as Awaited<
      ReturnType<typeof commandStopPlan>
    >);
    vi.mocked(formatStopPlan).mockReturnValue(["Layer1: backend-1"]);
    await runCli(["stopall", "--dry-run"]);
    expect(printed).toHaveBeenCalledWith("Layer1: backend-1");
  });

  test("diagnose resolves managed names and can suppress logs", async () => {
    vi.mocked(loadStateReadOnly).mockResolvedValue({
      version: 1,
      instances: [
        {
          id: "backend-1",
          serviceName: "backend-1",
          serverName: "example-backend-1",
        },
      ],
    } as RuntimeState);
    await runCli(["diagnose", "example-backend-1", "--tail", "0", "--json"]);
    expect(collectStopDiagnostics).toHaveBeenCalledWith(project, {
      services: ["backend-1"],
      tail: 0,
    });
    expect(withProjectLock).not.toHaveBeenCalled();
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      command: "diagnose",
      data: diagnostics,
    });
  });

  test("diagnose accepts an infrastructure service", async () => {
    await runCli(["diagnose", "collector", "--json"]);
    expect(collectStopDiagnostics).toHaveBeenCalledWith(project, {
      services: ["collector"],
      tail: 20,
    });
  });

  test("stopall failure carries diagnostics without changing exit status", async () => {
    vi.mocked(commandStopAll).mockRejectedValue(
      new StopFailure("stop failed", ["backend-1"]),
    );
    await main(["--project", "/project", "stopall", "--json"]);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      command: "stopall",
      error: { message: "stop failed", diagnostics },
    });
    expect(process.exitCode).toBe(1);
    expect(collectStopDiagnostics).toHaveBeenCalledWith(project, {
      services: ["backend-1"],
      since: expect.any(String),
    });
  });

  test("previous stop failure reads earlier event history", async () => {
    vi.mocked(commandStopAll).mockRejectedValue(
      new StopFailure("previous failure", ["backend-1"], true),
    );
    await main(["stopall", "--json"]);
    expect(collectStopDiagnostics).toHaveBeenCalledWith(project, {
      services: ["backend-1"],
      since: undefined,
    });
  });

  test("unavailable diagnostics retain the original failure", async () => {
    vi.mocked(commandStopAll).mockRejectedValue(
      new StopFailure("original failure", ["backend-1"]),
    );
    vi.mocked(collectStopDiagnostics).mockRejectedValue(
      new Error("daemon unavailable"),
    );
    await main(["stopall", "--json"]);
    expect(JSON.parse(output).error).toEqual({
      message: "original failure",
      diagnosticsWarning:
        "Shutdown diagnostics unavailable; the original failure is retained.",
    });
    expect(process.exitCode).toBe(1);
  });

  test("normal stopall success supports JSON", async () => {
    await runCli(["stopall", "--json"]);
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      command: "stopall",
      data: { stopped: true },
    });
  });
});

describe("manifest CLI", () => {
  const report = {
    serverType: "spawn",
    files: [
      { path: "config.yml", source: "data:spawn", sha256: "a".repeat(64) },
      {
        path: "plugins/alpha.jar",
        source: "plugins:layer:base",
        sha256: "b".repeat(64),
      },
    ],
  };

  test("reads without a mutation lock and emits one JSON document", async () => {
    vi.mocked(describeSourceManifest).mockResolvedValue(report);
    await runCli(["manifest", "spawn", "--json"]);
    expect(withProjectLock).not.toHaveBeenCalled();
    expect(describeSourceManifest).toHaveBeenCalledWith(project, "spawn");
    expect(JSON.parse(output)).toEqual({
      schemaVersion: 1,
      ok: true,
      command: "manifest",
      data: report,
      warnings: [],
    });
  });

  test("prints one line per file", async () => {
    vi.mocked(describeSourceManifest).mockResolvedValue(report);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runCli(["manifest", "spawn"]);
    expect(log.mock.calls).toEqual([
      [`${"a".repeat(64)}  config.yml  data:spawn`],
      [`${"b".repeat(64)}  plugins/alpha.jar  plugins:layer:base`],
    ]);
  });

  test("source errors exit with status 1", async () => {
    vi.mocked(describeSourceManifest).mockRejectedValue(
      new PapucsError(
        "Plugin file 'alpha.jar' listed in a was not found in b.",
      ),
    );
    await main(["manifest", "spawn", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      command: "manifest",
      data: null,
    });
  });
});
