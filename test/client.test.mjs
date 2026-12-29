import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const SOURCE_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
const SOURCE = readFileSync(SOURCE_PATH, 'utf8');

/** 最小 DOM 元素：够挂监听、追加子节点、查属性与坐标。 */
function makeElement(tag) {
  const listeners = new Map();
  return {
    tagName: String(tag || 'div').toUpperCase(),
    style: {},
    attributes: {},
    children: [],
    parentNode: null,
    textContent: '',
    className: '',
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => child === node || (child.contains && child.contains(node)));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    getBoundingClientRect() {
      return { left: 100, top: 40, right: 260, bottom: 64, width: 160, height: 24 };
    },
    click() {
      this.dispatch('click', { target: this, preventDefault() {}, stopPropagation() {} });
    },
  };
}

function makeFakeDocument() {
  const listeners = new Map();
  return {
    body: makeElement('body'),
    documentElement: { classList: { add() {}, remove() {} } },
    createElement: (tag) => makeElement(tag),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
  };
}

/** 在沙箱里执行客户端 bundle，拿到 exports（不启动 React，只验注册与渲染形状）。 */
function loadExports() {
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) };
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require: ${name}`);
  };
  const document = makeFakeDocument();
  const opened = [];
  const window = {
    __ModuleLoader__: { load: (entry) => (captured = entry) },
    open(url, target, features) {
      opened.push({ url, target, features });
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1280,
    innerHeight: 800,
  };
  let captured = null;
  const sandbox = {
    window,
    document,
    location: { origin: 'http://127.0.0.1:3099' },
    getComputedStyle: () => ({ backgroundColor: '', color: '' }),
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  };
  runInContext(SOURCE, createContext(sandbox));
  assert.ok(captured, '客户端 bundle 必须调用 __ModuleLoader__.load');
  return { entry: captured, exports: captured.factory(require), env: { document, window, opened } };
}

/** 记录每次调用、可配置抛错的假 ctx。 */
function fakeCtx(options = {}) {
  const calls = { register: [], effect: 0, inject: [] };
  const services = options.services || {};
  const ctx = {
    get(name) {
      return services[name];
    },
    effect(fn) {
      calls.effect += 1;
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject(name, fn) {
        calls.inject.push(name);
        return fn();
      },
      register(config, component) {
        calls.register.push({ name: config.name, id: config.id, key: config.key, config, component });
        if (options.registerThrows && config.name === options.registerThrows) {
          throw new Error(
            `slot "${config.name}" is not declared (a parent entry's children table must declare it)`,
          );
        }
        if (options.registerBoom && config.name === options.registerBoom) {
          throw new Error('boom');
        }
        return () => {};
      },
    },
  };
  return { ctx, calls };
}

/** 模拟宿主侧栏那一行：按钮里含我们的图标标记。 */
function makeRow() {
  const icon = { marker: true };
  const row = {
    clicks: 0,
    querySelector(selector) {
      return selector === '[data-dsh-chat-icon]' ? icon : null;
    },
    getBoundingClientRect() {
      return { left: 100, top: 40, right: 260, bottom: 64, width: 160, height: 24 };
    },
    click() {
      this.clicks += 1;
    },
  };
  return row;
}

function eventOnRow(row, extra = {}) {
  const target = {
    closest(selector) {
      return selector === 'button' ? row : null;
    },
  };
  return {
    target,
    button: 0,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...extra,
  };
}

test('bundle 声明了宿主需要的入口形状', () => {
  const { entry, exports } = loadExports();
  assert.equal(entry.id, '@lamefox/dsh-chat');
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(JSON.parse(JSON.stringify(exports.inject)), ['slots', 'locale']);
});

test('注册「左侧栏一行 + 主内容区一页」，两者的 id 一致', () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);

  const row = calls.register.find((call) => call.name === 'sidebar.panellist');
  const main = calls.register.find((call) => call.name === 'main');
  assert.ok(row, '必须注册左侧栏上部那一行');
  assert.ok(main, '必须注册主内容区的占据者');
  assert.equal(row.id, 'dsh-chat');
  assert.equal(main.key, row.id, '侧栏行的 id 必须等于 main 槽的 key，宿主靠它配对');
  assert.equal(calls.register.length, 2, '只注册这两处，不再占用页脚与右侧栏');
});

test('主内容区那个组件渲染的是铺满的 iframe，指向 /chat', () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);

  const main = calls.register.find((call) => call.name === 'main');
  const rendered = main.component();
  assert.equal(rendered.type, 'div');
  const frame = rendered.children[0];
  assert.equal(frame.type, 'iframe');
  assert.equal(frame.props.src, 'http://127.0.0.1:3099/chat?embed=1', '面板里用内嵌模式，避免出现第二栏历史');
  assert.equal(frame.props.className, 'dsh-chat-page-frame');
  assert.equal(frame.props.style.height, '100%', '要撑满主内容区，而不是固定高度');
  assert.match(frame.props.allow, /clipboard/);
});

test('侧栏那一行只画图标，尺寸跟随宿主给的 size', () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx();
  exports.apply(ctx);

  const row = calls.register.find((call) => call.name === 'sidebar.panellist');
  const icon = row.component({ size: 16, active: false });
  assert.equal(icon.type, 'svg');
  assert.equal(icon.props.width, 16);
  assert.equal(icon.props.height, 16);
  assert.equal(icon.props['aria-hidden'], 'true');
  assert.equal(icon.props['data-dsh-chat-icon'], '1', '宿主那一行的按钮靠这个标记被识别');
  assert.equal(typeof row.config.label, 'function', '宿主用 label() 解析行标题');
});

test('宿主没有 slots 服务时安静退场', () => {
  const { exports } = loadExports();
  const { ctx } = fakeCtx();
  assert.doesNotThrow(() => exports.apply({ ...ctx, slots: undefined }));
});

test('注册抛错不冒泡（否则宿主整页停在启动失败卡片）', () => {
  const { exports } = loadExports();
  const { ctx } = fakeCtx({ registerBoom: 'main' });
  assert.doesNotThrow(() => exports.apply(ctx));
});

test('槽位声明晚于本插件时按退避重试，而不是直接放弃', async () => {
  const { exports } = loadExports();
  const { ctx, calls } = fakeCtx({ registerThrows: 'sidebar.panellist' });
  exports.apply(ctx);

  const first = calls.register.filter((call) => call.name === 'sidebar.panellist').length;
  assert.equal(first, 1, '第一次尝试应当已经发生');

  await new Promise((resolve) => setTimeout(resolve, 200));
  const later = calls.register.filter((call) => call.name === 'sidebar.panellist').length;
  assert.ok(later > first, `退避应当触发重试（首次 ${first} 次，200ms 后 ${later} 次）`);
});

test('普通点击「对话」行：弹出「当前面板 / 新标签页」选择菜单', () => {
  const { exports, env } = loadExports();
  const selected = [];
  const { ctx } = fakeCtx({ services: { layout: { selectPanel: (id) => selected.push(id) } } });
  exports.apply(ctx);

  const row = makeRow();
  const event = eventOnRow(row);
  env.document.dispatch('click', event);

  assert.equal(event.defaultPrevented, true, '要拦住宿主默认的 selectPanel 点击');
  assert.equal(event.propagationStopped, true);
  assert.equal(row.clicks, 0);
  assert.equal(env.opened.length, 0, '普通点击先弹选择菜单，不直接开新标签页');

  const chooser = env.document.body.children.find(
    (el) => el.getAttribute('data-dsh-chat-chooser') === '1',
  );
  assert.ok(chooser, '应当挂出打开方式菜单');
  assert.equal(chooser.children.length, 2, '两个选项：当前面板 / 新标签页');

  // 选「在当前面板打开」
  const inPanel = chooser.children[0];
  const clickInPanel = {
    target: inPanel,
    preventDefault() {},
    stopPropagation() {},
  };
  env.document.dispatch('click', clickInPanel);
  inPanel.dispatch('click', clickInPanel);
  assert.deepEqual(selected, ['dsh-chat'], '通过 layout.selectPanel 切到主内容区');
  assert.equal(env.document.body.children.length, 0, '选完后菜单收起');
});

test('选择「在新标签页打开」：window.open 指向独立的 /chat 页面', () => {
  const { exports, env } = loadExports();
  const { ctx } = fakeCtx({ services: { layout: { selectPanel() {} } } });
  exports.apply(ctx);

  const row = makeRow();
  env.document.dispatch('click', eventOnRow(row));
  const chooser = env.document.body.children.find(
    (el) => el.getAttribute('data-dsh-chat-chooser') === '1',
  );
  assert.ok(chooser);
  const newTab = chooser.children[1];
  const clickNewTab = { target: newTab, preventDefault() {}, stopPropagation() {} };
  env.document.dispatch('click', clickNewTab);
  newTab.dispatch('click', clickNewTab);

  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].url, 'http://127.0.0.1:3099/chat', '独立页面不带 embed=1');
  assert.equal(env.opened[0].target, '_blank');
  assert.match(env.opened[0].features, /noopener/);
  assert.equal(env.document.body.children.length, 0);
});

test('Ctrl/Cmd/Shift 点击或鼠标中键：直接在新标签页打开', () => {
  const { exports, env } = loadExports();
  const { ctx } = fakeCtx();
  exports.apply(ctx);
  const row = makeRow();

  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey']) {
    env.document.dispatch('click', eventOnRow(row, { [modifier]: true }));
  }
  const middle = eventOnRow(row, { button: 1 });
  env.document.dispatch('auxclick', middle);

  assert.equal(env.opened.length, 4, '三种修饰键 + 中键各开一次');
  assert.ok(env.opened.every((entry) => entry.url === 'http://127.0.0.1:3099/chat'));
  assert.equal(middle.defaultPrevented, true);
  assert.equal(env.document.body.children.length, 0, '修饰键点击不弹菜单');
});

test('没有 layout 服务时回退为模拟点击宿主那一行', () => {
  const { exports, env } = loadExports();
  const { ctx } = fakeCtx();
  exports.apply(ctx);

  const row = makeRow();
  env.document.dispatch('click', eventOnRow(row));
  const chooser = env.document.body.children.find(
    (el) => el.getAttribute('data-dsh-chat-chooser') === '1',
  );
  const inPanel = chooser.children[0];
  const clickInPanel = { target: inPanel, preventDefault() {}, stopPropagation() {} };
  env.document.dispatch('click', clickInPanel);
  inPanel.dispatch('click', clickInPanel);

  assert.equal(row.clicks, 1, '回退到 row.click() 让宿主自己的 onClick 去 selectPanel');
});

test('Escape 关闭打开方式菜单', () => {
  const { exports, env } = loadExports();
  const { ctx } = fakeCtx();
  exports.apply(ctx);
  env.document.dispatch('click', eventOnRow(makeRow()));
  assert.equal(env.document.body.children.length, 1);
  env.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(env.document.body.children.length, 0);
});
