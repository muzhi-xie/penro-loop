import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../integrations/dsh-client.js', import.meta.url), 'utf8');
const API_STATUS = '/api/penro-loop/status';

interface RequestRecord {
  url: string;
  options: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function snapshot(sessionId = 'session-a', extra: Record<string, unknown> = {}) {
  return {
    sessionId,
    preset: 'latest',
    frozen: false,
    status: { savedTokens: 54000, input: 120000, local_compaction_count: 2 },
    window: 128000,
    ...extra,
  };
}

function trackedResponse(body: string, status = 200) {
  const response = new Response(body, { status, headers: { 'content-type': 'application/json' } });
  const calls = { cancel: 0, text: 0, json: 0 };
  if (response.body) {
    const originalCancel = response.body.cancel.bind(response.body);
    response.body.cancel = () => {
      calls.cancel += 1;
      return originalCancel();
    };
  }
  const originalText = response.text.bind(response);
  response.text = () => {
    calls.text += 1;
    return originalText();
  };
  const originalJson = response.json.bind(response);
  response.json = () => {
    calls.json += 1;
    return originalJson();
  };
  return { response, calls };
}

function clientHarness() {
  let definition: { factory: (require: (name: string) => unknown) => Record<string, unknown> } | undefined;
  const windowListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const documentListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sandbox = {
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      __ModuleLoader__: {
        load(entry: typeof definition) {
          definition = entry;
        },
      },
      addEventListener(name: string, fn: (...args: unknown[]) => void) {
        if (!windowListeners.has(name)) windowListeners.set(name, new Set());
        windowListeners.get(name)!.add(fn);
      },
      removeEventListener(name: string, fn: (...args: unknown[]) => void) {
        windowListeners.get(name)?.delete(fn);
      },
    },
    document: {
      hidden: false,
      body: {},
      activeElement: null,
      addEventListener(name: string, fn: (...args: unknown[]) => void) {
        if (!documentListeners.has(name)) documentListeners.set(name, new Set());
        documentListeners.get(name)!.add(fn);
      },
      removeEventListener(name: string, fn: (...args: unknown[]) => void) {
        documentListeners.get(name)?.delete(fn);
      },
    },
    AbortController,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    setInterval(fn: () => void, ms: number) { return timerApi.add(fn, ms); },
    clearInterval(id: number) { timerApi.remove(id); },
    setTimeout(fn: () => void, ms: number) { return setTimeout(fn, ms); },
    clearTimeout(id: ReturnType<typeof setTimeout>) { clearTimeout(id); },
    fetch(url: string, options: Record<string, unknown>) {
      return new Promise((resolve, reject) => {
        requests.push({ url, options, resolve, reject });
      });
    },
  };

  const hooks: Array<{ value?: unknown; deps?: unknown[]; cleanup?: () => void }> = [];
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const requests: RequestRecord[] = [];
  let cursor = 0;
  let dirty = false;
  let tree: unknown = null;
  let props: Record<string, unknown> = {};
  let Component: (p: Record<string, unknown>) => unknown;

  const timerApi = {
    map: new Map<number, { fn: () => void; ms: number }>(),
    nextId: 0,
    add(fn: () => void, ms: number) { const id = ++this.nextId; this.map.set(id, { fn, ms }); return id; },
    remove(id: number) { this.map.delete(id); },
  };
  const same = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((value, i) => Object.is(value, b![i])));
  const React = {
    createElement: (type: unknown, attributes: Record<string, unknown> | null, ...children: unknown[]) => {
      if (attributes?.ref && typeof attributes.ref === 'object') {
        (attributes.ref as { current: unknown }).current = {
          getBoundingClientRect: () => ({ left: 100, width: 80, top: 600 }),
          contains: () => false,
        };
      }
      return { type, props: { ...(attributes ?? {}), children } };
    },
    memo: (fn: unknown) => fn,
    useState(initial: unknown) {
      const i = cursor++;
      if (!hooks[i]) hooks[i] = { value: initial };
      return [hooks[i]!.value, (next: unknown) => {
        const value = typeof next === 'function' ? (next as (v: unknown) => unknown)(hooks[i]!.value) : next;
        if (!Object.is(value, hooks[i]!.value)) { hooks[i]!.value = value; dirty = true; }
      }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!hooks[i]) hooks[i] = { value: { current: initial } };
      return hooks[i]!.value as { current: unknown };
    },
    useCallback(fn: (...args: unknown[]) => unknown, deps: unknown[]) {
      const i = cursor++;
      if (!same(hooks[i]?.deps, deps)) hooks[i] = { value: fn, deps };
      return hooks[i]!.value;
    },
    useEffect(effect: () => (() => void) | void, deps: unknown[]) {
      const i = cursor++;
      if (!same(hooks[i]?.deps, deps)) {
        const prev = hooks[i]?.cleanup;
        if (prev) cleanups.push(prev);
        effects.push(() => {
          hooks[i] = { deps, cleanup: effect() ?? undefined };
        });
      }
    },
  };
  vm.runInNewContext(source, sandbox);
  assert.ok(definition, 'module registered with __ModuleLoader__');
  const mod = definition!.factory((name: string) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return { createPortal: (node: unknown) => ({ type: 'portal', props: { children: [node] } }) };
    throw Error('optional module unavailable: ' + name);
  }) as { apply: (ctx: unknown) => void };

  mod.apply({
    slots: {
      inject(name: string, install: () => unknown) { assert.equal(name, 'conversation.composer.dock'); return install(); },
      register(_entry: unknown, component: (p: Record<string, unknown>) => unknown) {
        Component = component;
        return () => {};
      },
    },
  });

  const childrenOf = (node: unknown): unknown[] =>
    node && typeof node === 'object' ? ((node as { props?: { children?: unknown[] } }).props?.children ?? []) : [];
  function textOf(node: unknown): string {
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'object') return textOf(childrenOf(node));
    return String(node);
  }

  function render(next: Record<string, unknown> = props) {
    props = next;
    cursor = 0;
    dirty = false;
    tree = Component({ ...props });
    while (cleanups.length) cleanups.shift()!();
    while (effects.length) effects.shift()!();
    return tree;
  }
  async function flush() {
    for (let i = 0; i < 24; i++) {
      await Promise.resolve();
      if (dirty) render();
    }
  }

  function findNode(node: unknown, match: (el: { type: unknown; props: Record<string, unknown> }) => boolean): { type: unknown; props: Record<string, unknown> } | undefined {
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findNode(item, match);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!node || typeof node !== 'object') return undefined;
    const el = node as { type: unknown; props?: Record<string, unknown> };
    if (el.props && match({ type: el.type, props: el.props })) return { type: el.type, props: el.props };
    return findNode(childrenOf(node), match);
  }

  return {
    render,
    flush,
    requests,
    text: () => textOf(tree),
    hasAlert: () => Boolean(findNode(tree, el => el.props.role === 'alert')),
    clickButton(labelMatch: RegExp) {
      const btn = findNode(tree, el => el.type === 'button' && labelMatch.test(textOf(el)));
      assert.ok(btn && typeof btn.props.onClick === 'function', `button matching ${labelMatch} exists`);
      (btn.props.onClick as () => void)();
      if (dirty) render();
    },
    timers: timerApi.map,
    tick() { for (const t of [...timerApi.map.values()]) t.fn(); },
    unmount() { for (const h of hooks) h?.cleanup?.(); },
  };
}

const liveProps = (sessionId = 'session-a', running = true) => ({
  sessionId,
  useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  useProjection: () => undefined,
});

test('poll 404 bodies are cancelled across repeated cycles and inFlight guard still clears', async () => {
  const client = clientHarness();
  client.render(liveProps());
  assert.equal(client.requests.length, 1);
  for (let cycle = 0; cycle < 40; cycle += 1) {
    assert.ok(client.requests[cycle], `poll cycle ${cycle} issued a request`);
    assert.ok(client.requests[cycle]!.url.startsWith(API_STATUS));
    const tracked = trackedResponse(JSON.stringify({ error: 'Session not found' }), 404);
    client.requests[cycle]!.resolve(tracked.response);
    await client.flush();
    assert.equal(tracked.calls.cancel, 1, `cycle ${cycle} cancelled its 404 body`);
    assert.equal(tracked.calls.json, 0, `cycle ${cycle} did not parse a 404 as JSON`);
    assert.equal(client.text(), '', `cycle ${cycle} keeps the pill hidden without status data`);
    client.tick();
    await client.flush();
  }
  assert.ok(client.requests.length >= 41, 'subsequent polls are not blocked by a stuck inFlight flag');
  client.unmount();
});

test('poll non-OK statuses (401, 403, 500) cancel bodies and recover on the next 200 poll', async () => {
  for (const status of [401, 403, 500]) {
    const client = clientHarness();
    client.render(liveProps());
    const bad = trackedResponse(JSON.stringify({ error: 'unavailable' }), status);
    client.requests[0]!.resolve(bad.response);
    await client.flush();
    assert.equal(bad.calls.cancel, 1);
    assert.equal(bad.calls.json, 0);

    client.tick();
    await client.flush();
    assert.equal(client.requests.length, 2);
    const good = trackedResponse(JSON.stringify(snapshot('session-a', { status: { savedTokens: 48000 } })));
    client.requests[1]!.resolve(good.response);
    await client.flush();
    assert.equal(good.calls.cancel, 0);
    assert.equal(good.calls.json, 1);
    assert.match(client.text(), /-48K/);
    client.unmount();
  }
});

test('a non-OK response resolving after session change still cancels its body', async () => {
  const client = clientHarness();
  client.render(liveProps('session-a'));
  client.render(liveProps('session-b'));
  await client.flush();
  assert.equal(client.requests.length, 2, 'session change issues a poll for the new session');
  assert.equal((client.requests[0]!.options.signal as AbortSignal).aborted, true, 'previous session poll is aborted');
  assert.equal((client.requests[1]!.options.signal as AbortSignal).aborted, false, 'new session poll stays active');
  client.tick();
  await client.flush();
  assert.equal(client.requests.length, 2, 'active poll on new session keeps inFlight guard engaged');
  const stale = trackedResponse(JSON.stringify({ error: 'Session not found' }), 404);
  client.requests[0]!.resolve(stale.response);
  await client.flush();
  assert.equal(stale.calls.cancel, 1);

  const current = trackedResponse(JSON.stringify(snapshot('session-b')));
  client.requests[1]!.resolve(current.response);
  await client.flush();
  assert.equal(current.calls.json, 1);
  assert.match(client.text(), /-54K/);
  client.unmount();
});

test('non-OK cleanup tolerates missing body or cancel() rejection without wedging polling', async () => {
  const client = clientHarness();
  client.render(liveProps());
  let textCalls = 0;
  client.requests[0]!.resolve({ ok: false, status: 404, body: null, text: async () => { textCalls += 1; return 'missing'; } });
  await client.flush();
  assert.equal(textCalls, 1);

  client.tick();
  await client.flush();
  assert.equal(client.requests.length, 2);
  client.requests[1]!.resolve({ ok: false, status: 404, body: { cancel: async () => { throw Error('locked'); } } });
  await client.flush();

  client.tick();
  await client.flush();
  assert.equal(client.requests.length, 3, 'inFlight flag is released even when body cleanup throws');

  let fallbackTextCalls = 0;
  client.requests[2]!.resolve({ ok: false, status: 403, body: {}, text: async () => { fallbackTextCalls += 1; return 'denied'; } });
  await client.flush();
  assert.equal(fallbackTextCalls, 1, 'non-stream body without cancel() falls back to text()');
  client.unmount();
});

test('delayed action failures from an earlier visit do not overwrite a newer session-a action banner', async () => {
  const client = clientHarness();
  client.render(liveProps('session-a'));
  client.requests[0]!.resolve(trackedResponse(JSON.stringify(snapshot('session-a'))).response);
  await client.flush();
  client.clickButton(/-54K/);
  await client.flush();
  client.clickButton(/^Freeze$/);
  await client.flush();
  const staleAction = client.requests.find(r => r.url === '/api/penro-loop/action');
  assert.ok(staleAction, 'first action request issued');

  client.render(liveProps('session-b'));
  client.render(liveProps('session-a'));
  client.requests.at(-1)!.resolve(trackedResponse(JSON.stringify(snapshot('session-a'))).response);
  await client.flush();
  client.clickButton(/-54K/);
  await client.flush();
  client.clickButton(/^Freeze$/);
  await client.flush();
  const freshAction = client.requests.filter(r => r.url === '/api/penro-loop/action').at(-1)!;
  freshAction.resolve(trackedResponse(JSON.stringify(snapshot('session-a', { frozen: true }))).response);
  await client.flush();

  staleAction.resolve(trackedResponse(JSON.stringify({ error: 'stale action denied' }), 403).response);
  await client.flush();
  assert.equal(client.hasAlert(), false, 'stale failed action does not show an error banner');
  client.unmount();
});
