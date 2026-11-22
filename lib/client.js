/**
 * dsh-chat 的客户端片段（DSH web 客户端插件）。
 *
 * 目标：在 DSH 界面里点一下就能**整页**打开 dsh-chat（不打分屏、不占右侧栏），
 * 关掉就回到原来的 DSH 界面。
 *
 * 做法：
 *   1. 往左侧栏页脚槽 `sidebar.footer.action` 注册一个入口按钮；
 *   2. 点击后由一个自适应深浅色的全屏浮层（position: fixed + inset: 0）承载
 *      `/chat` 页面，右上角留一个「返回 DSH」按钮，Esc 同样可以关闭；
 *   3. 浮层里的 iframe 首次创建后一直保留（关闭只是 display: none），
 *      所以来回切换不会丢失正在进行的对话。
 *
 * 为什么浮层用原生 DOM 而不是 React：
 *   - 宿主只给插件提供 `react`，没有 `react-dom`，因此拿不到 createPortal；
 *   - 直接用 document.createElement 挂一个 fixed 容器，既不依赖任何额外的
 *     槽位声明（`shell.overlay` 属于别的插件），也不会因为 React 树重渲染被拆掉。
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

    const KIND = 'dsh-chat';
    /** 独立页面路由，与 lib/index.js 的 cfg.path 默认值一致；改配置时两处同步。 */
    const PAGE_PATH = '/chat';
    /** 文案命名空间。 */
    const NS = 'dshChat';
    /** 左侧栏页脚槽位（由 dsh-client-ui-sidebar 的工厂声明）。 */
    const SLOT_FOOTER = 'sidebar.footer.action';

    const zh = {
      actionLabel: '对话',
      actionHint: '整页打开 dsh-chat 对话窗口',
      overlayClose: '返回 DSH',
      overlayTitle: 'dsh-chat',
      frameTitle: 'dsh-chat 对话',
    };
    const en = {
      actionLabel: 'Chat',
      actionHint: 'Open dsh-chat full screen',
      overlayClose: 'Back to DSH',
      overlayTitle: 'dsh-chat',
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

    // ── 全屏浮层 ───────────────────────────────────────────────────────────────

    let overlay = null;

    /** 取当前界面的实际底色/字色，让浮层跟随主题（浅色/深色都不用额外适配）。 */
    function themeColors() {
      const fallback = { background: '#ffffff', color: '#1b1b1c' };
      try {
        const cs = getComputedStyle(document.body);
        let background = cs.backgroundColor;
        let node = document.body;
        while ((!background || background === 'rgba(0, 0, 0, 0)' || background === 'transparent') && node) {
          node = node.parentElement;
          if (node) background = getComputedStyle(node).backgroundColor;
        }
        return {
          background: background && background !== 'rgba(0, 0, 0, 0)' ? background : fallback.background,
          color: cs.color || fallback.color,
        };
      } catch {
        return fallback;
      }
    }

    function buildOverlay() {
      const colors = themeColors();

      const root = document.createElement('div');
      root.className = 'dsh-chat-overlay';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.style.position = 'fixed';
      root.style.inset = '0';
      // 宿主自己的弹层用的是三位数 z-index，这里给足余量。
      root.style.zIndex = '2147483000';
      root.style.display = 'none';
      root.style.flexDirection = 'column';
      root.style.background = colors.background;
      root.style.color = colors.color;

      const bar = document.createElement('div');
      bar.className = 'dsh-chat-overlay-bar';
      bar.style.display = 'flex';
      bar.style.alignItems = 'center';
      bar.style.gap = '8px';
      bar.style.flex = '0 0 auto';
      bar.style.height = '36px';
      bar.style.padding = '0 10px';
      bar.style.font = '13px/1 system-ui, -apple-system, sans-serif';
      bar.style.borderBottom = '1px solid rgba(128, 128, 128, 0.22)';

      const title = document.createElement('span');
      title.textContent = translator('overlayTitle');
      title.style.flex = '1 1 auto';
      title.style.overflow = 'hidden';
      title.style.whiteSpace = 'nowrap';
      title.style.textOverflow = 'ellipsis';
      title.style.opacity = '0.72';

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'dsh-chat-overlay-close';
      close.textContent = translator('overlayClose');
      close.style.flex = '0 0 auto';
      close.style.display = 'inline-flex';
      close.style.alignItems = 'center';
      close.style.gap = '6px';
      close.style.padding = '5px 10px';
      close.style.font = 'inherit';
      close.style.color = 'inherit';
      close.style.background = 'transparent';
      close.style.border = '1px solid rgba(128, 128, 128, 0.35)';
      close.style.borderRadius = '999px';
      close.style.cursor = 'pointer';
      close.addEventListener('click', () => closeOverlay());

      bar.appendChild(title);
      bar.appendChild(close);

      const frame = document.createElement('iframe');
      frame.className = 'dsh-chat-page-frame';
      frame.title = translator('frameTitle');
      frame.src = `${location.origin}${PAGE_PATH}`;
      // 同源页面：剪贴板（复制/粘贴）与下载需要这两个权限。
      frame.setAttribute('allow', 'clipboard-write; clipboard-read');
      frame.style.display = 'block';
      frame.style.flex = '1 1 auto';
      frame.style.width = '100%';
      frame.style.border = '0';
      frame.style.background = 'transparent';

      // 浮层打开后焦点通常在 iframe 里的输入框，Esc 事件不会冒泡到父文档；
      // 同源 iframe 可以直接在里面挂一个监听，保证两种焦点位置都能关闭。
      frame.addEventListener('load', () => {
        try {
          const inner = frame.contentDocument;
          if (inner && !inner.__dshChatEscBound) {
            inner.__dshChatEscBound = true;
            inner.addEventListener(
              'keydown',
              (event) => {
                if (event.key === 'Escape') closeOverlay();
              },
              true,
            );
          }
        } catch (error) {
          console.warn('[dsh-chat] 无法在 iframe 内绑定 Esc（跨域？）', error);
        }
      });

      root.appendChild(bar);
      root.appendChild(frame);
      document.body.appendChild(root);

      return { root, frame, close };
    }

    function onKeydown(event) {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeOverlay();
    }

    function openOverlay() {
      try {
        if (!overlay) overlay = buildOverlay();
        overlay.root.style.display = 'flex';
        document.documentElement.classList.add('dsh-chat-overlay-open');
        // 浮层自己不滚，避免背后页面跟着滚。
        if (overlay.previousOverflow === undefined) {
          overlay.previousOverflow = document.body.style.overflow;
        }
        document.body.style.overflow = 'hidden';
        document.addEventListener('keydown', onKeydown, true);
        // 不主动 focus iframe：让父文档先接住 Esc，输入框由用户自己点。
        overlay.close.focus();
      } catch (error) {
        console.error('[dsh-chat] 打开整页对话失败，可改用独立页面 ' + PAGE_PATH, error);
      }
    }

    function closeOverlay() {
      if (!overlay) return;
      try {
        overlay.root.style.display = 'none';
        document.documentElement.classList.remove('dsh-chat-overlay-open');
        document.body.style.overflow = overlay.previousOverflow || '';
        overlay.previousOverflow = undefined;
        document.removeEventListener('keydown', onKeydown, true);
      } catch (error) {
        console.error('[dsh-chat] 关闭整页对话失败', error);
      }
    }

    function isOverlayOpen() {
      return Boolean(overlay) && overlay.root.style.display === 'flex';
    }

    // ── 左侧栏入口 ─────────────────────────────────────────────────────────────

    function FooterAction(props) {
      const wide = props !== undefined && props !== null && props.wide === true;
      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-chat-action',
          title: translator('actionHint'),
          'aria-label': translator('actionLabel'),
          onClick: () => (isOverlayOpen() ? closeOverlay() : openOverlay()),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            width: '100%',
            padding: wide ? '6px 8px' : '6px',
            justifyContent: wide ? 'flex-start' : 'center',
            background: 'transparent',
            border: '0',
            borderRadius: '6px',
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
          },
        },
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: 18,
            height: 18,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('path', {
            d: 'M21 11.5a8.4 8.4 0 0 1-9 8.4 9.6 9.6 0 0 1-3.3-.6L3 21l1.7-5.2A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z',
          }),
        ),
        wide ? h('span', { style: { fontSize: '13px' } }, translator('actionLabel')) : null,
      );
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
            /* 缺文案不该让入口按钮炸掉 */
          }
          return zh[key] ?? key;
        };
      } catch (error) {
        console.warn('[dsh-chat] 文案绑定失败，回落中文', error);
      }

      /** 声明还没出现时 register 会抛 "not declared"；这种情况返回 null，让调用方稍后重试。 */
      function registerFooter(target, component) {
        try {
          return target.slots.register(
            { name: SLOT_FOOTER, id: KIND, order: 10, locale: NS },
            component,
          );
        } catch (error) {
          if (String(error && error.message).includes('is not declared')) return null;
          throw error;
        }
      }

      // 槽位由 dsh-client-ui-sidebar 的工厂声明，而它和本插件可能落在不同启动批次：
      // 注册太早会抛 "not declared"。这里按退避重试，等声明出现。
      step('footer action', () =>
        ctx.effect(() => {
          const backoff = [60, 200, 600, 1500, 3000];
          let attempt = 0;
          let timer = null;
          let disposer = null;

          const tryRegister = () => {
            timer = null;
            disposer = registerFooter(ctx, FooterAction);
            if (disposer) return;
            if (attempt >= backoff.length) {
              console.warn(
                `[dsh-chat] ${SLOT_FOOTER} 始终未声明，侧栏按钮已跳过；独立页面 ${PAGE_PATH} 仍然可用`,
              );
              return;
            }
            timer = setTimeout(tryRegister, backoff[attempt++]);
          };

          tryRegister();

          return () => {
            if (timer) clearTimeout(timer);
            if (typeof disposer === 'function') disposer();
            closeOverlay();
          };
        }, 'dsh-chat: footer action'),
      );
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale'];
    return module.exports;
  },
});
