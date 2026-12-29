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
      openInPanel: '在当前面板打开',
      openInNewTab: '在新标签页打开',
    };
    const en = {
      panelLabel: 'Chat',
      frameTitle: 'dsh-chat',
      openInPanel: 'Open in current panel',
      openInNewTab: 'Open in new tab',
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
          'data-dsh-chat-icon': '1',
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

    // ── 「对话」入口的打开方式 ──────────────────────────────────────────────────
    // 宿主把侧栏那一行画成一个 <button>，点击直接 selectPanel(id) 进主内容区。
    // sidebar.panellist.trailing 在悬停时会被宿主藏掉（给 unpin 按钮让位），不能放
    // 交互按钮；于是我们在 document 捕获阶段拦这一行的点击：
    //   - 普通点击 → 弹出「当前面板 / 新标签页」选择菜单；
    //   - Ctrl/Cmd/Shift + 点击、鼠标中键 → 直接在新标签页打开独立 /chat 页面。
    const ICON_SELECTOR = '[data-dsh-chat-icon]';

    function openStandalone() {
      try {
        const url = `${location.origin}${PAGE_PATH}`;
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(url, '_blank', 'noopener');
        }
      } catch (error) {
        console.error('[dsh-chat] 新标签页打开失败', error);
      }
    }

    function installRowInteraction(ctx) {
      if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') {
        return () => {};
      }
      return ctx.effect(() => {
        let chooser = null;
        let suppressClick = false;
        let layout;

        const resolveLayout = () => {
          if (layout) return layout;
          try {
            const fromStore = typeof ctx.get === 'function' ? ctx.get('layout') : undefined;
            if (fromStore) {
              layout = fromStore;
            } else if (ctx.layout && typeof ctx.layout.selectPanel === 'function') {
              layout = ctx.layout;
            }
          } catch {
            layout = undefined;
          }
          return layout;
        };

        const findRow = (event) => {
          const target = event && event.target;
          if (!target || typeof target.closest !== 'function') return null;
          const button = target.closest('button');
          if (!button || typeof button.querySelector !== 'function') return null;
          return button.querySelector(ICON_SELECTOR) ? button : null;
        };

        const closeChooser = () => {
          if (!chooser) return;
          const parent = chooser.parentNode;
          if (parent && typeof parent.removeChild === 'function') parent.removeChild(chooser);
          chooser = null;
        };

        const openInPanel = (row) => {
          const service = resolveLayout();
          if (service && typeof service.selectPanel === 'function') {
            try {
              service.selectPanel(PANEL_ID);
              return;
            } catch (error) {
              console.warn('[dsh-chat] 通过 layout 打开面板失败，回退到模拟点击', error);
            }
          }
          if (row && typeof row.click === 'function') {
            suppressClick = true;
            try {
              row.click();
            } finally {
              suppressClick = false;
            }
          }
        };

        const createChooser = (row) => {
          const root = document.createElement('div');
          root.setAttribute('role', 'menu');
          root.setAttribute('data-dsh-chat-chooser', '1');
          root.className = 'dsh-chat-open-chooser';
          Object.assign(root.style, {
            position: 'fixed',
            zIndex: '99999',
            minWidth: '196px',
            padding: '4px',
            borderRadius: 'var(--dsw-radius-md, 8px)',
            background: 'var(--dsw-alias-bg-layer-3, #ffffff)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1))',
            boxShadow: 'var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.16))',
            color: 'var(--dsw-alias-label-primary, #1f2328)',
            fontFamily: 'var(--dsw-font-family, inherit)',
            fontSize: 'var(--dsw-font-xs-13, 13px)',
          });

          const items = [
            { label: translator('openInPanel'), run: () => { closeChooser(); openInPanel(row); } },
            { label: translator('openInNewTab'), run: () => { closeChooser(); openStandalone(); } },
          ];
          for (const item of items) {
            const button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('role', 'menuitem');
            button.textContent = item.label;
            Object.assign(button.style, {
              display: 'block',
              width: '100%',
              boxSizing: 'border-box',
              padding: '8px 10px',
              border: '0',
              borderRadius: 'var(--dsw-radius-sm, 6px)',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: 'pointer',
            });
            button.addEventListener('mouseenter', () => {
              button.style.background = 'var(--dsw-alias-interactive-bg-hover)';
            });
            button.addEventListener('mouseleave', () => {
              button.style.background = 'transparent';
            });
            button.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              item.run();
            });
            root.appendChild(button);
          }

          if (row && typeof row.getBoundingClientRect === 'function') {
            const rect = row.getBoundingClientRect();
            if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.bottom)) {
              root.style.left = `${Math.max(8, Math.round(rect.left))}px`;
              root.style.top = `${Math.round(rect.bottom) + 4}px`;
            }
          }
          if (!root.style.left) root.style.left = '12px';
          if (!root.style.top) root.style.top = '12px';

          document.body.appendChild(root);

          // 贴边时把菜单收回到视口内。
          try {
            if (typeof root.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
              const box = root.getBoundingClientRect();
              const viewportWidth = Number(window.innerWidth) || 0;
              const viewportHeight = Number(window.innerHeight) || 0;
              const left = parseFloat(root.style.left) || 0;
              const top = parseFloat(root.style.top) || 0;
              if (viewportWidth > 0 && box && Number.isFinite(box.width) && left + box.width > viewportWidth - 8) {
                root.style.left = `${Math.max(8, Math.round(viewportWidth - 8 - box.width))}px`;
              }
              if (viewportHeight > 0 && box && Number.isFinite(box.height) && top + box.height > viewportHeight - 8) {
                const above = row && typeof row.getBoundingClientRect === 'function'
                  ? row.getBoundingClientRect().top - box.height - 4
                  : viewportHeight - 8 - box.height;
                root.style.top = `${Math.max(8, Math.round(above))}px`;
              }
            }
          } catch {
            /* 位置收起失败不影响打开 */
          }
          return root;
        };

        const showChooser = (row) => {
          closeChooser();
          try {
            chooser = createChooser(row);
          } catch (error) {
            console.error('[dsh-chat] 打开方式菜单创建失败', error);
            chooser = null;
          }
        };

        const onClick = (event) => {
          if (suppressClick) {
            suppressClick = false;
            return;
          }
          const row = findRow(event);
          if (!row) {
            if (chooser && event.target !== chooser && !(chooser.contains && chooser.contains(event.target))) {
              closeChooser();
            }
            return;
          }
          if (event.defaultPrevented) return;
          if (event.metaKey || event.ctrlKey || event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            closeChooser();
            openStandalone();
            return;
          }
          if (typeof event.button === 'number' && event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          showChooser(row);
        };

        const onAuxClick = (event) => {
          if (event.button !== 1) return;
          const row = findRow(event);
          if (!row) return;
          event.preventDefault();
          event.stopPropagation();
          closeChooser();
          openStandalone();
        };

        const onMouseDown = (event) => {
          if (event.button !== 1) return;
          if (findRow(event)) event.preventDefault();
        };

        const onKeyDown = (event) => {
          if (event.key === 'Escape' || event.key === 'Esc') closeChooser();
        };

        document.addEventListener('click', onClick, true);
        document.addEventListener('auxclick', onAuxClick, true);
        document.addEventListener('mousedown', onMouseDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        const hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
        if (hasWindowEvents) {
          window.addEventListener('resize', closeChooser);
          window.addEventListener('scroll', closeChooser, true);
          window.addEventListener('blur', closeChooser);
        }

        return () => {
          document.removeEventListener('click', onClick, true);
          document.removeEventListener('auxclick', onAuxClick, true);
          document.removeEventListener('mousedown', onMouseDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
          if (hasWindowEvents) {
            window.removeEventListener('resize', closeChooser);
            window.removeEventListener('scroll', closeChooser, true);
            window.removeEventListener('blur', closeChooser);
          }
          closeChooser();
        };
      }, 'dsh-chat: row interaction');
    }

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

      step('panel row interaction', () => installRowInteraction(ctx));
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale'];
    exports.PANEL_ID = PANEL_ID;
    return module.exports;
  },
});
