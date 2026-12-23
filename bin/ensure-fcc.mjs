#!/usr/bin/env node
import { ensureCodexBridgeRunning } from '../src/core/codexBridge.mjs';
import { ensureFccServerRunning } from '../src/core/fccAutoStart.mjs';

await Promise.allSettled([
  ensureFccServerRunning({ waitReadyMs: 6000 }),
  ensureCodexBridgeRunning({ waitReadyMs: 3000 }),
]);
