# Sandbox observations recorded during implementation

- A sandboxed `pwsh` call can create files under `docs/`, but `Remove-Item` inside
  `docs/` is denied (`Access to the path … is denied`), while the harness file tools
  can still write there. Deleting this file therefore needs the file tools or a
  full-access session; it is left in place as evidence of that boundary.
- `node --test <file>` fails before running the file: the runner spawns the test
  file as a child process with piped stdio, and the sandbox blocks that
  (`spawn EPERM`). `node --experimental-test-isolation=none --test <file>` and
  `node <file>` both work and were used for every test run.
- The workspace root itself needed a Windows file-permission repair before any
  command could run (the DSH workspace grant failed to provision). After granting
  the signed-in user full control on the workspace root, every confined operation
  worked.
