import type { Edit, Node } from './messages.ts';
export function withContextInstructions(system: string | undefined, instructions: string): string {
  return system ? `${system}\n\n${instructions}` : instructions;
}
export function contextInstructions(archive?: string): string {
  if (!archive)
    return 'Penro Loop: use penro_context to condense obsolete work when worthwhile. Preserve the latest request, exact facts and unresolved work.';
  return (
    'Penro Loop: Use penro_context when worthwhile. Preserve the latest request, constraints, exact facts and open tasks. ' +
    'Summaries, receipts and notices are metadata. ' +
    `Read originals in ${archive}/history.txt via <penro_directory> line numbers. Resume after replacement.`
  );
}
export function summaryMessage(node: Node): string {
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const directory = /\n<penro_directory>\n([\s\S]*)\n<\/penro_directory>$/.exec(node.text!);
  const text = directory
    ? escape(node.text!.slice(0, directory.index)) +
      '\n<penro_directory>\n' +
      escape(directory[1]) +
      '\n</penro_directory>'
    : escape(node.text!);
  const range = node.sources.length ? ` from="${node.sources[0]}" to="${node.sources.at(-1)}"` : '';
  return `<penro_summary id="${node.id}"${range}>\n${text}\n</penro_summary>`;
}
export function replacementReceipt(
  changes: Pick<Edit, 'sources' | 'replacement'>[],
  preparationIndex?: number,
  explicitPreparation = false,
): string {
  return changes
    .flatMap((change, index) => {
      const first = change.sources[0],
        last = change.sources.at(-1);
      const range = first === last ? first : `${first}–${last}`;
      if (index === preparationIndex) return explicitPreparation ? [`Deleted preparation ${range}.`] : [];
      return [change.replacement ? `Replaced ${range} with ${change.replacement}.` : `Deleted ${range}.`];
    })
    .join(' ');
}
export function receiptMessage(text: string): string {
  return `<penro_receipt>${text}</penro_receipt>`;
}
