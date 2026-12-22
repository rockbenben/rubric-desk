# Repository Guidelines

## Project Structure

DecisionDesk is a local-first workbench for quick decisions, reusable templates, and batch evaluation.

- `src/` contains the React UI. Workflow steps live in `src/components/Step*.tsx`, API calls in `src/api.ts`, and global styles in `src/index.css`.
- `server/index.ts` starts Express. Add input formats in `server/parsers/`, rule suggestions in `server/recommender/`, and model integrations in `server/adapters/`. Batch execution lives in `server/engine/`.
- `shared/types.ts` defines client and server contracts. Regenerate `shared/providerCatalog.generated.ts` from upstream `web-tools-by-ai` using `yarn sync:providers --consumer=material-desk`. Avoid manual edits.
- `src-tauri/` contains the Rust desktop shell. Use synthetic files in `samples/` for manual import checks.

## Development and Build Commands

Use Node.js 22.12 or newer. Run these commands from the repository root.

- `npm install` installs dependencies.
- `npm run dev` starts Express and Vite. Open `http://localhost:5173`. Vite proxies `/api` to port 3052 by default.
- `npm run typecheck` checks both TypeScript configurations without emitting files.
- `npm run build` writes the web app to `dist/` and compiled server code to `dist-server/`.
- `npm start` runs the compiled server after a build.

## Coding Style

Use strict TypeScript, two-space indentation, single quotes, and semicolons. Use PascalCase for components and types, and camelCase for functions and module files such as `payloadBuilder.ts`. Include `.js` extensions in relative server imports. Follow nearby formatting because the project has no dedicated lint or format script.

## Testing

Before opening a PR, run `npm run typecheck`, `npm run build`, then `npm run verify:synthetic`. The last command runs `scripts/verify-synthetic.ts` with Node strict assertions, a temporary SQLite database, and a local mock adapter. Add regression cases there using synthetic inputs and explicit expected results. No numeric coverage threshold is configured.

Keep API keys and local `data/` files out of commits. Preserve read-only source snapshots and apply redaction only to outbound copies.

## Commits and Pull Requests

Use a one-line English Conventional Commit title, such as `feat: add CSV import previews`. Keep each commit focused. In the PR, describe the behavior change, link related issues, report verification results, and include screenshots for visible UI changes.
