import { QUIET, SANDBOX } from "../../lib/trusted-git.js";

// The git command inside the panels' sandboxed one; any other command as it is.
export const unsandboxed = (cmd, args) => (cmd === SANDBOX
  ? ["git", ...args.slice(3 + (args[3]?.startsWith("--attr-source=") ? 1 : 0) + QUIET.length)]
  : [cmd, ...args]);
