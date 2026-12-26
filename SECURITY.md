# Security Policy

## Supported versions

Security fixes are applied to the latest release on `main` (currently `0.30.x`).

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Use GitHub's private vulnerability reporting on this repository:
<https://github.com/johnny4young/herdr-relevo/security/advisories/new>

Include:
- A clear description of the issue and affected files or commands
- Reproduction steps or proof of concept
- Any relevant OS, `herdr-app`, `hc`, `git`, or agent CLI versions

## Threat model overview

Relevo treats every folder an agent can write to as untrusted. See [What it reads and runs](README.md#what-it-reads-and-runs) for the full list of commands, sandbox rules (`sandbox-exec`, untrusted Codex project config isolation, reviewer secret denials), passive quota defaults, and private secret handling (`relevo-secret`).
