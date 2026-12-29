# Repository Guidelines

## Project Structure

RubricDesk is a local-first workbench for quick decisions, reusable templates, and batch evaluation.

- `src/` contains the React UI. Workflow steps live in `src/components/Step*.tsx`, API calls in `src/api.ts`, and global styles in `src/index.css`.
- `server/index.ts` starts Express. Add input formats in `server/parsers/`, rule suggestions in `server/recommender/`, and model integrations in `server/adapters/`. Batch execution lives in `server/engine/`.
- `shared/types.ts` defines client and server contracts. `shared/providerCatalog.generated.ts` is an auto-generated provider catalog; avoid manual edits.
- `src-tauri/` contains the Rust desktop shell. Use synthetic files in `samples/` for manual import checks.

## Development and Build Commands

Use Node.js 22.12 or newer. Run these commands from the repository root.

- `npm ci` installs the locked dependencies; use `npm install` only when changing dependencies.
- Do not add Dependabot version-update configuration. Review and update dependencies deliberately before releases; keep vulnerability checks and locked installs.
- `npm run dev` starts Express and Vite. Open `http://localhost:5173`. Vite proxies `/api` to port 3052 by default.
- `npm run typecheck` checks both TypeScript configurations without emitting files.
- `npm run verify:i18n` checks the localized UI message catalog and its coverage.
- `npm run build` writes the web app to `dist/` and compiled server code to `dist-server/`.
- `npm start` runs the compiled server after a build.
- `npm run tauri:dev` starts the source-mode desktop shell. Its dev-only configuration excludes the release runtime resources, so it does not require staging a package first.

## Coding Style

Use strict TypeScript, two-space indentation, single quotes, and semicolons. Use PascalCase for components and types, and camelCase for functions and module files such as `payloadBuilder.ts`. Include `.js` extensions in relative server imports. Follow nearby formatting because the project has no dedicated lint or format script.

## Testing

Before opening a PR, run `npm run typecheck`, `npm run verify:i18n`, `npm run build`, and `npm run verify:synthetic`. The last command runs `scripts/verify-synthetic.ts` with Node strict assertions, a temporary SQLite database, and a local mock adapter. Add regression cases there using synthetic inputs and explicit expected results. No numeric coverage threshold is configured. Do not run `scripts/verify-presets.ts` in CI: it calls a real paid model.

For desktop changes on Windows x64, run `npm run tauri:build:ci` using the locked Tauri CLI. It builds and stages the exact runtime before producing the NSIS installer. Then run `node scripts/verify-desktop-runtime.mjs --installer` (requires 7-Zip, included on GitHub Windows runners; extracts the actual package without installing it), `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, and `cargo test --locked --manifest-path src-tauri/Cargo.toml`. To check native code without packaging, first build and stage the desktop runtime with `npm run build` and `node scripts/stage-desktop-runtime.mjs`, then run `cargo check --release --locked --manifest-path src-tauri/Cargo.toml`.

CI uses locked dependencies, Node 26, a Linux web verification job followed by a Windows x64 desktop packaging job. Clippy runs with the dev-only configuration before staging, so missing release resources cannot break a source-mode build. Only successful native checks may upload an unsigned installer as a temporary CI artifact. A stable version tag invokes the same CI as a reusable workflow and publishes only the exact Windows x64 installer whose extracted runtime and SHA-256 were verified. Release notes are prepared in a GitHub draft, not committed as per-version files. The workflow preserves a nonempty draft body and verifies the tag, draft identity and remote asset digests before publication. Ordinary main/PR CI never publishes; untested platforms and automatic updates are not promised. Platform scope is recorded in `.desktop-policy.json`.

Keep API keys and local `data/` files out of commits. Preserve read-only source snapshots and apply redaction only to outbound copies.

## Commits and Pull Requests

Use a one-line English Conventional Commit title, such as `feat: add CSV import previews`. Keep each commit focused. In the PR, describe the behavior change, link related issues, report verification results, and include screenshots for visible UI changes.
