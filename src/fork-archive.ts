import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { archiveSpans } from './archive.ts';
import { catalog, fixed, type Entry } from './catalog.ts';
import type { Message, Node, State } from './messages.ts';
import { readableBody } from './readable.ts';
import { buildToolIngressPreviewDetails } from './tool-ingress.ts';

function previewPath(text: string, childRoot: string) {
  const match =
    /\n\[Penro Loop tool preview: \d+ lines \/ \d+ chars \/ ~(\d+) tokens total(?:; \d+ middle lines omitted)?\. Full verbatim output saved at (.+) — search or read this file directly for omitted lines\.\]$/.exec(text) ??
    /\n\[Penro Loop tool ingress preview: ~(\d+) tokens\. Read (.+) with offset\/limit for details\.\]$/.exec(text);
  if (!match) return;
  const [, tokens, ref] = match, name = basename(ref);
  if (!/^t\d{2,}\.(?:txt|jsonl?)$/.test(name)) return;
  const file = join(childRoot, 'tool-out', name), start = text.lastIndexOf(ref);
  return { name, ref, file, tokens: Number(tokens), preview: text.slice(0, start) + file + text.slice(start + ref.length) };
}

/** Compare a host replay with the already verified result retained under the same message ID. */
export function movedPreview(original: string, retained: string, childRoot: string) {
  return original !== retained && previewPath(original, childRoot)?.preview === retained;
}

function publish(file: string, text: string) {
  const dir = dirname(file);
  if (!lstatSync(dirname(dir)).isDirectory() ||
      lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false ||
      lstatSync(file, { throwIfNoEntry: false })?.isFile() === false) throw Error('Unsafe fork artifact: ' + file);
  fixed(file, text);
}

function rehomeResult(message: Message, parentRoot: string, childRoot: string): Message {
  if (message.role !== 'toolResult') return message;
  const { content } = message;
  const text = typeof content === 'string' ? content : content[0]?.type === 'text' && content[0].text;
  const info = typeof text === 'string' && previewPath(text, childRoot);
  if (!info) return message;
  const dir = join(parentRoot, 'tool-out'), source = join(dir, info.name);
  if (info.ref !== source && info.ref !== join('.penro', 'tool-out', info.name)) return message;
  if (!lstatSync(parentRoot).isDirectory() || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return message;
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return message;
  const body = readFileSync(source, 'utf8');
  if (buildToolIngressPreviewDetails(body, info.ref, info.tokens, info.name).preview !== text) return message;
  publish(info.file, body);
  return { ...message, content: typeof content === 'string' ? info.preview
    : content.with(0, { ...content[0], text: info.preview }) };
}

/** Seed visits retained facts in creation order. Reindex only those facts, never follow parent directories. */
export function rehomeArchive(
  child: State,
  parentRoot: string,
  childRoot: string,
  transfers?: ReadonlyMap<string, string[]>,
): (node: Node) => Node {
  const entries = new Map<string, Entry[]>(), needed = new Set<string>();
  for (const node of Object.values(child.nodes)) {
    if (!node.text?.endsWith('</penro_directory>')) continue;
    for (const id of node.sources) needed.add(id);
    for (const id of node.evidence ?? transfers?.get(node.id) ?? []) if (Object.hasOwn(child.nodes, id)) needed.add(id);
  }
  let first = 2; // Each complete fact is preceded by one revision header in history.txt.
  return (node) => {
    if (node.messages) {
      let messages: Message[] | undefined;
      node.messages.forEach((message, i) => {
        const mapped = rehomeResult(message, parentRoot, childRoot);
        if (mapped !== message) (messages ??= node.messages!.slice())[i] = mapped;
      });
      if (messages) node = { ...node, messages };
    } else if (node.text?.endsWith('</penro_directory>')) {
      const start = node.text.lastIndexOf('\n<penro_directory>\n');
      if (start >= 0) {
        if (!/^x\d+$/.test(node.id)) throw Error('Invalid summary ID: ' + node.id);
        // A prefix fork can collapse several batches into one. Preserve even the absence of transfers.
        const evidence = (node.evidence ?? transfers?.get(node.id) ?? []).filter((id) => Object.hasOwn(child.nodes, id));
        const items = !evidence.length && node.sources.length === 1
          ? entries.get(node.sources[0]) ?? []
          : node.sources.concat(evidence).flatMap((id) => entries.get(id) ?? []);
        const directory = catalog(childRoot, node.id, items, childRoot, publish).text;
        entries.set(node.id, items);
        node = { ...node, evidence, text: node.text.slice(0, start) + (directory ? '\n' + directory : '') };
      }
    }
    if (needed.size && node.complete) {
      const lines = readableBody(node)!.split('\n');
      if (needed.delete(node.id) && node.messages) {
        const record = { first_line: first, last_line: first + lines.length - 1 };
        const spans = archiveSpans(childRoot, () => record, (pos) => lines[pos - first], () => []);
        entries.set(node.id, spans([node]));
      }
      first += 1 + lines.length;
    }
    return node;
  };
}
