import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PenroLoop, renderMessages, type Message } from 'penro-loop/spi';

// One private directory per conversation. Only this disposable demo removes it.
const workspace = process.cwd();
const directory = mkdtempSync(join(workspace, '.penro-demo-'));
try {
  const loop = new PenroLoop({ session: 'demo', directory, workspace, usableWindow: 64000 });
  type HostMessage = Message & { content: string };
  const history: HostMessage[] = [
    { id: '1', role: 'user', content: 'Count the rows.' },
    { id: '2', role: 'assistant', content: 'Checked the header and every batch. Total: 42 rows.' },
    { id: '3', role: 'user', content: 'What was the total?' },
  ];

  function request(newTurn: boolean) {
    const nodes = loop.sync(history); // Complete host history, stable IDs.
    const originals = new Map(history.map(m => [m.id, m]));
    const messages = renderMessages<HostMessage>(nodes, originals, node => ({
      id: node.id, role: 'user', content: 'Prior summary: ' + node.text,
    }));
    const notice = loop.buildTransientNotice(newTurn);
    if (notice) messages.push({ id: 'notice', role: 'user', content: notice });
    return messages; // Send these to the provider. Never persist transient notices.
  }

  // Stand in for two provider calls. Report actual usage once per response.
  assert.equal(request(true).length, 3);
  loop.recordUsage({ input: 120, cached: 60, output: 18 });
  const [match] = loop.find(['every batch']);
  const edit = loop.replace([{ start_id: match.id, text: '42 rows.' }]);
  const next = request(false);
  assert.match(next[1].content, /Prior summary: 42 rows/);
  assert.equal(next.at(-1)?.content, history[2].content);
  loop.recordUsage({ input: 95, output: 4 });
  const original = loop.recover(next[1].id);
  assert.deepEqual(original, [history[1]]);
  console.log(edit.receipt, 'Recovered original.', loop.preset, loop.status().requests, 'requests.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
