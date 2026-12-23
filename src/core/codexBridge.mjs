import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODEX_BACKEND_BASE,
  CODEX_DEFAULT_BRIDGE_HOST,
  CODEX_DEFAULT_BRIDGE_PORT,
  decodeJwtClaims,
  ensureValidCodexTokens,
  fetchCodexCatalogModels,
  readStoredCodexCredentials,
} from './codexAuth.mjs';
import { isTcpPortOpen } from './fccAutoStart.mjs';

export function resolveCodexBridgePort(env = process.env) {
  const raw = Number.parseInt(String(env?.CODEX_BRIDGE_PORT ?? ''), 10);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  return CODEX_DEFAULT_BRIDGE_PORT;
}

function readRequestJson(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', reject);
  });
}

function convertMessageContentParts(content) {
  if (typeof content === 'string') {
    return content ? [{ type: 'input_text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === 'string') {
      out.push({ type: 'input_text', text: part });
    } else if (part.type === 'text' || part.type === 'input_text') {
      out.push({ type: 'input_text', text: String(part.text ?? '') });
    } else if (part.type === 'image_url' && part.image_url?.url) {
      out.push({ type: 'input_image', image_url: String(part.image_url.url) });
    } else if (part.type === 'input_image' && part.image_url) {
      out.push({ type: 'input_image', image_url: String(part.image_url) });
    }
  }
  return out;
}

export function convertChatRequestToCodexResponses(body = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const sysParts = [];
  const input = [];

  for (const msg of messages) {
    if (!msg || !msg.role) continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) sysParts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        const joined = msg.content
          .map((p) => (typeof p === 'string' ? p : p?.text ?? ''))
          .filter(Boolean)
          .join('\n');
        if (joined.trim()) sysParts.push(joined);
      }
      continue;
    }

    if (msg.role === 'tool') {
      const output =
        typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      input.push({
        type: 'function_call_output',
        call_id: msg.tool_call_id || `call_${Date.now()}`,
        output,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const textParts = convertMessageContentParts(msg.content).map((p) =>
        p.type === 'input_text' ? { type: 'output_text', text: p.text } : p
      );
      if (textParts.length > 0) {
        input.push({ type: 'message', role: 'assistant', content: textParts });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          input.push({
            type: 'function_call',
            call_id: tc.id || `call_${Date.now()}`,
            name: tc.function?.name || tc.name || 'tool',
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {}),
          });
        }
      }
      continue;
    }

    const parts = convertMessageContentParts(msg.content);
    input.push({
      type: 'message',
      role: 'user',
      content: parts.length > 0 ? parts : [{ type: 'input_text', text: '' }],
    });
  }

  const tools = Array.isArray(body.tools)
    ? body.tools
        .filter((t) => t?.type === 'function' && t?.function?.name)
        .map((t) => ({
          type: 'function',
          name: t.function.name,
          description: t.function.description || '',
          parameters: t.function.parameters ?? { type: 'object', properties: {} },
        }))
    : undefined;

  const reasoningEffort = body.reasoning_effort ?? body.reasoning?.effort;
  const payload = {
    model: body.model || 'gpt-5.6-luna',
    instructions: sysParts.join('\n\n').trim() || 'You are a helpful coding assistant.',
    input: input.length > 0 ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] }],
    store: false,
    stream: true,
  };
  if (tools && tools.length > 0) payload.tools = tools;
  if (reasoningEffort) payload.reasoning = { effort: reasoningEffort };
  return payload;
}

export function parseCodexSseToChatCompletion(sseText, fallbackModel = 'gpt-5.6-luna') {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  let responseId = `chatcmpl_${Date.now()}`;
  let model = fallbackModel;
  let usage = undefined;

  for (const line of String(sseText ?? '').split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const raw = line.slice(6).trim();
    if (!raw || raw === '[DONE]') continue;
    let evt;
    try {
      evt = JSON.parse(raw);
    } catch {
      continue;
    }
    if (evt.type === 'response.created' && evt.response) {
      if (evt.response.id) responseId = evt.response.id;
      if (evt.response.model) model = evt.response.model;
    } else if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      content += evt.delta;
    } else if (
      (evt.type === 'response.reasoning_summary_text.delta' || evt.type === 'response.reasoning_text.delta') &&
      typeof evt.delta === 'string'
    ) {
      reasoning += evt.delta;
    } else if (evt.type === 'response.output_item.done' && evt.item?.type === 'function_call') {
      toolCalls.push({
        id: evt.item.call_id || evt.item.id || `call_${toolCalls.length}`,
        type: 'function',
        function: {
          name: evt.item.name,
          arguments: evt.item.arguments || '{}',
        },
      });
    } else if (evt.type === 'response.completed' && evt.response?.usage) {
      const u = evt.response.usage;
      usage = {
        prompt_tokens: u.input_tokens ?? 0,
        completion_tokens: u.output_tokens ?? 0,
        total_tokens: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
      };
    }
  }

  const message = {
    role: 'assistant',
    content: content || null,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: responseId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function extractTokenFromHeaders(reqHeaders = {}) {
  const authHeader = String(reqHeaders.authorization || reqHeaders.Authorization || '').trim();
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearer = match?.[1]?.trim();
  if (!bearer || bearer === 'dummy' || bearer.split('.').length < 3) {
    return null;
  }
  const claims = decodeJwtClaims(bearer);
  const headerAcct = String(reqHeaders['chatgpt-account-id'] || '').trim() || null;
  const claimAcct = claims?.['https://api.openai.com/auth']?.chatgpt_account_id ?? null;
  return {
    accessToken: bearer,
    accountID: headerAcct || claimAcct,
    fromHeader: true,
  };
}

export function createCodexBridgeServer({
  paths,
  fetchImpl = globalThis.fetch,
} = {}) {
  async function callCodexResponses(payload, reqHeaders = {}) {
    let tokens = extractTokenFromHeaders(reqHeaders);
    if (!tokens) {
      tokens = await ensureValidCodexTokens({ paths, fetchImpl });
    }
    if (!tokens?.accessToken) {
      const err = new Error('ChatGPT Codex is not connected. Sign in via OpenCode Configurer first.');
      err.status = 401;
      throw err;
    }

    const doFetch = (tok) =>
      fetchImpl(`${CODEX_BACKEND_BASE}/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok.accessToken}`,
          originator: 'codex_cli_rs',
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(tok.accountID ? { 'chatgpt-account-id': tok.accountID } : {}),
        },
        body: JSON.stringify(payload),
      });

    let up = await doFetch(tokens);
    if (up.status === 401 && !tokens.fromHeader) {
      tokens = await ensureValidCodexTokens({ forceRefresh: true, paths, fetchImpl });
      up = await doFetch(tokens);
    }
    return up;
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        const stored = await readStoredCodexCredentials(paths);
        sendJson(res, 200, {
          ok: true,
          connected: Boolean(stored?.accessToken),
          email: stored?.email || null,
        });
        return;
      }

      if (method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        const [stored, models] = await Promise.all([
          readStoredCodexCredentials(paths),
          fetchCodexCatalogModels({ paths, fetchImpl }),
        ]);
        const includeHidden =
          url.searchParams.get('includeHidden') === 'true' || Boolean(stored?.includeHiddenCodexCache);
        const filtered = includeHidden ? models : models.filter((m) => m.visibility !== 'hide');
        sendJson(res, 200, { object: 'list', data: filtered.length > 0 ? filtered : models });
        return;
      }

      if (method === 'POST' && (url.pathname === '/v1/responses' || url.pathname === '/responses')) {
        const body = await readRequestJson(req);
        const up = await callCodexResponses({ ...body, store: false, stream: true }, req.headers);
        if (!up.ok) {
          const text = await up.text().catch(() => '');
          sendJson(res, up.status, { error: { message: text || `Upstream Codex error (${up.status})` } });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (up.body) {
          for await (const chunk of up.body) {
            res.write(chunk);
          }
        } else {
          res.write(await up.text());
        }
        res.end();
        return;
      }

      if (
        method === 'POST' &&
        (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')
      ) {
        const body = await readRequestJson(req);
        const codexReq = convertChatRequestToCodexResponses(body);
        const up = await callCodexResponses(codexReq, req.headers);
        if (!up.ok) {
          const text = await up.text().catch(() => '');
          sendJson(res, up.status, { error: { message: text || `Codex API error (${up.status})` } });
          return;
        }

        if (body.stream === false) {
          const sseText = await up.text();
          sendJson(res, 200, parseCodexSseToChatCompletion(sseText, codexReq.model));
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const streamId = `chatcmpl_${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);
        let activeModel = codexReq.model;
        let toolIndex = 0;
        let hadToolCalls = false;
        let buffer = '';

        const emitChunk = (delta, finishReason = null, usage = null) => {
          const chunk = {
            id: streamId,
            object: 'chat.completion.chunk',
            created,
            model: activeModel,
            choices: [
              {
                index: 0,
                delta,
                finish_reason: finishReason,
              },
            ],
            ...(usage ? { usage } : {}),
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };

        const processLine = (line) => {
          if (!line.startsWith('data: ')) return;
          const raw = line.slice(6).trim();
          if (!raw || raw === '[DONE]') return;
          let evt;
          try {
            evt = JSON.parse(raw);
          } catch {
            return;
          }
          if (evt.type === 'response.created' && evt.response?.model) {
            activeModel = evt.response.model;
          } else if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
            emitChunk({ content: evt.delta });
          } else if (
            (evt.type === 'response.reasoning_summary_text.delta' ||
              evt.type === 'response.reasoning_text.delta') &&
            typeof evt.delta === 'string'
          ) {
            emitChunk({ reasoning_content: evt.delta });
          } else if (evt.type === 'response.output_item.done' && evt.item?.type === 'function_call') {
            hadToolCalls = true;
            emitChunk({
              tool_calls: [
                {
                  index: toolIndex++,
                  id: evt.item.call_id || evt.item.id || `call_${toolIndex}`,
                  type: 'function',
                  function: {
                    name: evt.item.name,
                    arguments: evt.item.arguments || '{}',
                  },
                },
              ],
            });
          } else if (evt.type === 'response.completed') {
            const u = evt.response?.usage;
            const usage = u
              ? {
                  prompt_tokens: u.input_tokens ?? 0,
                  completion_tokens: u.output_tokens ?? 0,
                  total_tokens: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
                }
              : null;
            emitChunk({}, hadToolCalls ? 'tool_calls' : 'stop', usage);
          }
        };

        if (up.body) {
          const decoder = new TextDecoder();
          for await (const chunk of up.body) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const l of lines) processLine(l);
          }
          if (buffer) processLine(buffer);
        } else {
          for (const l of (await up.text()).split(/\r?\n/)) processLine(l);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      sendJson(res, 404, { error: { message: `Unknown Codex bridge route: ${method} ${url.pathname}` } });
    } catch (err) {
      sendJson(res, err.status || 500, { error: { message: err.message || 'Codex bridge error' } });
    }
  });
}

export async function startCodexBridge({
  host = CODEX_DEFAULT_BRIDGE_HOST,
  port = resolveCodexBridgePort(),
  paths,
  fetchImpl = globalThis.fetch,
} = {}) {
  const server = createCodexBridgeServer({ paths, fetchImpl });
  await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.off('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(port, host);
  });
  return server;
}

export async function ensureCodexBridgeRunning({
  waitReadyMs = 0,
  probeTimeoutMs = 250,
  pollIntervalMs = 100,
  host = CODEX_DEFAULT_BRIDGE_HOST,
  port = resolveCodexBridgePort(),
  paths,
  scriptPath,
  spawnImpl = spawn,
  probeImpl = isTcpPortOpen,
} = {}) {
  try {
    const stored = await readStoredCodexCredentials(paths);
    if (!stored) {
      return { ok: false, alreadyRunning: false, started: false, ready: false, reason: 'not-connected', host, port };
    }
    if (await probeImpl(host, port, probeTimeoutMs)) {
      return { ok: true, alreadyRunning: true, started: false, ready: true, host, port };
    }

    const targetScript =
      scriptPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/codex-bridge.mjs');
    const child = spawnImpl(process.execPath, [targetScript, '--auto-started'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child?.unref?.();

    let ready = false;
    if (waitReadyMs > 0) {
      const deadline = Date.now() + waitReadyMs;
      while (Date.now() < deadline) {
        if (await probeImpl(host, port, probeTimeoutMs)) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    return { ok: ready || waitReadyMs === 0, alreadyRunning: false, started: true, ready, host, port };
  } catch (err) {
    return { ok: false, alreadyRunning: false, started: false, ready: false, reason: err.message, host, port };
  }
}
