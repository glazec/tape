## Product Direction

Before building or changing UI, read `DESIGN.md`.

Tape is an internal meeting workspace for capture, review, search, sharing, correction, and follow up.

Prioritize the colleague's task over system details. Use plain language, sensible defaults, progressive disclosure, and truthful status. Keep meeting identifiers, provider metadata, and operational controls hidden unless they help the user complete the current task.

Use Claude as a complementary layer for organization, matching, summaries, suggestions, and defaults. Generated intelligence supports the meeting record and must not obscure the transcript, media, access boundary, or failure state.

## Naming and comments

Name files for the responsibility a caller is looking for. Use one term per domain concept across the UI, services, workers, clients, and tests. Keep framework filenames and external contracts stable.

Name functions for the action and its effect. Reserve `is`, `has`, and `can` for checks and `get`, `list`, and `read` for reads. If a call can claim a bot, register a device, or send mail, make that visible at the call site.

Use names that distinguish states, counts, and units. Prefer `translatedSegmentCount` to `translated` and `startMs` to `start` when the unit matters. Share a rule when its meaning is identical. Keep membership in a transcript generation distinct from completion status.

Use names and small functions to explain what the code does. Keep comments for reasons the code cannot express, such as business exceptions, concurrency guarantees, and platform constraints. Preserve tool directives. When renaming, check callers, tests, and current documentation together.

## Database changes and MCP

For any schema, migration, grant, RLS or database function change, check the impact on MCP reads, uploads and caller isolation. Trace affected fields through `mcp/meeting-note/meeting_sql.py`, `main.py` and `app/api/mcp/`. Preserve the public contract where possible. Update affected projections, SQL_SCHEMA, templates, tools, tests and MCP docs together. Never expose a new column automatically. Keep My notes and private answers excluded.

Run the migrated database check in `docs/testing.md` and the relevant permission tests. Report what changed for MCP or why it is unaffected. Unrelated migrations need no MCP file edits.

## Regression and release checks

When the same class of defect occurs a second time, identify the shared rule and enforce it across all affected modules and entry points as part of the fix. Use a shared implementation, a blocking lint rule, or a required regression test. Verify that the safeguard catches both occurrences.

Group regressions by the behavior they protect. Extend an existing fixture or table first. Add a permanent case when it detects a distinct failure. Run fast combinations locally before pushing. Keep browser exploration weekly and live paid calls opt in. For async work, check lost responses, duplicate delivery and stale writes at the durable boundary.

Before reporting a production release complete, run `npm run verify:production -- <previous-production-sha>` from the clean deployed revision. Verify the changed authenticated behavior separately. Record failed checks and unknowns.

## Documentation Contract

Keep `README.md`, `PRODUCT.md`, `DESIGN.md`, `docs/setup.md`, `docs/testing.md`, the MCP documentation, and recorder documentation aligned with verified code behavior.

Treat dated specifications and plans under `docs/superpowers` as historical records. Add current status context when needed instead of rewriting past decisions.

Verify commands, routes, environment variables, providers, permissions, UI labels, and deployment claims from the repository before documenting them. Use `docs/setup.md` as the canonical environment and deployment guide and `docs/testing.md` as the canonical verification guide.

When helping a user configure providers, explain and collect one provider at a time. Finish the provider decisions before editing configuration or adapters. Never print secrets back to the user.

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->
