/**
 * dsh-chat 的客户端片段（DSH web 客户端插件）。
 *
 * 目标：像内置的「插件市场」那样，在左侧栏**上部**多出一行入口；点它，对话页
 * 直接在**主内容区**里显示（不打分屏、不弹窗、不覆盖侧栏），点回任意会话就
 * 回到原来的 DSH 界面。
 *
 * 做法（照抄宿主自己的写法）：
 *   1. `sidebar.panellist` 注册一行——列表项的 id 必须等于主面板的 key，
 *      侧栏自己负责画按钮、解析文案、处理点击（点击即 `ctx.layout.selectPanel(id)`）；
 *   2. `main` 键控槽注册同一 id 的占据者，里面放一个铺满的 iframe 指向 `/chat`；
 *   3. 两个槽位都由别的插件声明（ui-sidebar / ui-layout），启动批次可能晚于本插件，
 *      注册太早会抛 "is not declared"，所以按退避重试，等声明出现。
 *
 * 无构建步骤：服务端按原样下发本文件（package.json exports["./client"]），
 * 因此这里用 React.createElement 而不是 JSX，也不需要 bundler。
 */
window.__ModuleLoader__.load({
  id: '@lamefox/dsh-chat',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    /** 面板 id：左侧栏那行的 id 与主内容区 `main` 槽的 key 必须一致。 */
    const PANEL_ID = 'dsh-chat';
    /** 独立页面路由，与 lib/index.js 的 cfg.path 默认值一致；改配置时两处同步。 */
    const PAGE_PATH = '/chat';
    /**
     * 主内容区里带 embed=1 打开：宿主已经有一层侧栏，本页把自己的侧栏收成抽屉，
     * 否则屏幕上会并排出现两栏历史列表。
     */
    const EMBED_QUERY = '?embed=1';
    /** 文案命名空间。 */
    const NS = 'dshChat';
    /** 左侧栏上部「全局面板」行。 */
    const SLOT_PANEL = 'sidebar.panellist';
    /** 主内容区（键控槽，key 即选中的面板）。 */
    const SLOT_MAIN = 'main';

    const zh = {
      panelLabel: '对话',
      frameTitle: 'dsh-chat 对话',
    };
    const en = {
      panelLabel: 'Chat',
      frameTitle: 'dsh-chat',
    };

    let translator = (key) => zh[key] ?? key;

    /** 注册失败必须只影响本插件：宿主把 apply 抛错记成 fiber failed，整个界面会停在启动失败页。 */
    function step(name, run) {
      try {
        return run();
      } catch (error) {
        console.error(`[dsh-chat] 客户端集成步骤失败：${name}`, error);
        return undefined;
      }
    }

    function apply(ctx) {
      try {
        mount(ctx);
      } catch (error) {
        console.error('[dsh-chat] 客户端集成整体失败，已跳过（独立 /chat 页面不受影响）', error);
      }
    }

    // ── 面板内容 ───────────────────────────────────────────────────────────────

    /** 左侧栏那一行的图标：宿主把 size/active 传给槽位项，只画图标即可。 */
    function PanelIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18;
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('path', {
          d: 'M21 11.5a8.4 8.4 0 0 1-9 8.4 9.6 9.6 0 0 1-3.3-.6L3 21l1.7-5.2A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z',
        }),
      );
    }

    /** 主内容区的占据者：一个铺满剩余高度的 iframe。 */
    function ChatPanel() {
      return h(
        'div',
        {
          className: 'dsh-chat-panel',
          style: {
            display: 'flex',
            flexDirection: 'column',
            flex: '1 1 auto',
            minHeight: 0,
            minWidth: 0,
          },
        },
        h('iframe', {
          className: 'dsh-chat-page-frame',
          title: translator('frameTitle'),
          src: `${location.origin}${PAGE_PATH}${EMBED_QUERY}`,
          // 同源页面：剪贴板（复制/粘贴）与下载需要这两个权限。
          allow: 'clipboard-write; clipboard-read',
          style: {
            flex: '1 1 auto',
            width: '100%',
            height: '100%',
            border: '0',
            display: 'block',
            background: 'transparent',
          },
        }),
      );
    }

    // ── 注册 ───────────────────────────────────────────────────────────────────

    /** 槽位声明早于本插件时，register 会抛 "not declared"；按退避重试，等声明出现。 */
    function registerWithRetry(ctx, slot, options, component) {
      return ctx.effect(() => {
        const backoff = [60, 200, 600, 1500, 3000];
        let attempt = 0;
        let timer = null;
        let disposer = null;

        const tryRegister = () => {
          timer = null;
          try {
            disposer = ctx.slots.inject(slot, () =>
              ctx.slots.register({ ...options, name: slot }, component),
            );
          } catch (error) {
            if (!String(error && error.message).includes('is not declared')) {
              console.error(`[dsh-chat] 注册 ${slot} 失败`, error);
              return;
            }
            if (attempt >= backoff.length) {
              console.warn(
                `[dsh-chat] ${slot} 始终未声明，入口已跳过；独立页面 ${PAGE_PATH} 仍然可用`,
              );
              return;
            }
            timer = setTimeout(tryRegister, backoff[attempt++]);
          }
        };

        tryRegister();

        return () => {
          if (timer) clearTimeout(timer);
          if (typeof disposer === 'function') disposer();
        };
      }, `dsh-chat: ${slot}`);
    }

    function mount(ctx) {
      if (!ctx.slots) {
        console.warn('[dsh-chat] 宿主缺少 slots 服务，客户端集成已跳过；请直接访问 ' + PAGE_PATH);
        return;
      }

      step('copy', () =>
        ctx.effect(
          () =>
            ctx.locale.register(NS, {
              zh,
              en,
            }),
          'dsh-chat: copy',
        ),
      );

      try {
        const bound = ctx.locale.bind(NS);
        translator = (key) => {
          try {
            const value = bound(key);
            if (typeof value === 'string' && value) return value;
          } catch {
            /* 缺文案不该让入口炸掉 */
          }
          return zh[key] ?? key;
        };
      } catch (error) {
        console.warn('[dsh-chat] 文案绑定失败，回落中文', error);
      }

      step('panel row', () =>
        registerWithRetry(
          ctx,
          SLOT_PANEL,
          { id: PANEL_ID, order: 10, label: () => translator('panelLabel'), locale: NS },
          PanelIcon,
        ),
      );

      step('main panel', () => registerWithRetry(ctx, SLOT_MAIN, { key: PANEL_ID, locale: NS }, ChatPanel));
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale'];
    exports.PANEL_ID = PANEL_ID;
    return module.exports;
  },
});
