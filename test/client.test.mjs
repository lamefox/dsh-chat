import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const SOURCE_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
const SOURCE = readFileSync(SOURCE_PATH, 'utf8');

/** 够用的 DOM 桩：只为验「点了之后挂出整页浮层」这条路径。 */
function fakeDom() {
  const created = [];
  const listeners = {};

  const make = (tag) => {
    const node = {
      tag,
      style: {},
      children: [],
      attributes: {},
      listeners: {},
      textContent: '',
      classList: { added: [], add(c) { this.added.push(c); }, remove() {} },
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      appendChild(child) { this.children.push(child); return child; },
      focus() { this.focused = true; },
      click() { (this.listeners.click || []).forEach((fn) => fn({})); },
    };
    created.push(node);
    return node;
  };

  const body = make('body');
  const document = {
    body,
    documentElement: { classList: { added: [], add(c) { this.added.push(c); }, remove() {} } },
    createElement: make,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
  };

  return { document, created, listeners };
}

/** 在沙箱里执行客户端 bundle，拿到 exports（不启动 React，只验注册行为）。 */
function loadExports() {
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) };
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require: ${name}`);
  };
  const dom = fakeDom();
  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (entry) => (captured = entry) } },
    document: dom.document,
    location: { origin: 'http://127.0.0.1:3099' },
    getComputedStyle: () => ({ backgroundColor: 'rgb(27, 27, 28)', color: 'rgb(249, 250, 251)' }),
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  };
  runInContext(SOURCE, createContext(sandbox));
  assert.ok(captured, '客户端 bundle 必须调用 __ModuleLoader__.load');
  return { entry: captured, exports: captured.factory(require), dom };
}

/** 记录每次调用、可配置抛错的假 ctx。 */
function fakeCtx(options = {}) {
  const calls = { register: [], effect: 0 };
  const ctx = {
    effect(fn) {
      calls.effect += 1;
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject(name, fn) {
        return fn();
      },
      register(config, component) {
        calls.register.push({ name: config.name, id: config.id, component });
        if (options.registerThrows && config.name === 'sidebar.footer.action') {
          throw new Error(options.registerThrows);
        }
        return () => {};
      },
    },
  };
  return { ctx, calls };
}

test('bundle 声明了宿主需要的入口形状', () => {
  const { entry, exports } = loadExports();
  assert.equal(entry.id, '@lamefox/dsh-chat');
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(JSON.parse(JSON.stringify(exports.inject)), ['slots', 'locale']);
});

test('只注册一个入口：左侧栏页脚，不再占用右侧分屏', () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);
  const names = calls.register.map((call) => call.name);
  assert.deepEqual(names, ['sidebar.footer.action']);
});

test('宿主没有 slots 服务时安静退场', () => {
  const { exports } = loadExports();
  assert.doesNotThrow(() => exports.apply({ ...fakeCtx().ctx, slots: undefined }));
});

test('注册抛错不冒泡（否则宿主整页停在启动失败卡片）', () => {
  const { exports } = loadExports();
  const { ctx } = fakeCtx({ registerThrows: 'boom' });
  assert.doesNotThrow(() => exports.apply(ctx));
});

test('槽位未声明时按退避重试，而不是直接放弃', async () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx({
    registerThrows: 'slot "sidebar.footer.action" is not declared (a parent entry\'s children table must declare it)',
  });
  exports.apply(ctx);
  const first = calls.register.filter((call) => call.name === 'sidebar.footer.action').length;
  assert.equal(first, 1, '第一次尝试应当已经发生');

  await new Promise((resolve) => setTimeout(resolve, 150));
  const later = calls.register.filter((call) => call.name === 'sidebar.footer.action').length;
  assert.ok(later > first, `退避应当触发重试（首次 ${first} 次，150ms 后 ${later} 次）`);
});

test('点入口挂出整页浮层（不是分屏），再点一次收起且不销毁 iframe', () => {
  const { exports, dom } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);

  const footer = calls.register.find((call) => call.name === 'sidebar.footer.action');
  const rendered = footer.component({ wide: true });
  const button = rendered.props;
  assert.equal(rendered.type, 'button');

  button.onClick();
  const root = dom.created.find((node) => node.className === 'dsh-chat-overlay');
  const frame = dom.created.find((node) => node.className === 'dsh-chat-page-frame');
  assert.ok(root, '必须创建一个浮层容器');
  assert.ok(frame, '浮层里必须有 iframe');
  assert.equal(root.style.position, 'fixed');
  assert.equal(root.style.inset, '0', '浮层要铺满整个窗口，而不是占一半');
  assert.equal(frame.src, 'http://127.0.0.1:3099/chat');
  assert.equal(root.style.display, 'flex');
  assert.equal(dom.document.body.style.overflow, 'hidden', '打开时锁住背后页面滚动');

  button.onClick();
  assert.equal(root.style.display, 'none', '再点一次收起');
  assert.equal(dom.document.body.style.overflow, '', '收起后恢复滚动');
  assert.equal(dom.created.filter((node) => node.className === 'dsh-chat-overlay').length, 1, '浮层只创建一次，复用同一个 iframe');
});

test('Esc 关闭浮层', () => {
  const { exports, dom } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);
  const footer = calls.register.find((call) => call.name === 'sidebar.footer.action');
  const button = footer.component({ wide: false }).props;
  button.onClick();

  const root = dom.created.find((node) => node.className === 'dsh-chat-overlay');
  assert.equal(root.style.display, 'flex');
  const [keydown] = dom.listeners.keydown || [];
  assert.ok(keydown, '打开时应注册 Esc 监听');
  keydown({ key: 'Escape', stopPropagation() {} });
  assert.equal(root.style.display, 'none');
});
