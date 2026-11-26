import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const SOURCE_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
const SOURCE = readFileSync(SOURCE_PATH, 'utf8');

/** 在沙箱里执行客户端 bundle，拿到 exports（不启动 React，只验注册与渲染形状）。 */
function loadExports() {
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) };
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require: ${name}`);
  };
  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (entry) => (captured = entry) } },
    document: { body: {}, documentElement: { classList: { add() {}, remove() {} } } },
    location: { origin: 'http://127.0.0.1:3099' },
    getComputedStyle: () => ({ backgroundColor: '', color: '' }),
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  };
  runInContext(SOURCE, createContext(sandbox));
  assert.ok(captured, '客户端 bundle 必须调用 __ModuleLoader__.load');
  return { entry: captured, exports: captured.factory(require) };
}

/** 记录每次调用、可配置抛错的假 ctx。 */
function fakeCtx(options = {}) {
  const calls = { register: [], effect: 0, inject: [] };
  const ctx = {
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
