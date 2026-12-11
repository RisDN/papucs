# Changelog

All notable changes follow semantic versioning.

## 0.9.0

- Add optional `plugins.dir` in `papucs.yml` and `plugins` lists in layer and
  server definitions. Listed files from the shared directory are installed as
  `plugins/<name>` by every manifest-based command; layer lists follow layer
  order and `--skip-build`.
- Reject missing files, repeated names, lists without `plugins.dir`, invalid
  names, symbolic links and physical `plugins/<name>` files that compete with a
  listed file before any runtime, cache or image change.
- Add read-only `manifest <type> [--json]`, reporting each effective file's
  path, source and SHA-256 in stable path order.
- Validate every selected server type before the first image of a multi-type
  `build`.
- Warn in `doctor` about files in `plugins.dir` that no server lists.
- A `plugins` key in `_layer.yml` or a server definition is now validated as a
  plugin list; projects without `plugins.dir` are otherwise unchanged.
- Update development dependencies to clear release audit findings.

## 0.8.0

- Add read-only `diff` for YAML, JSON, TOML and Java properties configuration,
  comparing managed runtimes with interpolated, effective project sources.
- Support additional runtime discovery globs, shared exclusions and selectable
  file, key, value and type differences without reporting configuration values.
- Add `--runtime-dir`, stable JSON reports and `--check` for automated checks;
  inspection failures always produce a nonzero exit status.
- Keep configuration and runtime-state parse errors free of source excerpts.
- Update schema validation and test dependencies to clear release audit
  findings.

## 0.7.0

- Add optional server `build.runtime_script` overrides for project-relative
  startup scripts while retaining the existing default adapter.
- Add the `%runtime_script%` Dockerfile template placeholder for the selected
  script's stable build-context filename.
- Validate explicit script paths and file existence consistently in
  `config validate`, `doctor`, and image builds, without requiring custom
  scripts to use the default adapter's Perl contract.

## 0.6.0

- Add `start` to recover existing containers and their dependencies without
  rebuilding runtime data, with bounded readiness waits and JSON output.
- Add read-only `diagnose` reports and automatic stop-failure diagnostics with
  Docker signal/exit evidence, configured timeouts and bounded, redacted logs.
- Add `stopall --dry-run` with dependency layers, blockers and source/generated/
  actual lifecycle setting comparisons. Add JSON output for `stopall`.
- Handle absent Docker healthcheck fields when verifying container state.
- Avoid repeated scans of long tokens while redacting diagnostic logs.
- Add an isolated Docker lifecycle regression covering retained runtime data,
  forced-stop evidence, dependency protection and recovery through complete
  cleanup.

## 0.5.0

- Add service-level `x-papucs.restartall: false` and nested
  `x-papucs: { restartall: false }` Compose extensions to exclude infrastructure
  and managed workloads from `papucs restartall`.
- Read current restart policies on every invocation, preserving excluded
  instances' runtime files, sync cache, and saved state.
- Keep excluded providers running and reject restarts that would interrupt a
  running excluded consumer's dependencies before stopping any service.
- Update development test tooling and source-map dependencies to clear release
  audit findings.

## 0.4.0

- **Breaking:** Require top-level `papucs_port_base` in every server YAML file,
  as an integer from `1` to `65535`. Replace `PAPUCS_PORT_BASE`, `PORT_BASE`,
  and `<SERVER_TYPE>_PORT_BASE` environment settings with this field.
  Per-instance `PAPUCS_PORT_<index>` and `PORTS_<index>` overrides remain
  supported, but do not replace the required base.

## 0.3.0

- Allow layers to include other layers through `_layer.yml` with recursive,
  ordered overrides, subtree build exclusions, and cycle validation.

## 0.2.0

- Add configurable server `depends_on` declarations targeting infrastructure
  services, server types, or exact managed instances, with Compose readiness
  conditions.
- Plan complete `up` batches before resolving dependencies or writing runtime
  data; reject missing, ambiguous, conflicting, and cyclic dependencies.
- Stop consumers before providers and verify each dependency layer has exited.
  Retain runtime state and running providers after a failed or unproven stop.
- Restart running workloads in two phases: stop all consumers before providers,
  then start providers before consumers. Previously stopped workloads stay
  stopped.
- Refuse targeted provider removal, restart, or rebuild while dependents run.
- Prevent implicit provider recreation during targeted startup and exclude
  Compose one-off containers from managed service inventory.
- Document dependency configuration, shutdown checks, and lifecycle migration.
- Update compatible development dependency patches to resolve high-severity
  audit findings.

## 0.1.2

- Add `papucs attach <instance>` for attaching to managed Docker containers by
  instance name.
- Refresh development dependencies to patched versions.

## 0.1.1

- Restore clean runtime replacement for `up`, `rebuild`, and `restart`.
- Preserve configured runtime-owned paths during clean replacement.
- Preserve the Minecraft container cache in newly initialized projects.
- Map Minecraft container writes to the host user on Linux.

## 0.1.0

- Node.js 22+ local-development CLI.
- Explicit `papucs.yml` project contract.
- Layer/server materialization, sync, lifecycle, and safe project-scoped stop.
- OCI image build, JSON output, push, and GHCR workflow generation.
- `create-papucs` initializer with a clean Minecraft template.
- Windows, macOS, and Linux package/test matrix.
