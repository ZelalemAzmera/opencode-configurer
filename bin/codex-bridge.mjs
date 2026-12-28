#!/usr/bin/env node
import { CODEX_DEFAULT_BRIDGE_HOST } from '../src/core/codexAuth.mjs';
import { resolveCodexBridgePort, startCodexBridge } from '../src/core/codexBridge.mjs';

const port = resolveCodexBridgePort();
await startCodexBridge({ host: CODEX_DEFAULT_BRIDGE_HOST, port });
console.log(`OpenCode Codex Bridge running at http://${CODEX_DEFAULT_BRIDGE_HOST}:${port}/v1`);
