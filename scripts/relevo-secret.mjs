#!/usr/bin/env node
import { main } from "../mods/relevo/runtime/secret-cli.mjs";

process.exitCode = await main();
