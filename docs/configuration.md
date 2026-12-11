# Configuration

## `papucs.yml`

`version` must be `1`. All configured paths are relative to the directory
containing `papucs.yml` and may not escape that directory.

| Field                            | Meaning                                                    |
| -------------------------------- | ---------------------------------------------------------- |
| `project`                        | Filesystem-safe project name and Compose project prefix    |
| `runtime.dir`                    | Generated local runtime directory                          |
| `sources.layers`                 | Reusable source layer directory                            |
| `sources.servers`                | Server type directory                                      |
| `compose.file`                   | User-owned infrastructure Compose file                     |
| `compose.shared_server_template` | Default workload Compose template                          |
| `build.dockerfile_template`      | Default Dockerfile template                                |
| `build.image`                    | Output image repository template                           |
| `build.tags`                     | One or more output tag templates                           |
| `plugins.dir`                    | Optional shared directory for listed plugin files          |
| `preserve_paths`                 | Runtime paths preserved during rebuild and ignored by sync |
| `replaceable_text_extensions`    | Files eligible for `${ENV_KEY}` replacement                |
| `diff`                           | Optional runtime configuration comparison settings         |

Canonical YAML fields use `snake_case`.

## Runtime configuration diff

The optional project-level `diff` block configures `papucs diff`. Omitting it
uses these defaults:

```yaml
diff:
  include_runtime: []
  exclude: []
  changes: [files, keys, values, types]
```

Every supported configuration file in the server's effective source manifest is
selected automatically, whether or not it matches `include_runtime`.
`include_runtime` adds runtime files to inspect when no source file exists.
`exclude` removes matching paths from both sets and always takes precedence. The
effective manifest contains only the selected server's layers and `data/`
overrides, not files belonging exclusively to other server types.

For example, discover additional files under plugins whose directory names start
with `example-`, while ignoring a runtime data file:

```yaml
diff:
  include_runtime:
    - "plugins/example-*/**"
  exclude:
    - "**/userdata.yml"
  changes: [files, keys, values, types]
```

This discovers a runtime-only
`plugins/example-travel/translation/en/messages.yml`, including when its entire
translation directory is absent from the sources. A source `server.properties`
is still checked even though it does not match the plugin pattern. The sample
patterns are project choices, not built-in defaults.

Glob expressions must be complete within each `/`-separated path segment; brace
or extglob alternatives cannot span directory separators. Patterns are
case-sensitive globs against paths relative to the runtime data root, using `/`
on every platform. `*` matches within a path segment, `**` matches across
directories, and `?` matches one character within a segment. Use the separate
`exclude` list for exclusions; leading `!` negation is not supported. Absolute
paths, `..` path segments and backslash separators are rejected. Wildcards also
match hidden entries. Patterns do not change source-layer resolution or copy any
files.

Only `.yml`, `.yaml`, `.json`, `.toml` and `.properties` files are compared.
JARs, world data and other extensions are skipped even when a pattern matches.
`preserve_paths` controls rebuild/sync behavior independently and does not
exclude files from a diff. `replaceable_text_extensions` controls environment
replacement independently; the diff applies replacement to eligible source files
in memory before parsing them.

The `changes` list selects finding categories:

| Category | Reported difference                                               |
| -------- | ----------------------------------------------------------------- |
| `files`  | A whole file is missing from either source or runtime             |
| `keys`   | A mapping key is missing from either source or runtime            |
| `values` | A scalar value or list content/order differs                      |
| `types`  | A value changes type, such as string to number or mapping to list |

A whole-file finding does not also report all of its missing keys. A type change
is reported as `types`, rather than duplicated under `values`. Removing a
category only hides its findings; it does not hide parsing or file-reading
errors. An empty `changes` list still validates the selected files.

### Comparison rules

All supported files are decoded as UTF-8. YAML uses version 1.2 semantics. YAML,
JSON and TOML mappings are compared by decoded keys and values, independent of
key order. Comments and syntax-only formatting are ignored where the format
permits them. Lists retain their order; changing list content produces a value
finding for that list.

For example, YAML `title: 'Spawn'` and `title: "Spawn"` are equivalent. A quoted
`"10"` remains distinct from the number `10`; a missing key remains distinct
from an existing `null`. Whitespace inside a string and decoded escape sequences
are part of the value. Large integers and TOML date/time values must remain
distinguishable; an unsupported or invalid representation is an error, not
permission to silently compare rounded values.

Java properties keys and values are strings. Its escape sequences, Unicode
escapes, separators and continued lines are decoded before comparison. Repeated
keys use the final value in file order. Quotes are literal content:
`title='Spawn'` differs from `title="Spawn"`. An inline `#` is also value
content, not a trailing comment.

Invalid syntax, duplicate YAML/JSON/TOML keys, unsupported YAML tags and
selected symbolic links fail the check. No text comparison fallback treats an
unparseable file as equal. See the
[CLI reference](cli.md#compare-runtime-configuration) for target selection,
report fields and exit codes.

## Server definition

`servers/spawn/spawn.yml`:

```yaml
name: spawn
image: itzg/minecraft-server:stable-java24-graalvm
compose_service: minecraft
instance_name: "%project%-%server_type%-%index%"
papucs_port_base: 25565
actions_build: true

build:
  image: "ghcr.io/example/special-%server_type%"
  tags: ["%ref%", "%sha%"]
  runtime_script: scripts/spawn-runtime.sh

layers:
  - base
  - local-tools --skip-build
```

Required fields:

- `name`
- `image`
- `compose_service`
- `instance_name`, containing exactly one `%index%`
- `papucs_port_base`, an integer from `1` to `65535`

`--skip-build` keeps a layer and its nested layers in local runtimes but removes
that reference's entire subtree from image build contexts.

### Image runtime script

The optional server `build.runtime_script` selects the startup script packaged
with that server's image. Its path is relative to the project root containing
`papucs.yml`, not the server definition directory. It must identify an existing
file inside the project. Absolute paths and paths escaping the project root are
rejected by `config validate`, `doctor`, and `build`, including
`build --dry-run`.

When omitted, Papucs uses `scripts/papucs-runtime-replace.sh` as before. There
is no project-level `build.runtime_script` field or automatic server-local
script discovery. A server with an explicit script does not require the default
script; other server types still use their own selected or default script.

Papucs always copies the selected file into the build context as
`papucs-runtime-replace.sh`. In a `Dockerfile.template`, `%runtime_script%`
resolves to this stable context filename, never to the source path:

```dockerfile
FROM %build_from%
COPY %runtime_script% /usr/local/bin/spawn-runtime.sh
RUN chmod +x /usr/local/bin/spawn-runtime.sh
ENTRYPOINT ["/usr/local/bin/spawn-runtime.sh"]
CMD ["/start"]
```

A CLI without this placeholder rejects the template instead of silently building
it with the default script. The existing `papucs-interpolate.env` and
`replaceable_extensions.txt` build-context files remain available. The custom
script decides whether and how to use them; Papucs does not execute it during
the build or impose the default adapter's Perl contract on it. Ensure its
interpreter and any required tools exist in the base image.

This setting affects image packaging only. It does not change local Compose
entrypoints, mounts, synchronization, or runtime-data preservation. Configure
local startup behavior explicitly in the server's Compose template when needed.

### Ports

Every server definition must set `papucs_port_base` at the top level:

```yaml
name: spawn
image: itzg/minecraft-server:stable-java24-graalvm
compose_service: minecraft
instance_name: "%project%-%server_type%-%index%"
papucs_port_base: 25565
```

Papucs calculates `PAPUCS_PORT` as `papucs_port_base + instance_index - 1`. For
this example, instances `1`, `2`, and `3` receive ports `25565`, `25566`, and
`25567`. Use separate port ranges for different server types; Papucs does not
search for a free port or skip occupied ports.

An explicit `PAPUCS_PORT_<index>` environment value overrides the calculated
port for that instance; `PORTS_<index>` is a fallback alias. For example,
`PAPUCS_PORT_2=26000` in the project or server `.env` assigns port `26000` to
instance `2`. These overrides can also be set in `interpolate_variables`. The
top-level `papucs_port_base` remains required even when an explicit
instance-port override is present.

To migrate existing configurations, move the base port from
`interpolate_variables.PAPUCS_PORT_BASE` or `.env` into top-level
`papucs_port_base` in each server YAML file. `PAPUCS_PORT_BASE`, `PORT_BASE`,
and `<SERVER_TYPE>_PORT_BASE` environment variables no longer configure the base
port. Configurations missing `papucs_port_base` fail validation.

### Runtime dependencies

An optional `depends_on` list declares providers needed by a managed workload:

```yaml
depends_on:
  - service: database
    condition: service_healthy
  - server: gateway
    condition: service_healthy
```

Each entry has exactly one target:

- `service`: an exact service key from the root or server Compose templates.
- `server`: a server type with exactly one existing or planned managed instance.
- `instance`: an exact managed instance ID, such as `gateway-2`.

`condition` defaults to `service_started`. `service_healthy` and
`service_completed_successfully` have the standard Compose meanings. A healthy
provider must define a healthcheck. Papucs merges declarations with the
service's existing Compose `depends_on`; incompatible duplicate definitions are
rejected.

Dependencies resolve to generated Compose service keys, not container names.
Missing providers, ambiguous server selections, self-dependencies, and cycles
fail before workloads are stopped or started. Provider instances are not created
implicitly: include their server types in the same `up` command, or create them
first. The full `up` batch is planned before startup, so argument order does not
determine dependency order.

The resulting graph controls startup and shutdown. Providers start first and
consumers stop first. Independent services within a graph layer may run
together. Papucs does not infer dependencies from server names, plugins, or game
modes.

### Restartall exclusions

To keep local infrastructure running during `papucs restartall`, set the boolean
`x-papucs.restartall` extension on each Compose service:

```yaml
services:
  mongodb:
    image: mongo:8
    x-papucs.restartall: false
  mariadb:
    image: mariadb:11
    x-papucs.restartall: false
  redis:
    image: redis:7
    x-papucs.restartall: false
```

The nested form is equivalent and can be combined with environment injection:

```yaml
services:
  minecraft:
    x-papucs:
      inject_environment: true
      restartall: false
```

Use this on services in the root `docker-compose.yml`, shared server template,
or a server-specific `docker-compose.yml`. On a primary server-template service,
the setting applies to every managed instance of that server type. Papucs reads
the current template on each `restartall`; excluded instances retain their
runtime files, cache, and saved instance state. This is a Compose extension, not
a top-level server YAML field.

Omitting the setting or using `true` includes running services. Values must be
YAML booleans, not strings such as `"false"`. If both forms are specified, their
values must agree. Excluded running providers remain available to restarted
consumers; previously stopped services remain stopped. An excluded
`service_healthy` provider must already be healthy. An excluded running
`service_completed_successfully` provider is allowed to finish, and its exit is
verified before any selected service is stopped. If an excluded running consumer
depends on a selected provider, directly or indirectly, Papucs refuses the
restart before stopping anything. Exclude the providers too, or stop the
consumer explicitly first. The setting does not affect other lifecycle commands.

## Layer definition

Each layer requires `_layer.yml` with a `name` matching its directory name. An
optional `layers` list includes other reusable layers using the same syntax as a
server definition. For example, `layers/network/_layer.yml`:

```yaml
name: network
layers:
  - base
  - shared-plugins
  - local-tools --skip-build
```

A server can then select the bundle:

```yaml
layers:
  - network
  - spawn-overrides
```

Layer names resolve under the configured `sources.layers` directory, including
references declared inside another layer. In this example, `base` resolves to
`layers/base`, not `layers/network/base`.

Papucs recursively applies listed layers in order, then the containing layer's
own files. Here, `base`, `shared-plugins`, and `local-tools` are applied before
`network`, followed by `spawn-overrides`. Each of those layers may include
further layers, which are applied before its own files. Later files override
earlier files, and the server's `data` directory is applied last. `_layer.yml`
is metadata and is not copied into runtime or build data.

Repeated or shared references are applied at every occurrence; they are not
deduplicated. `--skip-build` affects only the flagged reference and its subtree
during image builds. An unflagged reference to the same layer elsewhere still
includes it. Local runtimes and synchronization include flagged layers.

Validation rejects missing `_layer.yml`, mismatched names, invalid `layers`
lists, and circular references, reporting the cycle's layer chain.

## Plugin lists

A project can keep plugin files in one shared directory and select them per
layer and server instead of copying them into each source layer. Set the
directory in `papucs.yml`:

```yaml
plugins:
  dir: plugin-jars
```

Then list file names in `_layer.yml` or the server definition:

```yaml
# layers/shared-plugins/_layer.yml
name: shared-plugins
plugins:
  - alpha.jar
  - beta.jar

# servers/spawn/spawn.yml
layers:
  - shared-plugins
plugins:
  - gamma.jar
```

Each listed file is added to the effective source manifest as `plugins/<name>`,
with the contents of `<plugins.dir>/<name>`. A server receives the union of its
own list and the lists of every layer it applies, directly or through nested
layers. A layer's list is applied together with that layer's own files, in the
same order, and the server's list follows its `data` directory. `--skip-build`
removes a layer's list from image builds together with its files; local runtimes
and synchronization keep it. Every command that reads the manifest uses the
result, including `up`, `restart`, `rebuild`, `dev`, `sync`, `status`, `build`,
`diff`, `config validate`, `doctor` and `manifest`. `diff` does not compare
plugin files, because they are not configuration files.

Rules:

- Names are plain file names: they contain no `/` or `\`, and are not `.` or
  `..`.
- `plugins.dir` is relative to the project root, stays inside it and may not
  contain a symbolic link. Listed files must be regular files, not links.
- A list requires `plugins.dir`. `plugins.dir` without lists is allowed.
- A name may appear only once in a server's effective chain. A layer applied
  more than once declares its list once.
- A listed name may not also exist as a physical `plugins/<name>` file in an
  applied layer or the server's `data` directory.
- Files in `plugins.dir` that no server lists are reported by `doctor` as a
  warning.

Validation fails before any file, runtime or image is changed, naming the
declaring file:

```text
Plugin list in layers/base/_layer.yml requires plugins.dir in papucs.yml.
Plugin file 'alpha.jar' listed in layers/base/_layer.yml was not found in plugin-jars.
Plugin file 'alpha.jar' is listed twice in layers/base/_layer.yml.
Plugin file 'alpha.jar' is listed in both layers/base/_layer.yml and servers/spawn/spawn.yml.
Plugin file 'alpha.jar' listed in layers/base/_layer.yml conflicts with servers/spawn/data/plugins/alpha.jar.
Plugin file 'alpha.jar' in plugin-jars must be a regular file.
```

Use `papucs manifest <type> --json` to inspect the resulting file set.

## Placeholders

Instance names can use `%project%`, `%server_type%`, `%index%`, and scalar
top-level server fields.

Build image and tag templates also receive:

- `%ref%`
- `%sha%`
- `%github_owner%`

`%ref%` is normalized to a Docker-tag-safe value when used by the image build
pipeline. For example, `feature/network` becomes `feature-network`.

- `%build_from%`
- `%runtime_script%`: the selected script's build-context filename,
  `papucs-runtime-replace.sh`

`%github_owner%` reads `GITHUB_REPOSITORY_OWNER` or `GHCR_OWNER`.

Compose templates receive reserved `${PAPUCS_*}` values:

- `PAPUCS_INSTANCE_ID`
- `PAPUCS_INSTANCE_NAME`
- `PAPUCS_INSTANCE_INDEX`
- `PAPUCS_SERVER_TYPE`
- `PAPUCS_DATA_PATH`
- `PAPUCS_PORT`
- `PAPUCS_HOST_UID`
- `PAPUCS_HOST_GID`

Add `x-papucs: { inject_environment: true }` to the primary service to inject
the merged environment. Explicit Compose environment values win.

On Linux, `PAPUCS_HOST_UID` and `PAPUCS_HOST_GID` default to the current host
user and group. Other platforms default to `1000`. Set either value in `.env`
when a rootless or remote Docker daemon requires a different mapping.

## Environment precedence

1. project `.env`
2. `servers/<type>/.env`
3. server `interpolate_variables`
4. reserved Papucs instance values

`.env` is local and should remain gitignored. `.env.example` is versioned.
