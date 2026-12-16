# @lore-vcs/desktop-plugins-sdk

Author-facing SDK for Lore Desktop plugins. It is developed in the Lore Desktop repository under `packages/plugin-sdk` and is not published to npm yet, so plugins are authored inside a checkout of the repository.

> **New to plugin authoring?** Start with the [plugin guide](../../docs/plugins/README.md). It is the narrative guide to what a plugin is, what you can contribute, the manifest, access grants, the lifecycle, and common patterns. This README is the **API reference** for the SDK.

- Types: `PluginActivationContext`, `Disposable`, `LogLevel`, `PluginManifest`
- Runtime: `log.info/warn/error/debug`, plus the namespaces documented below

The SDK runtime is supplied by the host at plugin load time via
`globalThis.__urcMainBridge__` — plugin authors never interact with the bridge
directly.

## Command-Line Interface

`lore-plugin` has four commands: `create` (assumed when none is named),
`build`, `dev` and `pack`. `--help` prints usage and exits.

Inside the repository, build the SDK once with `pnpm build:sdk`. Then `pnpm create:plugin` scaffolds into `packages/plugins/`, and `pnpm build:plugins` builds every in-tree plugin with the same builder as `lore-plugin build`. For a single plugin, run `pnpm exec lore-plugin build` (or `dev`, `pack`) from its folder, or `node packages/plugin-sdk/bin/lore-plugin.mjs <command> <dir>` from the repository root.

Once the package is published to npm, `npx @lore-vcs/desktop-plugins-sdk create` will scaffold a plugin outside the repository. The scaffold then declares the SDK as a devDependency (see [Runtime Model and Dependencies](#runtime-model-and-dependencies)) and wires `build`, `dev` and `package` scripts (`package` runs `lore-plugin pack`; it is not named `pack`, because `pnpm pack` is pnpm's own command).

### create

```bash
lore-plugin [create] [--out-dir <path>] [--help]
```

Scaffolds a new plugin, prompting for its id, shape and slot.

- `--out-dir <path>` — Parent directory to scaffold into. The plugin is written to `<path>/@<scope>/<name>`. A leading `~` is expanded; relative paths resolve against the current directory. Without this flag, the plugin is written to `./<name>` in the current directory.
- `--help` — Print usage and exit.

Outside this repository the scaffold also writes `pnpm-workspace.yaml` (see
**pnpm and esbuild** under `build`) and a `.gitignore` covering `node_modules/`,
`dist/` and the `.dist-*/` staging directories `build` creates beside `dist/`.
Inside the repository both are omitted.

#### Plugin ID

Plugin ids follow the format `@scope/name`, lowercase only. Each segment (scope and name) must start with a letter or digit; `.`, `-`, and `_` are allowed after the first character. The CLI enforces exactly what the app enforces, so a name it accepts will load.

Example: `@acme/my-plugin`

### build

```bash
lore-plugin build [dir] [--no-typecheck]
```

Bundles the plugin in `dir` into `dist/`. `dir` defaults to the current
directory; a leading `~` is expanded and a relative path resolves against the
current directory. `package.json` is validated with the same manifest parser
the app loads plugins with, so a manifest the app would reject fails the build
with that parser's message.

Beyond that parser, `build` applies two checks the host would otherwise only
make at load time:
`engines.lore` must be a valid semver range, and `plugin.main` / `plugin.renderer`
must be `dist/main.js` / `dist/renderer.js` — the paths `build` writes to (a
declared `plugin.renderer` with no `src/renderer.ts(x)` is an error too). It then
type-checks `src/` against the plugin's own `tsconfig.json` through the TypeScript
compiler API with `noEmit` forced; TypeScript is resolved from the plugin's
`node_modules` first (the scaffold adds it as a devDependency), then from the
SDK's own install. Any type error fails the build with tsc-style diagnostics
before anything is written to `dist/`; `build --no-typecheck` skips the check
and bundles anyway. The check needs the TypeScript 5.x compiler API; a plugin
whose `typescript` is 7.x (the current default `pnpm add -D typescript`) resolves
a package with no compiler API, and `build` stops with an error naming that
version and path instead of checking — pin `typescript@5` or pass `--no-typecheck`.
Icons imported from `@epicgames/eds-react/icons/<Name>` are supplied by
the host at runtime — the scaffold lists `@epicgames/eds-react` as a peer and
devDependency for plugins with a renderer, which gives them the types.

Everything goes through esbuild:

- `src/main.ts` → `dist/main.js`, CommonJS for Node. Only the exact `@lore-vcs/desktop-plugins-sdk` root and `electron` are left external — the host supplies both at load time. Everything else is bundled, SDK subpaths such as `@lore-vcs/desktop-plugins-sdk/manifest` included, because the host resolves only the root specifier and the packed zip ships no `node_modules`.
- `src/renderer.tsx` (or `.ts`) → `dist/renderer.js`, `src/pages/*.ts(x)` → `dist/pages/<name>.js`, all ESM for the browser. The specifiers exported from `@lore-vcs/desktop-plugins-sdk/externals` are left external for the host to supply at runtime, and `@epicgames/eds-react/icons/<Name>` imports are rewritten to the `@epicgames/eds-react` barrel.

Icon names are checked against `@epicgames/eds-react` when it is installed in the
plugin's tree, as it is for a scaffolded plugin with a renderer. A hand-written
plugin that has not added the peer/dev dependency pair has no EDS installed, so
`build` emits the import on trust and prints a warning listing the unverified
names — a wrong name fails when the host loads the renderer, with nothing more
to go on.

A `.js.map` is written next to each bundle. The contents of `resources/` are
copied flat into `dist/`, and `vendor/` is copied to `dist/vendor/`. Every tier
is written to a temporary directory beside `dist/` and copied into `dist/` only
once all of them succeeded, so a build that fails in any tier leaves `dist/`
exactly as it was. `build` replaces the outputs it owns — `dist/main.js`,
`dist/renderer.js`, their `.js.map` files and `dist/pages/` —
so a bundle whose source was renamed or deleted does not linger; other files in
`dist/` are kept.

**pnpm and esbuild.** pnpm refuses to run esbuild's install script until it is
approved — a warning on pnpm 10, `ERR_PNPM_IGNORED_BUILDS` with exit 1 on
pnpm 12. The scaffold writes the approval as `pnpm-workspace.yaml` (the
`pnpm` field in `package.json` is no longer read); a hand-written plugin should
run `pnpm approve-builds esbuild`, which writes the same file:

```yaml
allowBuilds:
  esbuild: true
```

### dev

```bash
lore-plugin dev [dir] [--no-typecheck]
```

Runs `build` once, then keeps running: it watches `src/`, `package.json`,
`tsconfig.json`, `resources/` and `vendor/` and rebuilds `dist/` after each
batch of changes (about 150 ms of quiet). A `src/`, `resources/` or `vendor/`
directory created while it runs is picked up and watched from then on, and one
that is removed stops being watched; both trigger a rebuild.
Every rebuild is the whole `build` — manifest checks and the type check in
front, then esbuild — so a new page or `src/renderer.tsx` is picked
up without restarting. A rebuild that fails — manifest checks, type check, or
esbuild in any tier — prints the same diagnostics `build` does and leaves
`dist/` exactly as it was; the loop keeps watching and the next save tries
again. `--no-typecheck` skips the check on every iteration. A first build that cannot start (not a
directory, no `package.json`) exits as `build` would. Ctrl-C stops it.

Pair it with the app: in Lore Desktop, Plugins → Add plugin → **Link a plugin
folder (development)** registers the plugin's folder as a development plugin.
The app watches the linked folder's `dist/` and reloads the plugin in place
after each rebuild, so with `lore-plugin dev` running a save shows up in the
app within seconds, no restart. A bundle that builds but throws when the host
imports it fails there rather than here, so `dev` prints a reminder on start:
load errors show on the plugin's row in the Plugins screen.

### pack

```bash
lore-plugin pack [dir]
```

Zips a built plugin into an archive installable from the app's Plugins screen.
`dir` is resolved and its `package.json` validated exactly as `build` does it.
`dist/` and every entry `plugin.main` and `plugin.renderer` declare must exist
first — a zip that installs but cannot load is worse than a refused pack. A
symbolic link at `dist/`, `README.md`, `package.json`, a declared entry, or at
the output `.zip` path itself is refused — a cloned plugin controls what is on
disk there, and a link would redirect the read or the write outside the plugin
directory.

The archive is written next to `package.json` as
`<scope>-<name>-<version>.zip` and holds exactly `package.json`, `README.md`
(when present) and `dist/**` minus `*.js.map` source maps. `src/` and
`node_modules/` are never included. Re-running overwrites it.

## Runtime Model and Dependencies

An installed plugin carries no `node_modules`. Installing a plugin unzips it and runs no package manager, so a plugin's dependencies exist only at build time.

- **Host-provided packages.** The host supplies the SDK, React, `react-dom` and `@epicgames/eds-react` to renderer code at runtime: renderer bundles leave them as bare imports that the host's import map resolves. Main-side code gets only the SDK root and `electron` from the host: the main bundle leaves the SDK root as a `require` that the host redirects to its own copy, and bundles every other import except Node built-ins such as `node:fs`, SDK subpaths included. Plugins must not bundle their own copies of host-provided packages. The SDK is a devDependency: it provides the `lore-plugin` binary and the types.
- **Everything else is bundled.** `lore-plugin build` bundles every other import into `dist/` with esbuild. Nothing is installed when a user installs the plugin.
- **Runtime files go in `dist/`.** The zip contains only `package.json`, `README.md` and `dist/`. Any file the plugin needs at runtime (data files, `.wasm`, scripts, binaries) must be inside `dist/`, for example by placing it in `resources/`, whose contents `build` copies flat into `dist/` (`resources/data.bin` becomes `dist/data.bin`), or in `vendor/`, copied to `dist/vendor/`. Main-side code finds it with `path.join(__dirname, …)`, because `__dirname` is `dist/` in the main bundle. esbuild cannot follow files a package reads at runtime or `require()` calls with a computed name, so such a package's files must be shipped the same way. Shipping a package in `dist/vendor/` does not make its bare name resolvable: there is no `node_modules`, so the code must load the shipped file by path.
- **No native modules.** Native Node modules (`.node`) are not supported.
- **External programs.** Main-side plugin code has full Node access, so it can spawn external programs. The program must either ship in `dist/` or already be on the user's machine; the host provides no Python or other interpreter. Executables shipped in `dist/` currently lose their executable bit on install.
- **Compiled code.** Use WebAssembly: it is portable and runs in-process.

## Plugin Data Directory

`ctx.pluginDataPath` (main entry only) is the plugin's private directory for
files it owns — caches, indexes, generated artifacts. The host creates it
before `activate()` runs; if it cannot, the plugin is not activated and the
Plugins screen shows why, so `activate()` may rely on the directory existing.

It lives under the app's user-data directory as
`<userData>/plugin-data/<URI-encoded plugin id>` (so `@acme/my-plugin` gets
`.../plugin-data/%40acme%2Fmy-plugin`), by the same rule for bundled,
user-installed and dev-linked plugins. What follows from that:

- It persists across app updates, plugin updates and **uninstall** —
  reinstalling a plugin finds its data where it left it. Remove what you no
  longer want yourself.
- It is **not** inside the plugin folder. Never write next to your `dist/`: in
  a packaged build that is the signed app bundle, and in development it is the
  working tree the app is watching.
- It is not derivable from `ctx.pluginPath`, and `deactivate()` receives only
  `{ log }` — capture `ctx.pluginDataPath` during `activate()` if teardown
  needs it.
- Renderer entries get no filesystem paths at all; do file work in the main
  entry.


## Bridge Namespaces

The `PluginBridge` exposes five namespaces:

| Namespace  | Purpose                                                    |
| ---------- | ---------------------------------------------------------- |
| `data`     | Host-curated data reads (replay-1 subscriptions)           |
| `events`   | Host + cross-plugin event subscriptions; plugin event emit |
| `commands` | Unary (`call`) and streaming (`stream`) command invocation |
| `log`      | Structured logging forwarded to host's electron-log        |

Each namespace is gated by the plugin's `access` grants (see below).

## Access Grants

Every bridge call is gated by a deny-by-default access system. The plugin's
`package.json` manifest declares an `access` array of `<verb>:<key>` strings:

```json
{
  "plugin": {
    "access": [
      "data:repository.branches",
      "events:repository.opened",
      "call:repository.switch",
      "call:plugin:@other/plugin/doThing"
    ]
  }
}
```

Three verbs: `data:`, `events:`, `call:`. Wildcards are trailing `*` only.
Host `call:` keys must be exact (no wildcards); plugin `call:` keys support
only `call:plugin:<id>/*` (whole-suffix). Malformed grants fail the plugin at
load time with an `invalid-access` error.

Without a matching grant, any bridge call throws `GrantDenied`:

```ts
try {
  await data.get("repository.branches");
} catch (err) {
  // GrantDenied: Plugin @acme/hello denied: missing grant
  // "data:repository.branches" (data "repository.branches")
}
```

### `GrantDenied`

```ts
class GrantDenied extends Error {
  readonly pluginId: string;
  readonly grant: string;   // "data:repository.branches"
  readonly verb: "data" | "events" | "call";
  readonly key: string;     // "repository.branches"
}
```

**Across the plugin channel, call errors arrive as strings** — match by
`name` or `message`, not by `instanceof`:

```ts
try {
  await commands.call("plugin:@other/plugin/cmd", args);
} catch (err) {
  if ((err as Error).message.includes("GrantDenied")) {
    // missing grant
  }
}
```

### Own-prefix implicit access

Every plugin implicitly has access to its own `plugin:<self>/` prefix across
all three verbs. You never need to declare grants for your own keys.

### `_`-prefix privacy

Keys starting with `_` are own-plugin-only. Foreign grants naming them fail
at parse time. Wildcards never match them at runtime.

## Plugin Bridge — `data` namespace

Host-curated data reads. `get` is a one-shot read; `on` replays the current
value on subscribe (replay-1) and fires on every subsequent change.

### API

```ts
interface PluginData {
  get<K extends keyof HostData>(key: K): Promise<HostData[K]>;
  get<K extends keyof HostData & keyof HostDataArgs>(
    key: K, args: HostDataArgs[K]
  ): Promise<HostData[K]>;

  on<K extends keyof HostData>(
    key: K, cb: (value: HostData[K]) => void
  ): Disposable;
  on<K extends keyof HostData & keyof HostDataArgs>(
    key: K, args: HostDataArgs[K], cb: (value: HostData[K]) => void
  ): Disposable;
}
```

### Usage

```ts
import { data } from "@lore-vcs/desktop-plugins-sdk";

// One-shot read (requires "data:repository.branches" grant)
const branches = await data.get("repository.branches");

// Replay-1 subscription — fires immediately with current value, then on change
const sub = data.on("repository.branches", (branches) => {
  // handle updated branches
});
// sub.dispose() to unsubscribe
```

### Scope + caveats

- The namespace is scoped to the **active** repo. The plugin sees the repo
  that was current at read time; opening a different repo afterwards does
  NOT auto-update an in-flight handle. Re-read on `repository.opened` if
  you need to track repo transitions.

## Plugin Bridge — `events` namespace

Occurrence surface for host events and cross-plugin events.

### API

```ts
interface PluginEvents {
  on<K extends keyof HostEvents>(
    key: K, cb: (payloads: HostEvents[K][]) => void
  ): Disposable;
  // Escape hatch for cross-plugin keys:
  on<P = never>(
    key: string, cb: (payloads: P[]) => void
  ): Disposable;

  // Bare key required — host auto-prefixes plugin:<self>/
  emit<K extends keyof HostEvents>(
    key: K, payload: HostEvents[K]
  ): void;
  // Escape hatch:
  emit<P = never>(key: string, payload: P): void;
}
```

### Host events

```ts
events.on("repository.opened", (payloads) => { /* { path, name } */ });
events.on("repository.closed", (payloads) => { /* { path } */ });
events.on("repository.changed", (payloads) => { /* { path } */ });
events.on("fs.changed", (payloads) => { /* ... */ });
```

Each handler receives an **array** of payloads — multiple events of the same
type within a 16ms window coalesce. Requires a matching `events:` grant.

### Plugin events — emit (bare key)

```ts
// Emits as "plugin:@acme/hello/branchCreated"
events.emit("branchCreated", { branch: "main" });
```

Passing a `plugin:`-prefixed key to `emit` is a type error (and a runtime
no-op that would produce a double-prefixed key).

### Cross-plugin event subscription

```ts
// Requires "events:plugin:@other/plugin/statusChanged" grant
const sub = events.on("plugin:@other/plugin/statusChanged", (payloads) => {
  for (const p of payloads) { /* ... */ }
});
```

**No replay**: `events.on` never replays past events — you only see what
happens after subscribing (contrast with `data.on`).

**No wake-on-subscribe**: subscribing to a dormant plugin's events does not
activate that plugin.

## Plugin Bridge — `commands` namespace

Unary and streaming command invocations.

### API

```ts
interface PluginCommands {
  call<K extends UnaryHostCommandName>(
    key: K, args: HostCommandArgs<K>, opts?: { signal?: AbortSignal }
  ): Promise<HostCommandResult<K>>;

  stream<K extends StreamingHostCommandName>(
    key: K, args: HostCommandArgs<K>,
    cbs?: { next?(value: HostCommandItem<K>): void; error?(err: Error): void; complete?(): void }
  ): StreamHandle;
}
```

`StreamHandle` is `PromiseLike<void>` (resolves on complete, rejects on error)
with a `cancel()` method.

### Host commands

```ts
// Requires "call:repository.switch" grant
await commands.call("repository.switch", { branch: "main" });
```

### Cross-plugin commands

```ts
// Requires "call:plugin:@other/plugin/doThing" grant
const result = await commands.call("plugin:@other/plugin/doThing", { x: 1 });

// Streaming
const handle = commands.stream("plugin:@other/plugin/streamData", { query: "..." }, {
  next(item) { /* ... */ },
  error(err) { /* ... */ },
  complete() { /* ... */ },
});
// handle.cancel() to abort
```

### The lending rule

**Your commands run with your grants.** When another plugin calls your command,
your handler executes under YOUR plugin's access grants, not the caller's. Use
`ctx.caller` to self-police:

```ts
const domain = defineDomain({
  commands: {
    "plugin:@acme/hello/sensitiveOp": (args, ctx) => {
      if (ctx.caller !== "@trusted/partner") {
        throw new Error("not authorized");
      }
      // runs with @acme/hello's grants
    },
  },
});
```

`ctx.caller` is the claimed identity of the calling plugin (policy-grade, not
proof-grade).

### Wake-on-call

A granted `call:` to a dormant plugin activates it on demand. The host wakes
the target, waits for activation, then dispatches the command. This means
**`activate()` must be context-free** — it may be triggered by a cross-plugin
call, not just by a page mount or app launch.

### Cross-plugin call pipeline check order

gate → existence → errored → no-backend → wake → command lookup → run.

### `CommandInvocationContext`

```ts
interface CommandInvocationContext {
  readonly signal: AbortSignal;
  readonly caller?: string;  // claimed identity of the calling plugin
}
```

## Domains — `defineDomain`

Plugins register commands and events via domains:

```ts
import { defineDomain, payload, type PluginActivationContext } from "@lore-vcs/desktop-plugins-sdk";

export function activate(ctx: PluginActivationContext) {
  const domain = defineDomain({
    events: {
      [`plugin:${ctx.pluginId}/statusChanged`]: payload<{ status: string }>(),
    },
    commands: {
      [`plugin:${ctx.pluginId}/refresh`]: async (args, invCtx) => {
        // invCtx.signal for cancellation, invCtx.caller for identity
        return { refreshed: true };
      },
    },
  });
  ctx.subscriptions.push(ctx.register(domain));
}
```

## Plugin Transport

Each plugin has a dedicated per-plugin `MessagePortMain` between main and
renderer. High-frequency event streams are batched on main. Plugin authors
don't need to think about it — the existing `data.on`, `events.on`, and
`commands.call/stream` APIs work the same way; the transport beneath is what
changed.

The wire envelope (`PortMessage`) is exported from the SDK's barrel as a
type-only export for advanced integrations and tests. The host owns the
producer-side batcher; consumers see the unwrapped payloads as before.

Consumer-side batch-control APIs (`events.on(..., { debounceMs })`,
accumulator handlers) are planned but not available today. For now the
producer-side coalescing is the only batching layer; consumers receive events
at the same cadence as today.

## Error Classes

| Class | When |
| ----- | ---- |
| `GrantDenied` | Bridge call without a matching `data:`/`events:`/`call:` grant |
| `CommandNotFound` | `commands.call/stream` with an unknown command key |
| `CommandNamespaceViolation` | Registering a command outside your `<pluginId>.` namespace |
| `CommandAlreadyRegistered` | Registering the same command key twice |
| `CommandNameInvalid` | Command name doesn't match `<pluginId>.<command>` grammar |
| `ContributionAlreadyRegistered` | Registering a contribution with a duplicate id |
| `BridgeUnavailable` | SDK used outside a host-loaded plugin context |

All error classes are exported from `@lore-vcs/desktop-plugins-sdk`. Across the plugin
channel, errors serialize as strings — match by `name`/`message`, not
`instanceof`.
