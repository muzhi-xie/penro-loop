import { basename, posix } from 'node:path';
import type { Message } from './messages.ts';
const toPosix = (p: string) => p.replaceAll('\\', '/');

export function failedCalls(messages: readonly Message[]) {
  const failed = new Set<string>();
  for (const message of messages) {
    if (message.isError) {
      if (message.resultFor) failed.add(message.resultFor);
      for (const id of Object.keys(message.resultContents ?? {})) failed.add(id);
    }
    for (const [id, error] of Object.entries(message.resultErrors ?? {}))
      if (error) failed.add(id);
  }
  return failed;
}

const nonReadTools = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'replace_file', 'delete', 'delete_file',
  'remove', 'rm', 'mv', 'move', 'mkdir',
]);
const shells = new Set(['bash', 'sh', 'shell', 'zsh', 'exec', 'exec_command', 'run_command']);
const nonReadCommands = new Set([
  ':', 'echo', 'printf', 'tee', 'ls', 'll', 'la', 'dir', 'rm', 'rmdir', 'mv', 'cp', 'touch', 'stat',
  'mkdir', 'chmod', 'chown', 'ln', 'test', '[', '[[', 'true', 'false', 'cd', 'pwd', 'export',
  'unset', 'basename', 'dirname', 'realpath', 'readlink', 'find', 'git',
]);
const optionValues: Record<string, string[]> = {
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '--lines', '--bytes'],
  cut: ['-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters'],
  grep: ['-A', '-B', '-C', '-m', '--include', '--exclude'],
  rg: ['-A', '-B', '-C', '-m', '-g', '--glob', '-t', '--type'],
  awk: ['-F', '-v'],
  jq: ['-L'],
};

// Take only input operands. A grep pattern, sed program or output destination may itself name an archive.
function inputs([command, ...args]: string[]): { files: string[]; scripts: string[] } {
  const files: string[] = [];
  const scripts: string[] = [];
  if (!command) return { files, scripts };
  const tool = basename(command);
  if (nonReadCommands.has(tool) || tool.includes('=')) return { files, scripts };
  const takesProgram = ['grep', 'rg', 'sed', 'awk', 'jq'].includes(tool);
  let needsProgram = takesProgram;
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') {
      options = false;
    } else if (options && arg.startsWith('-') && arg !== '-') {
      if (tool === 'sed' && (/^-[^-]*i/.test(arg) || arg.startsWith('--in-place'))) return { files: [], scripts: [] };
      if (tool === 'rg' && (arg === '--files' || arg === '--type-list')) return { files: [], scripts: [] };
      if (takesProgram && /^(-[ef]|--(regexp|expression|file)(=|$))/.test(arg)) {
        if (/^(-[ef]|--(regexp|expression|file))$/.test(arg)) i++;
        needsProgram = false;
      } else if (tool === 'jq' && ['--arg', '--argjson'].includes(arg)) i += 2;
      else if (Object.hasOwn(optionValues, tool) && optionValues[tool].includes(arg)) i++;
      else if (!takesProgram && (arg === '-c' || arg === '-e' || arg === '--eval' || arg === '--command')) {
        if (args[i + 1] !== undefined) scripts.push(args[++i]);
      } else if (!takesProgram && (arg.startsWith('--eval=') || arg.startsWith('--command='))) {
        scripts.push(arg.slice(arg.indexOf('=') + 1));
      } else if (!takesProgram && arg.includes('=')) files.push(arg.slice(arg.indexOf('=') + 1));
    } else if (needsProgram) needsProgram = false;
    else files.push(arg);
  }
  return { files, scripts };
}

function commandArgs(words: string[]) {
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
  let start = 0;
  while (start < words.length) {
    while (assignment.test(words[start])) start++;
    const name = words[start] ? basename(words[start]) : '';
    if (name === 'env') {
      start++;
      while (words[start] && words[start].startsWith('-')) start++;
      continue;
    }
    if (name === 'command') {
      start++;
      while (words[start] && words[start].startsWith('-')) {
        if (words[start] === '--') { start++; break; }
        start++;
      }
      continue;
    }
    break;
  }
  return words.slice(start);
}

// A heredoc belongs to the command that declares it, even in a pipeline.
function heredoc(command: string, start: number, delimiter: string, stripTabs: boolean) {
  let line = start;
  while (line < command.length) {
    const newline = command.indexOf('\n', line);
    const end = newline < 0 ? command.length : newline;
    const text = command.slice(line, end);
    if ((stripTabs ? text.replace(/^\t+/, '') : text) === delimiter)
      return { body: command.slice(start, line), end };
    line = end + 1;
  }
  return { body: command.slice(start), end: command.length };
}

// Tokenize literal commands only. Quoted operators stay in their word. Never evaluate shell input.
function shellInputs(command: string): {
  files: string[];
  scripts: string[];
  ordered: Array<[string, boolean]>;
} {
  const files: string[] = [];
  const scripts: string[] = [];
  const ordered: Array<[string, boolean]> = [];
  let args: string[] = [];
  let redirected: string | undefined;
  let heredocScript: string | undefined;
  let heredocEnd = -1;
  let word: string | undefined;
  let quotedWord = false;
  let quote = '';
  let redirect = '';
  let i = 0;
  const finishWord = () => {
    if (word !== undefined && (redirect === '<<' || redirect === '<<-')) {
      const start = (heredocEnd >= 0 ? heredocEnd : command.indexOf('\n', i)) + 1;
      if (start > 0) {
        const doc = heredoc(command, start, word, redirect === '<<-');
        heredocScript = doc.body;
        heredocEnd = doc.end;
      }
    }
    if (word !== undefined && !redirect) args.push(word);
    if (word !== undefined && redirect === '<') redirected = word;
    if (word !== undefined) redirect = '';
    word = undefined;
    quotedWord = false;
  };
  let skip = false;
  let success: boolean | undefined;
  const finishCommand = (operator: string) => {
    finishWord();
    if (operator === '\n' && heredocEnd >= 0) {
      i = heredocEnd;
      heredocEnd = -1;
    }
    if (redirected) args.push('--', redirected);
    if (!skip) {
      const resolved = commandArgs(args);
      const got = inputs(resolved);
      files.push(...got.files);
      scripts.push(...got.scripts);
      for (const op of got.files) ordered.push([op, false]);
      for (const sc of got.scripts) ordered.push([sc, true]);
      if (heredocScript !== undefined) {
        scripts.push(heredocScript);
        ordered.push([heredocScript, true]);
      }
      success = resolved[0] === 'false' ? false : ['true', ':', 'echo'].includes(resolved[0]) ? true : undefined;
    }
    skip = (operator === '&&' && success === false) || (operator === '||' && success === true);
    args = [];
    redirected = undefined;
    heredocScript = undefined;
    redirect = '';
  };
  for (; i <= command.length; i++) {
    const c = command[i] ?? '\n';
    if (c === '\\' && quote !== "'") {
      const next = command[i + 1];
      // Double quotes only escape shell-special characters. Unquoted words preserve `\` as a
      // Windows path separator before ordinary path characters (drive-letter, relative, rooted,
      // and UNC paths) while keeping POSIX escapes (`\cat`, `\&`, `\ `, `\\`) intact.
      const isUncLead = !word && next === '\\' && /[\p{L}\p{N}_.-]/u.test(command[i + 2] ?? '');
      const isPathChar = Boolean(next && /[\p{L}\p{N}_.-]/u.test(next));
      const separator = quote === '"'
        ? Boolean(next && !'"\\$`\n'.includes(next))
        : Boolean(
            isUncLead ||
            (isPathChar && (word ? true : /^\\[^\s"';&|<>]*\\/.test(command.slice(i)))),
          );
      if (separator) {
        word = (word ?? '') + c;
        continue;
      }
      if (++i >= command.length) return { files, scripts, ordered };
      if (command[i] !== '\n') {
        quotedWord = true;
        word = (word ?? '') + command[i];
      }
    } else if (quote) {
      if (c === quote) quote = '';
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      quotedWord = true;
      word ??= '';
    } else if (c === '#' && word === undefined) {
      while (i < command.length && command[i] !== '\n') i++;
      finishCommand('\n');
    } else if (c === '&' && command[i + 1] === '>') {
      finishWord();
      redirect = '>';
      i += command[i + 2] === '>' ? 2 : 1;
    } else if (c === '>' || c === '<') {
      // An adjacent descriptor belongs to the redirection, not the command's operands.
      if (!quotedWord && word && /^\d+$/.test(word)) word = undefined;
      finishWord();
      if (c === '<' && command[i + 1] === '<') {
        redirect = command[i + 2] === '<' ? '<<<' : command[i + 2] === '-' ? '<<-' : '<<';
        i += redirect.length - 1;
      } else if (command[i + 1] === '&') {
        redirect = c + '&';
        i++;
      } else redirect = c;
    } else if (';&|\n'.includes(c)) {
      const double = (c === '&' || c === '|') && command[i + 1] === c;
      finishCommand(double ? c + c : c);
      if (double) i++;
    } else if (/\s/.test(c)) finishWord();
    else word = (word ?? '') + c;
  }
  return { files, scripts, ordered };
}

const directReads = new Set(['read', 'read_file', 'read_lines', 'view', 'view_file', 'grep', 'rg', 'search']);
export function isDirectRead(tool: string) {
  return directReads.has(tool);
}

export function readTargets(tool: string, raw: string, root?: string) {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!args || typeof args !== 'object') return [];
  if (tool === 'penro_context') return args.action === 'read' ? ['history.txt'] : [];
  if (nonReadTools.has(tool)) return [];

  const normRoot = root ? posix.normalize(toPosix(root)).replace(/\/$/, '') : undefined;
  const ownSession = normRoot ? posix.basename(normRoot) : undefined;
  const targets: string[] = [];

  const matchFull = (candidate: string): string | undefined => {
    const cleaned = candidate.trim().replace(/^@/, '');
    if (!cleaned) return undefined;
    let token = toPosix(cleaned);
    token = token.replace(/^file:\/\//i, '');
    if (
      !token.includes('.penro/') &&
      !token.includes('tool-out/') &&
      (!normRoot || !token.includes(normRoot))
    )
      return undefined;
    let full = posix.normalize(token).replace(/\/$/, '');
    if (!full) return undefined;
    const rewritten = normRoot && full.startsWith(normRoot + '/');
    if (rewritten) full = '.penro/' + full.slice(normRoot.length + 1);
    if (normRoot) {
      if (full.startsWith('.penro/')) {
        const rest = full.slice('.penro/'.length);
        const first = rest.split('/')[0];
        const short = first === 'history.txt' || first === 'catalog' || first === 'tool-out';
        if (!short && first !== ownSession) return undefined;
      } else if (full.startsWith('/') || /^[A-Za-z]:\//.test(full) || full.startsWith('//')) {
        if (token.includes('/.penro/') || token.includes('/tool-out/')) return undefined;
      } else if (!full.startsWith('tool-out/')) {
        return undefined;
      }
    }
    let offload: RegExpMatchArray | null = null;
    if (normRoot) {
      offload = full.match(/^(?:\.penro\/)?(tool-out\/[^/]+)$/);
      if (!offload && ownSession) {
        const prefix = `.penro/${ownSession}/`;
        if (full.startsWith(prefix)) offload = full.slice(prefix.length).match(/^(tool-out\/[^/]+)$/);
      }
    } else {
      offload = full.match(/(?:^|\/)(tool-out\/[^/]+)$/);
    }
    if (offload) return offload[1];
    const archive = full.match(/(?:^|\/)\.penro\/(?:[^/]+\/)?(history\.txt|catalog(?:\/.*)?)$/);
    if (archive) return archive[1];
    return undefined;
  };

  const looksLikeSinglePath = (value: string) => {
    const text = value.trim();
    if (!text) return false;
    if (
      text.startsWith('/') ||
      /^[A-Za-z]:[\\/]/.test(text) ||
      text.startsWith('\\\\') ||
      /^\.{1,2}[\\/]/.test(text) ||
      /^\.penro[\\/]/i.test(text) ||
      /^tool-out[\\/]/i.test(text) ||
      text.startsWith('@') ||
      /^file:/i.test(text)
    )
      return true;
    return (
      !/[()'"`;{}\s]/.test(text) &&
      (text.includes('.penro/') || text.includes('tool-out/') || Boolean(normRoot && text.includes(normRoot)))
    );
  };

  const extractScriptLiterals = (text: string): string[] => {
    const literals: string[] = [];
    let rest = '';
    let index = 0;
    while (index < text.length) {
      const quote = text[index];
      if (quote === '"' || quote === "'" || quote === '`') {
        let end = index + 1;
        let value = '';
        while (end < text.length) {
          if (text[end] === '\\' && end + 1 < text.length) {
            const next = text[end + 1];
            value += next === quote || next === '\\' ? next : '\\' + next;
            end += 2;
            continue;
          }
          if (text[end] === quote) break;
          value += text[end++];
        }
        if (end < text.length && text[end] === quote) {
          literals.push(value);
          rest += ' ';
          index = end + 1;
          continue;
        }
      }
      rest += text[index++];
    }
    for (const token of rest.split(/[\s"'`()[\]{},;=<>|&]+/)) if (token) literals.push(token);
    return literals;
  };

  const consume = (value: string, allowScript: boolean) => {
    if (!allowScript || looksLikeSinglePath(value)) {
      const direct = matchFull(value);
      if (direct) targets.push(direct);
      return;
    }
    for (const literal of extractScriptLiterals(value)) {
      const target = matchFull(literal);
      if (target) {
        targets.push(target);
        continue;
      }
      if (/\s/.test(literal) && (literal.match(/(?:^|\s)(?:tool-out|\.penro)[\/]/g) ?? []).length > 1) {
        for (const token of literal.split(/\s+/)) {
          const nested = matchFull(token);
          if (nested) targets.push(nested);
        }
      }
    }
  };

  if (shells.has(tool)) {
    const command = args.command ?? args.cmd;
    if (typeof command !== 'string') return [];
    const s = shellInputs(command);
    for (const [operand, isScript] of s.ordered) consume(operand, isScript);
  } else {
    const flatten = (value: unknown) => {
      if (typeof value === 'string') consume(value, false);
      else if (Array.isArray(value)) for (const item of value) flatten(item);
      else if (value && typeof value === 'object')
        for (const [key, item] of Object.entries(value)) {
          if (['search', 'grep', 'rg'].includes(tool) && ['query', 'pattern', 'regexp'].includes(key))
            continue;
          flatten(item);
        }
    };
    for (const [key, value] of Object.entries(args)) {
      if (['search', 'grep', 'rg'].includes(tool) && ['query', 'pattern', 'regexp'].includes(key)) continue;
      flatten(value);
    }
  }
  return targets;
}
