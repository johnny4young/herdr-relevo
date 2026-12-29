# Security Policy

## Supported versions

Security fixes are applied to the latest release on `main`.

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Use GitHub's private vulnerability reporting on this repository:
<https://github.com/johnny4young/herdr-relevo/security/advisories/new>

If that page offers no report form, open an issue that only asks for a private contact, with no details in it.

Include:
- A clear description of the issue and affected files or commands
- Reproduction steps or proof of concept
- Any relevant OS, `herdr-app`, `hc`, `git`, or agent CLI versions

## Threat model overview

Relevo treats every folder an agent can write to as untrusted. [What it reads and runs](README.md#what-it-reads-and-runs) lists the commands, the `sandbox-exec` rules for git, the quota defaults and the secrets CLI. What a run's agents can touch, including what a reviewer can't read or load, is under [Runs](README.md#runs-hand-a-task-to-two-agents).
