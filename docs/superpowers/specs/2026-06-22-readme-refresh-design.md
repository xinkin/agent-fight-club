# README refresh design

## Goal

Make the repository README accurately describe Agent Fight Club as a working full-stack project with an interactive replay arena, while keeping it concise and useful to a new visitor.

## Structure

1. Open with the seven-day AI paper-trading premise and safety boundary.
2. Summarize the interactive arena and production-minded match engine.
3. Show the current end-to-end architecture, with the frontend consuming the public arena API.
4. Retain practical local setup, environment-variable, migration, and verification instructions.

## Constraints

- Remove all claims that the frontend is deferred or still scaffold content.
- Do not include a project-documents section or links to internal design, implementation-plan, or handoff documents.
- Do not imply that the demo replay is already connected to the live polling API.
- Keep the paper-trading-only disclaimer prominent.
- Do not expose credentials or add deployment claims.

## Validation

- Search the final README for stale `deferred` or scaffold wording.
- Confirm it contains no links into `docs/`.
- Run Markdown-oriented content checks and inspect the final diff.
