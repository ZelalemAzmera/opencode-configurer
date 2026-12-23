#!/usr/bin/env node
import { ensureFccServerRunning } from '../src/core/fccAutoStart.mjs';

try {
  await ensureFccServerRunning({ waitReadyMs: 6000 });
} catch {
  // Never block OpenCode CLI startup on proxy warmup errors.
}
