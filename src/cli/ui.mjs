import readline from 'node:readline';
import { stdin as input, stdout as output } from 'node:process';

const USE_COLOR = Boolean(output.isTTY);

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

export function style(text, ...codes) {
  if (!USE_COLOR) return String(text);
  return `${codes.join('')}${text}${ANSI.reset}`;
}

export const c = {
  bold: (t) => style(t, ANSI.bold),
  dim: (t) => style(t, ANSI.dim),
  cyan: (t) => style(t, ANSI.cyan),
  green: (t) => style(t, ANSI.green),
  yellow: (t) => style(t, ANSI.yellow),
  red: (t) => style(t, ANSI.red),
  magenta: (t) => style(t, ANSI.magenta),
  gray: (t) => style(t, ANSI.gray),
};

export function printBanner(title, subtitle = '') {
  const line = '─'.repeat(62);
  console.log('');
  console.log(c.cyan(`┌${line}┐`));
  console.log(c.cyan('│ ') + c.bold(title.padEnd(60)) + c.cyan(' │'));
  if (subtitle) {
    console.log(c.cyan('│ ') + c.dim(subtitle.slice(0, 60).padEnd(60)) + c.cyan(' │'));
  }
  console.log(c.cyan(`└${line}┘`));
}

export function printSection(title) {
  console.log(`\n${c.bold(c.cyan(`▸ ${title}`))}`);
  console.log(c.gray('─'.repeat(64)));
}

export function printSuccess(msg) {
  console.log(`${c.green('✔')} ${msg}`);
}

export function printWarn(msg) {
  console.log(`${c.yellow('!')} ${msg}`);
}

export function printError(msg) {
  console.log(`${c.red('✖')} ${msg}`);
}

export class PromptEofError extends Error {
  constructor() {
    super('Input stream closed.');
    this.name = 'PromptEofError';
  }
}

export function createPromptSession() {
  const rl = readline.createInterface({ input, output });
  const queuedLines = [];
  const waiters = [];
  let closed = false;

  rl.on('line', (line) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve({ done: false, value: line });
    } else {
      queuedLines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve({ done: true, value: '' });
    }
  });

  async function readLine(promptText) {
    if (queuedLines.length > 0) {
      output.write(promptText);
      const line = queuedLines.shift();
      if (!input.isTTY) output.write(`${line}\n`);
      return line;
    }
    if (closed) {
      throw new PromptEofError();
    }
    output.write(promptText);
    const result = await new Promise((resolve) => waiters.push(resolve));
    if (result.done) throw new PromptEofError();
    return result.value;
  }

  async function askText(label, { defaultValue = '', required = false, validate = null } = {}) {
    while (true) {
      const suffix = defaultValue ? ` ${c.dim(`[${defaultValue}]`)}` : '';
      const answer = (await readLine(`${c.cyan('?')} ${label}${suffix}: `)).trim();
      const value = answer || defaultValue;

      if (required && !value) {
        printError('This field is required.');
        continue;
      }
      if (validate) {
        const err = validate(value);
        if (err) {
          printError(err);
          continue;
        }
      }
      return value;
    }
  }

  async function askNumber(label, { defaultValue = null } = {}) {
    while (true) {
      const defStr = defaultValue !== null ? String(defaultValue) : '';
      const raw = await askText(label, { defaultValue: defStr });
      if (!raw) return null;
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        printError('Please enter a positive number.');
        continue;
      }
      return Math.floor(num);
    }
  }

  async function askConfirm(label, defaultYes = true) {
    const hint = defaultYes ? 'Y/n' : 'y/N';
    const raw = (await readLine(`${c.cyan('?')} ${label} ${c.dim(`[${hint}]`)}: `))
      .trim()
      .toLowerCase();
    if (!raw) return defaultYes;
    return raw === 'y' || raw === 'yes';
  }

  async function askChoice(label, options, { allowCancel = false, cancelLabel = 'Back' } = {}) {
    console.log(`\n${c.cyan('?')} ${c.bold(label)}`);
    options.forEach((opt, idx) => {
      const desc = opt.hint ? ` ${c.dim(`— ${opt.hint}`)}` : '';
      console.log(`  ${c.cyan(String(idx + 1).padStart(2))}) ${opt.label}${desc}`);
    });
    if (allowCancel) {
      console.log(`  ${c.gray(' 0)')} ${c.dim(cancelLabel)}`);
    }

    while (true) {
      const raw = (await readLine(`${c.cyan('>')} Select number: `)).trim();
      if (allowCancel && raw === '0') return null;
      const num = Number(raw);
      if (Number.isInteger(num) && num >= 1 && num <= options.length) {
        return options[num - 1];
      }
      printError(`Enter a number between ${allowCancel ? 0 : 1} and ${options.length}.`);
    }
  }

  async function askSecret(label, { required = false } = {}) {
    if (!input.isTTY) {
      return askText(label, { required });
    }

    while (true) {
      output.write(`${c.cyan('?')} ${label} ${c.dim('(hidden)')}: `);
      // Pause readline so raw stdin key handling doesn't double-echo characters.
      rl.pause();
      const value = await readMaskedLine();
      rl.resume();
      output.write('\n');

      if (required && !value.trim()) {
        printError('API key cannot be empty.');
        continue;
      }
      return value.trim();
    }
  }

  async function pause(message = 'Press Enter to continue...') {
    await readLine(`\n${c.dim(message)}`);
  }

  function close() {
    rl.close();
  }

  return { askText, askNumber, askConfirm, askChoice, askSecret, pause, close };
}

function readMaskedLine() {
  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw;
    if (input.setRawMode) input.setRawMode(true);
    input.resume();

    let buffer = '';

    function cleanup() {
      input.removeListener('data', onData);
      if (input.setRawMode) input.setRawMode(Boolean(wasRaw));
    }

    function onData(chunk) {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        const code = ch.charCodeAt(0);
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(buffer);
          return;
        }
        if (code === 3) {
          // Ctrl+C
          cleanup();
          output.write('\n');
          reject(new Error('Cancelled by user (Ctrl+C).'));
          return;
        }
        if (code === 127 || code === 8) {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        if (code >= 32) {
          buffer += ch;
          output.write('*');
        }
      }
    }

    input.on('data', onData);
  });
}

export function parseSelectionExpression(expr, maxCount) {
  const tokens = String(expr ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = new Set();

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end > maxCount || start > end) {
        throw new Error(`Invalid range "${token}". Valid range is 1-${maxCount}.`);
      }
      for (let i = start; i <= end; i++) picked.add(i - 1);
      continue;
    }

    const idx = Number(token);
    if (!Number.isInteger(idx) || idx < 1 || idx > maxCount) {
      throw new Error(`Invalid selection "${token}". Valid numbers are 1-${maxCount}.`);
    }
    picked.add(idx - 1);
  }

  return Array.from(picked).sort((a, b) => a - b);
}
