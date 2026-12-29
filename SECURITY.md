# Security

## Supported versions

| Version | Security fixes |
| --- | --- |
| `0.5.0-preview.2` | Current preview; best-effort triage |
| Older previews | Upgrade before reporting a fixed issue |

This is a preview and has not undergone an independent third-party audit.

## Reporting a vulnerability

After this repository is published on GitHub, please use its **Security → Report a vulnerability** private advisory flow. Do not post live mailbox data, credentials, private prompts, or personal paths in a public issue.

Include the plugin version, DSH version and OS, a minimal reproduction using synthetic data, and the impact you observed. You do not need to include real user files or tokens.

## Security boundary

- The mailbox is a **local trusted-caller bridge**. Anyone who can write to it under an enabled task may submit work; enabled approval/question forwarding can authorize DSH tool calls or answer structured questions. Restrict filesystem ACLs to the intended local account; never expose the mailbox or DSH Web UI to an untrusted network.
- Keep the default safe mode unless you need more capabilities. `create`, `followup`, `cancel`, `history`, approval forwarding, and question forwarding are opt-in. Prefer the least privilege mode from DSH's catalog and review the task before sending it.
- `mailboxRoot` is a real writable directory. Point it to a dedicated location you control, not a project, home directory, or system directory. DSH/plugin updates need normal shutdown and a backup; do not copy untrusted settings or existing state into an active mailbox.
- Plugin code only forwards through DSH's public controllers and same-origin owner-protected settings APIs. It does not add network listeners or auto-approve requests. It logs redacted metadata, but mailbox files and pending approval/question snapshots are local plaintext under trusted-ACL protection, not encrypted or signed.
- Cache cleanup is destructive and opt-in. Deleted results and terminal records are not recoverable; reusing a removed `taskId` may execute a new task. Always review the read-only preview on a copy/test mailbox first.
