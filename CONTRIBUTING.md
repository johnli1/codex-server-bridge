# Contributing

Thanks for contributing to `codex-server-bridge`.

## Local setup

This project intentionally has **zero npm dependencies**.

```bash
npm run check
```

## Ground rules

- Keep the bridge transport on JSON-RPC over `codex app-server`.
- Preserve safety defaults (`interrupt --confirm`, cwd allowlist, active-turn checks).
- Avoid hardcoding local absolute paths.
- Add/update README examples when behavior changes.

## Pull requests

Please include:
- clear user-facing summary
- any command/API contract changes
- verification commands you ran
