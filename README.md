# Lore Desktop

Lore Desktop is a desktop client for [Lore](docs/glossary.md#lore) version control. With it, you can clone, create, or add a Lore repository, browse its files, review and commit changes, work with branches and revisions, and resolve conflicts. The app is built with Electron, React, and TypeScript. It runs on Windows (x64), macOS (Apple silicon), and Linux (x64 or Arm64).

To learn Lore itself, see the [Lore documentation](https://epicgames.github.io/lore/).

## Quick start

You need the Node.js version pinned in `.nvmrc` and pnpm 10.

1. Clone this repository and open a terminal in its root folder.
2. Install dependencies:

   ```bash
   pnpm install
   ```

3. Start the app in development mode:

   ```bash
   pnpm dev
   ```

   The app opens on the **Repositories** page, where you can clone, create, or add a repository. To open a repository directly, pass its path after `--`:

   ```bash
   pnpm dev -- /path/to/repository
   ```

For the full prerequisites, the checks, and building an installer, see [Build and run the app from source](docs/developing/build-and-run-from-source.md).

## Documentation

- [Build and run the app from source](docs/developing/build-and-run-from-source.md) — set up a development environment, run the checks, and build an installer.
- [Lore Desktop documentation](docs/README.md) — the index of user and contributor docs.
- [Glossary](docs/glossary.md) — terms the docs use with a specific meaning.

## Contributing

We welcome contributions. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request, and see [GOVERNANCE.md](GOVERNANCE.md) for how the project makes decisions. To report a security vulnerability, follow [SECURITY.md](SECURITY.md) — don't open a public issue.

## License

Lore Desktop is licensed under the MIT License. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).

Third-party notices are not committed, because the dependencies differ per platform. `scripts/bundle_licenses.mjs` generates them for each build (`pnpm build` runs it, or run `pnpm licenses:generate`), and every installer includes the result as `THIRD_PARTY_LICENSES.txt`, next to `LICENSE` in the installed app. If you distribute your own build, generate the notices for it the same way.
