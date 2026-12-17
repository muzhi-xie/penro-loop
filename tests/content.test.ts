import test from 'node:test';
import assert from 'node:assert/strict';
import type { MessageContent } from '../src/spi.ts';
import { estimateNodeTokens, estimateTextTokens } from '../src/measure.ts';
import { boundaries, searchCurrent } from '../src/lookup.ts';
import { textBlocks } from '../src/context-map.ts';
import { cue } from '../src/archive.ts';
import { readable, recoverBody } from '../src/structure-view.ts';
import { publicMessage } from '../integrations/pi.ts';

function node(content: MessageContent) {
  return {
    id: 'r1',
    sources: [],
    complete: true,
    messages: [{ id: 'm', role: 'assistant', content }],
  };
}

test('plain JSON string arrays (including objects with a type field) stay literal text everywhere', () => {
  for (const content of [
    '["needle"]',
    '[{"id":1,"name":"needle"}]',
    '[{"type":"PushEvent","repo":"needle"}]',
    '[]',
  ]) {
    const current = node(content);
    assert.ok(estimateNodeTokens(current) > 0, content);
    assert.equal(textBlocks(content), content);
    assert.equal(cue(current), content);
    assert.equal(recoverBody(readable(content)), content);
    if (content.includes('needle')) {
      assert.match(boundaries([content]).head, /needle/);
      const row = { id: 'r1', tokens: 1, head: '', tail: '', selectable: true, messages: [{ content }] };
      assert.equal(searchCurrent([row], ['needle']).length, 1, content);
    }
  }
});

test('structured SPI content blocks extract visible text across consumers without dialect guessing', () => {
  const text: MessageContent = [{ type: 'text', text: 'needle' }];
  assert.equal(estimateNodeTokens(node(text)), estimateTextTokens('needle'));
  assert.equal(textBlocks(text), 'needle');

  const call: MessageContent = [{ type: 'tool_call', name: 'bash', arguments: { command: 'grep needle' } }];
  assert.equal(estimateNodeTokens(node(call)), estimateTextTokens('bash {"command":"grep needle"}'));
  assert.equal(boundaries([call]).head, 'bash {"command":"grep needle"}'.slice(0, 40));
  assert.equal(cue(node(call)), 'bash(grep needle)');
  const row = { id: 'r1', tokens: 1, head: '', tail: '', selectable: true, messages: [{ content: call }] };
  assert.equal(searchCurrent([row], ['needle']).length, 1);

  const stringArgs: MessageContent = [
    { type: 'tool_call', name: 'bash', arguments: '{"command":"grep needle"}' },
  ];
  assert.equal(boundaries([stringArgs]).head, 'bash {"command":"grep needle"}'.slice(0, 40));
  assert.equal(cue(node(stringArgs)), 'bash(grep needle)');

  const nestedResult: MessageContent = [{ type: 'tool_result', content: '[{"type":"PushEvent","name":"needle"}]' }];
  assert.match(boundaries([nestedResult]).head, /needle/);

  const mixed: MessageContent = [
    { type: 'thinking', text: 'private reasoning' },
    { type: 'text', text: 'first' },
    { type: 'image', data: 'x' },
  ];
  assert.equal(textBlocks(mixed), 'first');
  assert.equal(estimateNodeTokens(node(mixed)), estimateTextTokens('first'));
});

test('Pi adapter translates provider blocks directly into canonical SPI content arrays', () => {
  const translated = publicMessage(
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'secret' },
        { type: 'text', text: 'checking' },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/app.ts' } },
      ],
    },
    'm1',
  );
  assert.ok(Array.isArray(translated.content));
  assert.deepEqual(translated.content, [
    { type: 'thinking', text: 'secret' },
    { type: 'text', text: 'checking' },
    { type: 'tool_call', name: 'read', arguments: { path: 'src/app.ts' } },
  ]);
  assert.equal(textBlocks(translated.content), 'checking');
  assert.equal(cue(node(translated.content)), 'checking');
  assert.match(boundaries([translated.content]).tail, /src\/app\.ts/);
});
