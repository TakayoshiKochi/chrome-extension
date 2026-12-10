const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function setup(saved, startAt = 1000000) {
  let now = startAt;
  const data = saved ? { timer: structuredClone(saved) } : {};
  const alarms = new Map();
  const notifications = [];
  let badge;
  const event = () => ({ addListener() {} });
  const chrome = {
    storage: { local: { async get() { return structuredClone(data); }, async set(value) { Object.assign(data, structuredClone(value)); } } },
    action: { async setBadgeText(value) { badge = value.text; }, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async create(name, options) { alarms.set(name, options); }, async get(name) { return alarms.get(name); }, async clear(name) { alarms.delete(name); }, onAlarm: event() },
    notifications: { async create(...args) { notifications.push(args); } },
    runtime: { id: 'test', onMessage: event(), onStartup: event(), onInstalled: event() }
  };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const context = vm.createContext({ chrome, console, Date: Clock });
  vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), context);
  return { run: message => context.dispatch(message), advance: ms => { now += ms; }, alarms, notifications, data, badge: () => badge };
}
test('start, pause, resume and reset retain the correct remaining time', async () => {
  const app = setup();
  assert.equal((await app.run()).status, 'idle');
  assert.equal(app.badge(), '');
  await app.run({ type: 'start' });
  app.advance(65000);
  let state = await app.run({ type: 'pause' });
  assert.equal(state.remaining, 1435000);
  assert.equal(app.alarms.size, 0);
  app.advance(100000);
  state = await app.run({ type: 'start' });
  assert.equal(state.endAt - 1165000, 1435000);
  assert.equal(app.badge(), '24');
  state = await app.run({ type: 'reset' });
  assert.equal(state.remaining, 1500000);
  assert.equal(state.status, 'idle');
});
test('daily counts reset at local midnight while retaining the last seven calendar days', async () => {
  const app = setup(undefined, new Date(2026, 9, 24, 23, 30).getTime());
  await app.run({ type: 'start' });
  app.advance(25 * 60000);
  let state = await app.run();
  assert.equal(state.completed, 1);
  assert.equal(state.history['2026-10-24'], 1);
  app.advance(5 * 60000);
  state = await app.run();
  assert.equal(state.completed, 0);
  assert.equal(state.completedDate, '2026-10-25');
  assert.equal(state.history['2026-10-24'], 1);
  assert.equal(Object.keys(state.history).length, 7);
  app.advance(6 * 86400000);
  state = await app.run();
  assert.equal(state.history['2026-10-24'], undefined);
  assert.equal(Object.keys(state.history).length, 7);
});
test('delayed completion belongs to the scheduled finish date, including across midnight', async () => {
  const app = setup(undefined, new Date(2026, 9, 24, 23, 30).getTime());
  await app.run({ type: 'start' });
  app.advance(60 * 60000);
  let state = await app.run();
  assert.equal(state.completed, 0);
  assert.equal(state.history['2026-10-24'], 1);
  await app.run();
  assert.equal(app.notifications.length, 1);
  await app.run({ type: 'start' });
  app.advance(25 * 60000);
  state = await app.run();
  assert.equal(state.completed, 1);
  assert.equal(state.history['2026-10-25'], 1);
});
test('undated legacy totals are preserved separately instead of attributed to today', async () => {
  const app = setup({ mode: 'focus', duration: 1500000, remaining: 1500000, status: 'idle', endAt: null, completed: 42 });
  let state = await app.run();
  assert.equal(state.completed, 0);
  assert.equal(state.legacyCompleted, 42);
  state = await app.run();
  assert.equal(state.legacyCompleted, 42);
});
test('a restarted worker restores alarms and completes an overdue timer only once', async () => {
  const original = setup();
  const started = await original.run({ type: 'start' });
  const restored = setup(started);
  await restored.run();
  assert.equal(restored.alarms.get('finish').when, started.endAt);
  restored.advance(1600000);
  const state = await restored.run();
  assert.equal(state.status, 'done');
  assert.equal(state.completed, 1);
  assert.equal(restored.badge(), '✓');
  await restored.run();
  assert.equal(restored.notifications.length, 1);
  assert.equal(restored.alarms.size, 0);
});
test('mode changes are blocked while running and breaks do not count as focus sessions', async () => {
  const app = setup();
  await app.run({ type: 'start' });
  const started = await app.run();
  await assert.rejects(app.run({ type: 'mode', mode: 'short' }), /Pause the timer/);
  let state = await app.run();
  assert.equal(state.mode, 'focus');
  assert.equal(state.status, 'running');
  assert.equal(state.endAt, started.endAt);
  assert.equal(app.alarms.get('finish').when, started.endAt);

  state = await app.run({ type: 'pause' });
  assert.equal(state.status, 'paused');
  state = await app.run({ type: 'mode', mode: 'short' });
  assert.equal(state.duration, 300000);
  assert.equal(state.status, 'idle');
  assert.equal(app.alarms.size, 0);
  await app.run({ type: 'start' });
  app.advance(300000);
  state = await app.run();
  assert.equal(state.completed, 0);
  await assert.rejects(app.run({ type: 'mode', mode: 'invalid' }));
});
