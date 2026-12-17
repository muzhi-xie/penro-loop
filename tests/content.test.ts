import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateNodeTokens, estimateTextTokens } from '../src/measure.ts';
import { boundaries, searchCurrent } from '../src/lookup.ts';
import { textBlocks } from '../src/context-map.ts';
import { cue } from '../src/archive.ts';

function node(content: string) {
  return {
    id: 'r1',
    sources: [],
    complete: true,
    messages: [{ id: 'm', role: 'assistant', content }],
  };
}

test('plain JSON arrays remain visible in estimates, lookup and titles', () => {
  for (const content of ['["needle"]', '[{"id":1,"name":"needle"}]']) {
    const current = node(content);
    assert.ok(estimateNodeTokens(current) > 0, content);
    assert.match(boundaries([content]).head, /needle/);
    assert.equal(textBlocks(content), content);
    const row = { id: 'r1', tokens: 1, head: '', tail: '', selectable: true, messages: [{ content }] };
    assert.equal(searchCurrent([row], ['needle']).length, 1, content);
    assert.equal(cue(current), content);
  }
});

test('block arrays keep their visible text across consumers', () => {
  const text = '[{"type":"text","text":"needle"}]';
  assert.equal(estimateNodeTokens(node(text)), estimateTextTokens('needle'));
  assert.equal(textBlocks(text), 'needle');
  const call = '[{"type":"tool-call","name":"bash","arguments":{"command":"grep needle"}}]';
  assert.equal(
    estimateNodeTokens(node(call)),
    estimateTextTokens('bash {"command":"grep needle"}'),
  );
  assert.equal(boundaries([call]).head, 'bash {"command":"grep needle"}'.slice(0, 40));
  const row = { id: 'r1', tokens: 1, head: '', tail: '', selectable: true, messages: [{ content: call }] };
  assert.equal(searchCurrent([row], ['needle']).length, 1);
  const attached = '[{"type":"toolCall","name":"bash","arguments":"{\\"command\\":\\"grep needle\\"}"}]';
  assert.equal(boundaries([attached]).head, 'bash {"command":"grep needle"}'.slice(0, 40));
  assert.match(boundaries(['[{"type":"tool-result","content":"needle"}]']).head, /needle/);
  assert.equal(textBlocks('[{"type":"text","text":"first"},{"type":"image","data":"x"}]'), 'first');
  assert.equal(textBlocks('[{"id":1,"name":"needle"}]'), '[{"id":1,"name":"needle"}]');
});
