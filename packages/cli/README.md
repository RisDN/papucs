# papucs

Local-first Minecraft server development and OCI image build CLI.

```bash
npm install --save-dev papucs
npx papucs doctor
npx papucs dev spawn
```

Keep a Compose service running during `papucs restartall`:

```yaml
services:
  database:
    image: mongo:8
    x-papucs.restartall: false
```

The nested form `x-papucs: { restartall: false }` is also supported in root,
shared, and server-specific Compose templates. Omitted flags default to `true`.
Other lifecycle commands are unaffected. A restart is refused before stopping
services if an excluded running consumer depends on a selected provider.

Recover an existing stopped instance without rebuilding its runtime files:

```bash
npx papucs start spawn-1
npx papucs stopall --dry-run
npx papucs diagnose spawn-1 --json
```

`start` includes existing dependencies and fails before mutation if required
containers or managed runtime data are missing. The shutdown preview compares
source, generated Compose and Docker lifecycle settings. Diagnostics include
bounded, redacted logs and available Docker event evidence; review before
sharing.

Select a custom image startup script in a server definition:

```yaml
build:
  runtime_script: scripts/spawn-runtime.sh
```

The path is relative to the project root and must name an existing file inside
it. Omit the field to keep `scripts/papucs-runtime-replace.sh`. The selected
file is packaged as `papucs-runtime-replace.sh` in the image build context; use
`COPY %runtime_script% /runtime.sh` in the Dockerfile template and configure its
entrypoint. Local Compose startup and data-preservation behavior are unchanged
by this setting.

Compare a managed instance's runtime configuration with its current sources:

```bash
npx papucs diff spawn-1
npx papucs diff spawn-1 --check --json
npx papucs diff spawn-1 --runtime-dir .persistent/spawn-1
```

The command reads YAML, JSON, TOML and Java properties without modifying source,
runtime, cache or state files. It does not require Docker. `--check` exits `1`
when selected differences exist; normal reports exit `0` for differences. Read
or parse errors always fail the check. A saved managed instance is required even
when a runtime directory is supplied; relative directories resolve from the
project root.

Source configuration files are checked automatically. To discover files created
only at runtime, add project-specific patterns in `papucs.yml`, for example:

```yaml
diff:
  include_runtime: ["plugins/example-*/**"]
  exclude: ["**/userdata.yml"]
  changes: [files, keys, values, types]
```

Both pattern lists default to empty; all four categories are enabled by default.
Patterns use `/` and are case-sensitive. Exclusions apply to source and runtime
candidates. Reports identify files and keys without printing configuration
values. They compare current sources, not a historical startup snapshot.

Keep plugin files in one shared directory and list them per layer or server:

```yaml
# papucs.yml
plugins:
  dir: plugin-jars

# layers/shared-plugins/_layer.yml or servers/spawn/spawn.yml
plugins:
  - alpha.jar
```

Each listed file is installed as `plugins/<name>`. Missing files, repeated names
and a physical `plugins/<name>` in an applied layer or server `data` fail
validation before anything changes. `npx papucs manifest spawn --json` lists the
effective files with their sources and SHA-256 hashes.

See the [full documentation](https://github.com/RisDN/papucs#readme).

Requires Node.js 22+ and Docker Compose. MIT licensed.
