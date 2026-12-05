/**
 * 本文件由 scripts/build-client.mjs 自动生成，请勿直接编辑。
 * 客户端分片（按拼接顺序）：
 *   - lib/client/00-head.js
 *   - lib/client/10-style.js
 *   - lib/client/20-core.js
 *   - lib/client/30-rules.js
 *   - lib/client/40-mcp.js
 *   - lib/client/90-composer.js
 *   - lib/client/95-panel.js
 *   - lib/client/99-tail.js
 *
 * 修改流程：改 lib/client/*.js → node scripts/build-client.mjs
 */

/**
 * `z-dsh-control-center` client —— 精简为「规则 + MCP」两页，外加会话里的「规则」视图。
 *
 * **本文件由 `lib/client/*.js` 拼接生成**（`node scripts/build-client.mjs`），不要直接改它：
 * DSH 只按 `exports["./client"]` 提供一个 URL（`/plugins/<id>/client.js`），没有构建器可用，
 * 所以物理上必须是单文件；拼接式构建让源码仍按领域分片、每片都能单读。
 *
 * 浏览器侧是 `window.__ModuleLoader__.load` 手写的 CJS 风格 bundle（无第三方依赖）：
 * `react` / `@deepseek-ai/dsh-client-ui-primitives` 由宿主的冻结模块表提供。
 * 所有数据经 host HTTP API `/api/z-dsh-control-center` 读写，写操作回传完整 state，
 * 本侧**不做乐观更新**——单一真源在 host。
 *
 * 顶栏留白：桌面壳用 `titleBarOverlay` 把最小化/最大化/关闭按钮画在网页顶部，
 * 网页自己必须让位。这里不写死 36px，而是优先量 `env(titlebar-area-height)`，
 * 并且只在**真的会重叠**时补留白，避免白占一片空白。
 */

window.__ModuleLoader__.load({
  id: 'z-dsh-control-center',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const react = require('react')
    const { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } = react

    /* ── primitives 兼容层：DSH 0.2 整套改了图标的导出名 ──────────────────
       NEXT(0.2.0-rc.2) 把图标名从「尺寸后缀」换成「粗细后缀」。旧名一个都不剩，
       解构拿到 undefined 会在渲染时抛 React #130（Element type is invalid）。
       在入口处归一化一次，后面所有分片按新名拿到组件；实在没有对应项的降级成空组件。 */
    const RAW_PRIMITIVES = require('@deepseek-ai/dsh-client-ui-primitives')

    /** 旧图标名 → 当前实际存在的导出名（找不到返回 null）。 */
    function modernIconName(name) {
      const outlined = /^(Icon.+Outline)(\d+)$/.exec(name)
      if (outlined !== null) return `${outlined[1]}${Number(outlined[2]) >= 20 ? 'Medium' : 'Regular'}`
      const plain = /^(Icon.+?)(\d+)$/.exec(name)
      if (plain === null) return null
      const suffixes = Number(plain[2]) >= 20 ? ['Medium', 'Regular'] : ['Regular', 'Medium']
      for (const suffix of suffixes) {
        const candidate = `${plain[1]}${suffix}`
        if (RAW_PRIMITIVES[candidate] !== undefined) return candidate
      }
      return null
    }

    /** 兜底图标：名字对不上时用它，保证 `h(Component)` 不会拿到 undefined。 */
    function EmptyIcon() {
      return null
    }

    const primitives = new Proxy(RAW_PRIMITIVES, {
      get(target, property) {
        const value = target[property]
        if (value !== undefined) return value
        if (typeof property !== 'string' || property.startsWith('Icon') !== true) return value
        const modern = modernIconName(property)
        return modern !== null && target[modern] !== undefined ? target[modern] : EmptyIcon
      },
    })
    const h = react.createElement

    /** 注入面：`slots` 是插槽注册。 */
    const inject = ['slots']
    const NS = 'z-dsh-control-center'
    const API = '/api/z-dsh-control-center'
    const STYLE_ID = 'z-dsh-control-center-style'

    const {
      Button,
      Input,
      Modal,
      StateDot,
      IconCheckOutline16,
      IconCloseOutline16,
      IconContextInjectionOutline16,
      IconCordisPluginOutline14,
      IconEditOutline16,
      IconFolderOpenOutline16,
      IconLoadingOutline16,
      IconPlusOutline16,
      IconRefreshOutline16,
      IconSearchOutline16,
      IconSettingsOutline16,
      IconSparkle16,
      IconTrashOutline16,
      IconWarningOutline16,
      Tooltip,
    } = primitives

    /* ─────────────────────────── 顶栏留白测量 ─────────────────────────── */

    /** 量出网页顶部被窗口按钮占用的高度与（macOS）左侧占用宽度。 */
    function measureTitleBar() {
      const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent)
      // 先按 WCO 环境变量量真实值；测不到再退回平台经验值。
      let height = 0
      try {
        const probe = document.createElement('div')
        probe.style.cssText = 'position:fixed;top:0;left:0;visibility:hidden;height:env(titlebar-area-height,0px)'
        document.body.appendChild(probe)
        height = probe.getBoundingClientRect().height
        probe.remove()
      } catch {
        height = 0
      }
      if (!Number.isFinite(height) || height <= 0) height = isMac ? 28 : 36
      return { height, leftInset: isMac ? 76 : 0 }
    }

    /**
     * 只在自身顶部真的进入标题栏区域时补留白。
     *
     * 设置面板是居中弹窗：窗口够高时面板顶边在标题栏之下，此时补留白只会白占空间；
     * 窗口被压矮时面板顶边会上移，必须让位。用 layout effect + ResizeObserver 测，不轮询。
     */
    function useTitleBarGuard(ref) {
      const [guard, setGuard] = useState({ top: 0, left: 0 })
      useLayoutEffect(() => {
        const node = ref.current
        if (node === null) return undefined
        const bar = measureTitleBar()
        const apply = () => {
          const rect = node.getBoundingClientRect()
          const overlapTop = rect.top < bar.height ? bar.height - rect.top : 0
          const overlapLeft = rect.left < bar.leftInset ? bar.leftInset - rect.left : 0
          setGuard((previous) =>
            previous.top === overlapTop && previous.left === overlapLeft ? previous : { top: overlapTop, left: overlapLeft },
          )
        }
        apply()
        const observer = new ResizeObserver(apply)
        observer.observe(node)
        window.addEventListener('resize', apply)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', apply)
        }
      }, [ref])
      return guard
    }

    /* ─────────────────────────────── 样式 ─────────────────────────────── */

    /**
     * 全部样式一次性注入。
     *
     * 颜色一律走 CSS 变量（--dcc-* 这一族），深浅色主题只切换变量值——这样新增界面不需要
     * 再写一遍浅色/深色两套规则，也就不会出现「漏改一处、暗色下糊成一片」。
     */
    function installStyles() {
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.dataset.plugin = NS
      style.textContent = `
/* 调色板挂在全局作用域（而不是只挂在 .dcc 上）：设置页与聊天输入框上的
   优化按钮/状态条/灰罩都要用同一套颜色变量，只挂在 .dcc 里会让输入框那一侧取不到值。 */
html{--dcc-fg:#202124;--dcc-muted:#6b7280;--dcc-line:#e5e7eb;--dcc-soft:#f6f7f8;--dcc-card:#fff;
     --dcc-accent:#4d6bfe;--dcc-danger:#d93025;--dcc-warn:#b26a00;--dcc-ok:#1a7f37;
     --dcc-veil:rgba(120,126,140,.22);--dcc-sheen:rgba(120,155,255,.42)}
body[data-ds-dark-theme]{--dcc-fg:#f3f4f6;--dcc-muted:#9aa0a6;--dcc-line:#33363b;--dcc-soft:#232529;
     --dcc-card:#1b1b1d;--dcc-accent:#8aa4ff;--dcc-danger:#f28b82;--dcc-warn:#fdd663;--dcc-ok:#81c995;
     --dcc-veil:rgba(18,20,24,.45);--dcc-sheen:rgba(150,180,255,.30)}
.dcc{display:flex;flex-direction:column;min-height:0;height:100%;font-size:13px;color:var(--dcc-fg)}
.dcc-head{display:flex;align-items:center;gap:8px;padding:2px 0 10px}
.dcc-title{font-size:15px;font-weight:600;margin:0}
.dcc-sub{color:var(--dcc-muted);font-size:12px;margin-left:auto;text-align:right;line-height:1.5;max-width:60%}
.dcc-tabs{display:flex;gap:6px;border-bottom:1px solid var(--dcc-line);margin-bottom:16px;overflow-x:auto;scrollbar-width:thin}
.dcc-tab{appearance:none;border:0;background:none;padding:8px 14px;font:inherit;color:var(--dcc-muted);
  cursor:pointer;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;display:flex;align-items:center;gap:6px;white-space:nowrap}
.dcc-tab:hover{background:var(--dcc-soft);color:var(--dcc-fg)}
.dcc-tab[data-active='true']{color:var(--dcc-accent);border-bottom-color:var(--dcc-accent);font-weight:600}
.dcc-tab .dcc-count{font-size:11px;color:var(--dcc-muted);background:var(--dcc-soft);border-radius:999px;padding:0 6px}
.dcc-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.dcc-bar .dcc-grow{flex:1;min-width:120px}
/* 提示消息走浮窗（toast）：固定右下角、自动消失，不插进页面内容里。 */
.dcc-toast{position:fixed;right:20px;bottom:20px;z-index:1100;display:flex;gap:10px;align-items:flex-start;
  box-sizing:border-box;max-width:min(440px,80vw);padding:12px 14px;border-radius:10px;font-size:12px;line-height:1.6;
  background:var(--dcc-card);color:var(--dcc-fg);border:1px solid var(--dcc-line);
  border-left:3px solid var(--dcc-muted);box-shadow:0 10px 28px rgba(0,0,0,.22);
  animation:dcc-toast-in .18s ease-out}
.dcc-toast[data-tone='ok']{border-left-color:var(--dcc-ok)}
.dcc-toast[data-tone='warn']{border-left-color:var(--dcc-warn)}
.dcc-toast[data-tone='danger']{border-left-color:var(--dcc-danger)}
.dcc-toast .dcc-toast-icon{flex:none;margin-top:1px}
.dcc-toast .dcc-toast-text{flex:1;min-width:0;white-space:pre-line;word-break:break-word;max-height:40vh;overflow:auto}
.dcc-toast[data-tone='ok'] .dcc-toast-icon{color:var(--dcc-ok)}
.dcc-toast[data-tone='warn'] .dcc-toast-icon{color:var(--dcc-warn)}
.dcc-toast[data-tone='danger'] .dcc-toast-icon{color:var(--dcc-danger)}
@keyframes dcc-toast-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.dcc-layout{display:flex;flex-direction:column;min-height:0;flex:1}
.dcc-list{display:flex;flex-direction:column;gap:10px;overflow:auto;min-height:0;padding-right:2px}
.dcc-card{border:1px solid var(--dcc-line);border-radius:10px;background:var(--dcc-card);padding:12px 14px;
  display:flex;gap:12px;align-items:flex-start}
.dcc-card[data-off='true']{opacity:.55}
.dcc-card[data-pick='true']{cursor:pointer}
.dcc-col{display:flex;flex-direction:column;gap:5px;min-width:0;flex:1}
.dcc-name{font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap;word-break:break-word}
.dcc-desc{color:var(--dcc-muted);font-size:12px;line-height:1.5;word-break:break-word}
.dcc-meta{color:var(--dcc-muted);font-size:11px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;
  word-break:break-all}
.dcc-acts{display:flex;gap:4px;align-items:center;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end}
.dcc-badge{border:1px solid var(--dcc-line);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dcc-muted);white-space:nowrap}
.dcc-badge[data-tone='always']{color:var(--dcc-accent);border-color:currentColor}
.dcc-badge[data-tone='warn']{color:var(--dcc-warn);border-color:currentColor}
.dcc-badge[data-tone='danger']{color:var(--dcc-danger);border-color:currentColor}
.dcc-badge[data-tone='ok']{color:var(--dcc-ok);border-color:currentColor}
.dcc-empty{color:var(--dcc-muted);text-align:center;padding:28px 0;font-size:12px}
.dcc-err{color:var(--dcc-danger);font-size:12px;display:flex;gap:6px;align-items:center}
.dcc-err[data-tone='warn']{color:var(--dcc-warn)}
.dcc-form{display:flex;flex-direction:column;gap:12px}
.dcc-row2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.dcc-row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
.dcc-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.dcc-label{font-size:12px;font-weight:600}
.dcc-hint{font-size:11px;color:var(--dcc-muted);line-height:1.5}
.dcc-field input,.dcc-field select,.dcc-field textarea{font:inherit;color:inherit;background:var(--dcc-card);
  border:1px solid var(--dcc-line);border-radius:6px;padding:6px 8px;width:100%;box-sizing:border-box}
.dcc-field textarea{resize:vertical;line-height:1.6;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
/* 注入模式：只给两个可点的选项，不解释内部机制。 */
.dcc-modes{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.dcc-mode{border:1px solid var(--dcc-line);border-radius:10px;padding:12px 14px;cursor:pointer;background:var(--dcc-card);
  display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;transition:border-color .12s,box-shadow .12s}
.dcc-mode:hover{border-color:var(--dcc-accent)}
.dcc-mode[data-on='true']{border-color:var(--dcc-accent);box-shadow:inset 0 0 0 1px var(--dcc-accent);color:var(--dcc-accent)}
.dcc-mode .dcc-dot{width:14px;height:14px;border-radius:50%;border:1.5px solid var(--dcc-line);flex:none}
.dcc-mode[data-on='true'] .dcc-dot{border-color:var(--dcc-accent);box-shadow:inset 0 0 0 3px var(--dcc-accent)}
/* 开关一律用滑块（switch）：布尔设置项的唯一外观。 */
.dcc-switch{display:inline-flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;user-select:none}
.dcc-switch input{appearance:none;-webkit-appearance:none;flex:none;position:relative;width:36px;height:20px;margin:0;
  border-radius:999px;background:var(--dcc-line);cursor:pointer;transition:background .15s ease;outline:none}
.dcc-switch input::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;
  background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:transform .15s ease}
.dcc-switch input:checked{background:var(--dcc-accent)}
.dcc-switch input:checked::after{transform:translateX(16px)}
.dcc-switch input:disabled{opacity:.5;cursor:default}
.dcc-switchrow{display:flex;gap:10px;align-items:flex-start;padding:9px 0;border-bottom:1px solid var(--dcc-line)}
.dcc-switchrow:last-child{border-bottom:0}
.dcc-switchrow .dcc-col{gap:3px}
.dcc-foot{display:flex;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap}
.dcc-busy{display:flex;align-items:center;gap:6px;color:var(--dcc-muted);font-size:12px;margin-right:auto}
/* 弹窗尺寸：**必须写在 className（= .dialog）上**——原语把 .dialog 写死成
   width:min(380px,100%) + overflow:hidden，只改 contentClassName 的话更宽的内容会被裁掉。
   选择器用 [role='dialog'] + 类名提高特异性，避免和原语的 CSS Module 类比「谁后注入」。 */
[role='dialog'].dcc-dialog{width:min(720px,94vw);max-height:88vh}
[role='dialog'].dcc-dialog-wide{width:min(1060px,96vw)}
.dcc-modal{box-sizing:border-box;min-width:0;max-height:calc(88vh - 128px);overflow:auto;overscroll-behavior:contain;padding:2px}
/* 内容再长时滚的是这个区域；把标题行吸顶，免得滚动后连关闭按钮都找不到。
   背景用平台自己的 layer-2 令牌，取不到才退回本插件的卡片色（差值极小）。 */
[role='dialog'].dcc-dialog .dcc-modal>*:first-child{position:sticky;top:0;z-index:2;
  background:var(--dsw-alias-bg-layer-2,var(--dcc-card))}
.dcc-modal .dcc-field,.dcc-modal .dcc-form,.dcc-modal .dcc-narrow{min-width:0}
.dcc-modal .dcc-meta,.dcc-modal .dcc-desc{overflow-wrap:anywhere}
@media (max-width:720px){
  .dcc-row2,.dcc-row3,.dcc-modes{grid-template-columns:1fr}
}
.dcc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px}
.dcc-pick{border:1px solid var(--dcc-line);border-radius:8px;padding:8px 10px;background:var(--dcc-card);
  display:flex;gap:8px;align-items:center;cursor:pointer}
.dcc-pick[data-on='true']{border-color:var(--dcc-accent)}
.dcc-pick[data-off='true']{opacity:.6;cursor:default}
/* 只用来排版、本身不可点的卡片（如自定义扫描源，只有右侧的删除按钮可点）。 */
.dcc-pick-static{cursor:default}
/* 「从一堆条目里挑几条」用原生复选框，不用滑块：一屏几十项时，方框的「已选 / 未选」
   比滑块好扫，而滑块表达的是「这个开关的状态」。 */
.dcc-pick-check input[type='checkbox']{flex:none;width:15px;height:15px;margin:0;accent-color:var(--dcc-accent);cursor:pointer}
.dcc-pick-check[data-off='true'] input[type='checkbox']{cursor:default}
.dcc-pick .dcc-col{gap:2px}
.dcc-pick .dcc-pickswitch{flex:none;display:flex;align-items:center}
.dcc-table{width:100%;border-collapse:collapse;font-size:12px}
.dcc-table th,.dcc-table td{border-bottom:1px solid var(--dcc-line);padding:5px 6px;text-align:left;
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}
.dcc-table th{font-family:inherit;color:var(--dcc-muted);font-weight:600}
.dcc-scrollbox{border:1px solid var(--dcc-line);border-radius:8px;max-height:280px;overflow:auto;padding:0 8px}
.dcc-stat{display:flex;gap:14px;flex-wrap:wrap;color:var(--dcc-muted);font-size:12px}
.dcc-stat b{color:var(--dcc-fg);font-weight:600}
.dcc-split{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.dcc-split .dcc-grow{flex:1;min-width:180px}
.dcc-warnbox{border:1px solid var(--dcc-warn);color:var(--dcc-warn);border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.6}

/* ── 输入框上的 AI 优化：灰罩 + 从左往右扫过的光效 ──
   只盖**文字显示区域**（data-input-scroll 这个可滚动编辑区），
   不盖整张输入卡片，所以下排的「+ / 模型 / 发送」按钮保持可用/可见。 */
.dcc-optimizing [data-input-scroll]{position:relative;overflow-x:hidden}
.dcc-optimizing [data-input-scroll]::after{content:'';position:absolute;inset:0;border-radius:8px;background:var(--dcc-veil);
  z-index:6;cursor:progress;pointer-events:auto;animation:dcc-veil-in .16s ease-out;backdrop-filter:saturate(.35)}
.dcc-optimizing [data-input-scroll]::before{content:'';position:absolute;top:0;bottom:0;left:-45%;width:42%;z-index:7;pointer-events:none;
  border-radius:8px;filter:blur(3px);
  background:linear-gradient(100deg,transparent 0%,var(--dcc-sheen) 48%,transparent 100%);
  animation:dcc-sweep 1.15s cubic-bezier(.45,.05,.55,.95) infinite}
@keyframes dcc-sweep{from{left:-45%}to{left:103%}}
@keyframes dcc-veil-in{from{opacity:0}to{opacity:1}}
.dcc-optbtn{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;min-width:0}
.dcc-optbtn button{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--dcc-line);background:var(--dcc-card);
  color:var(--dcc-muted);border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;line-height:1.4}
.dcc-optbtn button:disabled{opacity:.55;cursor:default}
.dcc-optbtn button[data-tone='accent']{color:var(--dcc-accent);border-color:currentColor}
/* 「优化失败」是个按钮而不是只有 title 的徽标：手机上悬停不出提示，
   失败原因必须点得开（点开后在右下角浮层里给全文，见 90-composer.js）。 */
.dcc-optbtn button[data-tone='danger']{color:var(--dcc-danger);border-color:currentColor}
.dcc-optbtn .dcc-spin{animation:dcc-spin 1s linear infinite}
@keyframes dcc-spin{to{transform:rotate(360deg)}}
/* 悬停效果只在真的有指针时才有意义：触屏上 :hover 会在点完后粘住。 */
@media (hover:hover){
  .dcc-optbtn button:hover:not(:disabled){color:var(--dcc-accent);border-color:currentColor}
}
/* 触屏（手机）适配：上游自己的发送 / 追加按钮是 34px，而这两个按钮在 12px 字号 + 4px 内边距下
   只有 27px 高——手指按不准。这里**只抬高度**，横向留白反而收窄：
   窄到 320px 时输入行的可用宽度只有 224px，而上游那层 trailing 容器（flex:none）不会收缩，
   我们的按钮每宽 1px 就把整行顶出去 1px（实测按钮宽到 69px 时整行溢出 5px，宽 61px 时 0px）。 */
@media (pointer:coarse){
  .dcc-optbtn button{min-height:36px;padding:8px 8px}
  /* 「优化失败」在触屏上只留图标：省下的 67px 正是窄屏上把发送按钮顶出卡片的那 67px。 */
  .dcc-optbtn .dcc-chip-text{display:none}
}
/* 系统要求减少动效时，扫光改成静止的一层柔光（它只是「正在处理」的信号，不是必须的动画）。 */
@media (prefers-reduced-motion:reduce){
  .dcc-optimizing [data-input-scroll]::after{animation:none}
  .dcc-optimizing [data-input-scroll]::before{animation:none;left:0;width:100%;opacity:.3}
  .dcc-optbtn .dcc-spin{animation:none}
}
.dcc-narrow{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}

/* ── 控制中心整页（挂在 shell.overlay 上，覆盖整个窗口） ── */
.dcc-panel{position:fixed;inset:0;z-index:30;background:var(--dcc-card);overflow:hidden;box-sizing:border-box}
/* 整页顶部两条空行：面板盖住了应用标题栏，用户要求在上沿留两行呼吸位（与量出来的 padding 叠加）。 */
.dcc-padlines{display:flex;flex-direction:column;flex:none}
.dcc-padline{height:22px}
/* 页头一条做成可拖拽区（整页压住了原来的标题栏），按钮本身排除在外。
   顶部用 useTitleBarGuard 量出的 padding 让开 Windows 窗口按钮；页头再加一段自身 padding，
   把右上角的「关闭」往下压，避免与窗口自己的最小化/最大化/关闭挤在同一高度。 */
.dcc-panel-head{display:flex;align-items:center;gap:12px;padding:16px 20px 12px;border-bottom:1px solid var(--dcc-line);
  background:var(--dcc-soft);-webkit-app-region:drag}
.dcc-panel-head button{-webkit-app-region:no-drag}
.dcc-panel-head .dcc-title{font-size:16px}
.dcc-panel-head .dcc-sub{margin-left:auto;max-width:52%;font-size:11px}
.dcc-panel-body{flex:1;min-height:0;display:flex;flex-direction:column;padding:14px 20px 20px}
.dcc-panel .dcc-tabs{margin-bottom:10px}
/* 侧边栏底部入口：几何照抄平台自带的「设置」按钮（SettingsRoot.module.css 的 triggerRow/trigger）。
   三个入口（控制中心 / 远程控制 / 设置）必须同宽同高同内边距，否则在宽栏与收起栏里对不齐
   ——那个宽 4px 的外层包装（width:calc(100% + 4px) 与 margin:4px -2px）正是差异所在。 */
.dcc-sideentry-row{display:flex;flex:none;align-items:center;gap:8px;width:calc(100% + 4px);margin:4px -2px;position:relative}
.dcc-sideentry-row.dcc-sideentry-railrow{width:36px;margin:8px 0 10px}
.dcc-sideentry{box-sizing:border-box;display:flex;flex:1;align-items:center;gap:8px;width:auto;min-width:0;
  height:42px;margin:0;padding:0 10px 0 8px;appearance:none;border:0;background:0 0;
  color:var(--dsw-alias-label-primary,var(--dcc-fg));cursor:pointer;border-radius:var(--dsw-radius-md,12px);
  font:inherit;font-size:14px;line-height:22px;text-align:left;overflow:hidden}
.dcc-sideentry:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dcc-soft))}
.dcc-sideentry[data-active='true']{background:var(--dsw-alias-interactive-bg-hover,var(--dcc-soft))}
.dcc-sideentry.dcc-sideentry-rail{flex:none;justify-content:center;gap:0;width:36px;height:36px;margin:0;padding:0}
.dcc-sideentry-label{white-space:nowrap;overflow:hidden}
/* 项目规则的位置提示（会话「规则」视图用；控制中心不再有作用域切换条） */
.dcc-pathbar{color:var(--dcc-muted);font-size:12px;word-break:break-all;margin-bottom:8px}
/* 会话里的「规则」视图需要自己占满高度，并留出左右内边距（别抵到边缘） */
.dcc-view{height:100%;min-height:0;padding:12px 16px;box-sizing:border-box}
/* 导入备份的替换清单 */
.dcc-replacelist{margin:4px 0 4px 18px;padding:0;font-size:12px;line-height:1.7}
/* 控制中心自己的审批提问卡：平台把「提问」画成无色输入卡，四档选项挤在灰底上很容易点错。
   这里按 data-dcc-rule-ask（见 99-tail.js 的认领逻辑）补一条淡黄警示条与黄边，
   颜色沿用平台审批卡那一套 warn 变量，取不到时退回本插件自己的淡黄。 */
[data-dcc-rule-ask] > section{border:1px solid var(--dsw-alias-state-warn-secondary,var(--dcc-warn));overflow:hidden}
[data-dcc-rule-ask] > section::before{content:'控制中心 · 需要你确认';display:block;padding:6px 14px;
  background:var(--dsw-alias-state-warn-tertiary,rgba(253,214,99,.18));
  color:var(--dsw-alias-state-warn-primary,var(--dcc-warn));font-size:12px;font-weight:600}
/* 会话「规则」页签在位时（95-panel.js 给 <body> 打的标记）：平台的输入框与左右两条
   宽度拖动边缘跟这一页无关，拖了也不影响规则页，直接藏掉。 */
body[data-dcc-rules-view] [data-composer-card],
body[data-dcc-rules-view] [data-width-handle]{display:none}
/* 「模型」页（45-models.js）：换源思维导图画布。
   画布本身负责裁剪与平移手势，.dcc-world 是被 translate+scale 的那一层——
   SVG 连线与节点卡片共用同一个坐标系，所以拖动/缩放时线永远跟着节点走。 */
.dcc-canvasbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;
  color:var(--dsw-alias-label-secondary,var(--dcc-muted));padding:2px 0 6px}
.dcc-zoom{min-width:44px;text-align:center;font-variant-numeric:tabular-nums;color:var(--dcc-muted)}
.dcc-canvas{position:relative;flex:1 1 auto;min-height:420px;overflow:hidden;cursor:grab;touch-action:none;
  border:1px solid var(--dsw-alias-border-l2,var(--dcc-line));border-radius:12px;
  background:var(--dcc-card);
  background-image:radial-gradient(circle at 1px 1px,rgba(127,127,127,.22) 1px,transparent 0);
  background-size:22px 22px}
.dcc-canvas:active{cursor:grabbing}
.dcc-world{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.dcc-edges{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.dcc-edge{fill:none;stroke:var(--dsw-alias-state-warn-secondary,var(--dcc-warn));stroke-width:1.6}
/* 连线的点击热区：画得比线粗得多，细线也点得中；点它＝断开这条。 */
.dcc-edge-hit{fill:none;stroke:transparent;stroke-width:16;pointer-events:stroke;cursor:pointer}
.dcc-edge-hit:hover + .dcc-edge{stroke-width:3}
.dcc-node{position:absolute;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;gap:4px;
  padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dcc-line));border-radius:10px;
  background:var(--dcc-card);box-shadow:0 1px 2px rgba(0,0,0,.06);cursor:pointer;user-select:none;
  transition:box-shadow .12s ease,border-color .12s ease}
.dcc-node:hover{box-shadow:0 4px 14px rgba(0,0,0,.14)}
/* 链尾（失败就停）用虚线；选中的节点用醒目描边——连线时一眼知道从哪儿连出去；
   屏蔽的节点整张灰掉加斜纹，一眼看出「永远不会被切换过去」。 */
.dcc-node[data-end='true']{border-style:dashed}
.dcc-node[data-selected='true']{border-color:var(--dsw-alias-state-business-primary,var(--dcc-accent));
  box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary,var(--dcc-accent))}
.dcc-node[data-blocked='true']{opacity:.7;
  background-image:repeating-linear-gradient(135deg,transparent,transparent 6px,rgba(127,127,127,.12) 6px,rgba(127,127,127,.12) 12px)}
.dcc-node-head{display:flex;align-items:center;gap:6px}
.dcc-node-head .dcc-node-name{flex:1;min-width:0}
.dcc-node-block{flex:none;display:inline-flex;align-items:center;gap:3px;font-size:10px;color:var(--dcc-muted);
  cursor:pointer;user-select:none}
.dcc-node-block input{margin:0;width:12px;height:12px;cursor:pointer}
.dcc-node-name{font-size:13px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcc-node-prov{font-size:11px;color:var(--dcc-muted);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcc-node-foot{font-size:11px;color:var(--dcc-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`
      document.head.appendChild(style)
    }

    /* ─────────────────────────── 与 host 通信 ─────────────────────────── */

    /**
     * 把 host 返回的 state 补齐成客户端需要的形状。
     *
     * 存在的理由是一个真实会发生的窗口：客户端 bundle 是浏览器按 URL 取的（改完刷新页面就是新的），
     * 而 host 半侧要重启 DSH Desktop 才会重新加载。于是「新客户端 + 旧 host」必然出现一瞬——
     * 旧 host 的 `/state` 里没有 project 分区，直接读 `state.project.items` 会白屏。
     * 补齐成空形状后用户看到的是空列表而不是崩溃。
     */
    function withDefaults(raw) {
      const state = raw ?? {}
      return {
        root: state.root ?? '',
        paths: state.paths ?? {},
        budget: { rules: 0, ...(state.budget ?? {}) },
        rules: { items: [], activeCount: 0, alwaysCount: 0, ondemandCount: 0, injectBytes: 0, ...(state.rules ?? {}) },
        project: state.project ?? null,
        mcp: { ready: true, patch: null, items: [], error: null, syncError: null, legacy: [], legacyError: null, ...(state.mcp ?? {}) },
        settings: {
          rules: { approval: 'ask', allowedWorkspaces: [], ...(state.settings?.rules ?? {}) },
          ...(state.settings ?? {}),
        },
      }
    }

    /**
     * 读取完整状态。
     *
     * 项目规则按「工作区」隔离，所以 state 需要知道看哪个工作区：`workspace` 是显式路径，
     * `session` 交给 host 去解析（浏览器侧不必猜会话快照的形状）。
     */
    async function fetchState(target = {}) {
      const query = []
      if (target.workspace !== undefined && target.workspace !== '') query.push(`workspace=${encodeURIComponent(target.workspace)}`)
      else if (target.session !== undefined && target.session !== '') query.push(`session=${encodeURIComponent(target.session)}`)
      const suffix = query.length === 0 ? '' : `?${query.join('&')}`
      const response = await fetch(`${API}/state${suffix}`, { headers: { Accept: 'application/json' } })
      const payload = await response.json()
      if (payload.ok !== true) throw new Error(payload.error ?? '读取状态失败')
      return withDefaults(payload.state)
    }

    /** 读取某条规则的正文（规则要带 workspace 才能落到正确目录）。 */
    async function fetchBody(section, id, target = {}) {
      const query = [`section=${encodeURIComponent(section)}`, `id=${encodeURIComponent(id)}`]
      if (target.workspace !== undefined && target.workspace !== '') query.push(`workspace=${encodeURIComponent(target.workspace)}`)
      const payload = await (await fetch(`${API}/body?${query.join('&')}`, { headers: { Accept: 'application/json' } })).json()
      if (payload.ok !== true) throw new Error(payload.error ?? '读取正文失败')
      return payload.body
    }

    /**
     * 统一的写入口；返回 `{ state, result }`，失败时抛错（调用方决定怎么提示）。
     */
    async function postAction(payload) {
      const response = await fetch(`${API}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (result.ok !== true) {
        const failure = new Error(result.error ?? '操作失败')
        if (typeof result.code === 'string') failure.code = result.code
        throw failure
      }
      return { state: withDefaults(result.state), result: result.result }
    }

    /** GET 一个 JSON 接口（revision 轮询用）。 */
    async function getJson(path) {
      const payload = await (await fetch(`${API}${path}`, { headers: { Accept: 'application/json' } })).json()
      if (payload.ok !== true) throw new Error(payload.error ?? '读取失败')
      return payload
    }

    /** 通用 JSON POST（用于 /optimize 这类不返回 state 的接口）。 */
    async function postJson(path, payload) {
      const response = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (result.ok !== true) throw new Error(result.error ?? '操作失败')
      return result
    }

    /* ────────────────────────── 面板开合状态 ────────────────────────── */

    /**
     * 控制中心是一个**整页**（挂在 `shell.overlay` 上），不是设置里的一个分区。
     * 开合与「打开时停在哪一页」放在模块级 store 里，让侧边栏入口能把面板叫起来。
     */
    const panelListeners = new Set()
    const panelState = { open: false, tab: null }

    const panelStore = {
      get() {
        return panelState
      },
      open(tab) {
        panelState.open = true
        if (tab !== undefined && tab !== null) panelState.tab = tab
        for (const listener of panelListeners) listener()
      },
      close() {
        panelState.open = false
        for (const listener of panelListeners) listener()
      },
      setTab(tab) {
        panelState.tab = tab
        for (const listener of panelListeners) listener()
      },
      subscribe(listener) {
        panelListeners.add(listener)
        return () => panelListeners.delete(listener)
      },
    }

    /** 订阅面板状态。 */
    function usePanelState() {
      const [snapshot, setSnapshot] = useState(() => ({ ...panelStore.get() }))
      useEffect(() => panelStore.subscribe(() => setSnapshot({ ...panelStore.get() })), [])
      return snapshot
    }

    /* ────────────────────── 每个视图自己的数据控制器 ────────────────────── */

    /**
     * 一个视图的数据控制器：状态 + 错误 + 忙碌 + 统一写入口。
     */
    function useController(target = {}) {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [flash, setFlash] = useState(null)
      const workspace = target.workspace ?? ''
      const session = target.session ?? ''

      const refresh = useCallback(async () => {
        setBusy(true)
        try {
          setState(await fetchState({ workspace, session }))
          setError(null)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy(false)
        }
      }, [workspace, session])

      useEffect(() => {
        refresh()
      }, [refresh])

      // Agent 用 z_dsh_control_center_* 工具改完配置后，host 会 bump 版本号；
      // 这里轻量轮询 /revision，变了才重拉完整 state。
      useEffect(() => {
        let alive = true
        let last = undefined
        const check = async () => {
          try {
            const { revision } = await getJson('/revision')
            if (!alive) return
            if (last !== undefined && revision !== last) refresh()
            last = revision
          } catch {
            // 轮询失败静默忽略：下一轮再试。
          }
        }
        check()
        const timer = setInterval(check, 2500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [refresh])

      useEffect(() => {
        if (flash === null) return undefined
        const timer = setTimeout(() => setFlash(null), 8000)
        return () => clearTimeout(timer)
      }, [flash])

      const run = useCallback(
        async (payload) => {
          setBusy(true)
          try {
            const { state: next, result } = await postAction({
              ...payload,
              workspace: payload.workspace ?? workspace,
              session: payload.session ?? session,
            })
            setState(next)
            setError(null)
            return { ok: true, state: next, result }
          } catch (failure) {
            setError(failure.message)
            return { ok: false }
          } finally {
            setBusy(false)
          }
        },
        [workspace, session],
      )

      const act = useMemo(
        () => ({
          run,
          refresh,
          report: (failure) => setError(failure?.message ?? String(failure)),
          flash: (message) => setFlash(message),
        }),
        [run, refresh],
      )

      return { state, error, busy, flash, setFlash, act }
    }

    /* ────────────────────────── 通用小原子 ────────────────────────── */

    /** 字节数 → 人类可读。 */
    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(2)} MB`
    }

    function Field({ label, hint, children }) {
      return h(
        'label',
        { className: 'dcc-field' },
        h('span', { className: 'dcc-label' }, label),
        children,
        hint === undefined ? null : h('span', { className: 'dcc-hint' }, hint),
      )
    }

    function Badge({ tone, children }) {
      return h('span', { className: 'dcc-badge', 'data-tone': tone ?? 'plain' }, children)
    }

    function ErrorLine({ text, tone }) {
      if (text === null || text === undefined || text === '') return null
      return h(
        'div',
        { className: 'dcc-err', 'data-tone': tone ?? 'danger' },
        h(IconWarningOutline16, { size: 13 }),
        h('span', null, text),
      )
    }

    /**
     * 一次性提示：**浮窗（toast）**，固定在右下角、自动消失。
     */
    function Toast({ flash, onClose }) {
      if (flash === null || flash === undefined) return null
      const tone = flash.tone ?? 'ok'
      const icon = tone === 'ok' ? h(IconCheckOutline16, { size: 14 }) : h(IconWarningOutline16, { size: 14 })
      return h(
        'div',
        { className: 'dcc-toast', 'data-tone': tone, role: 'status' },
        h('span', { className: 'dcc-toast-icon' }, icon),
        h('div', { className: 'dcc-toast-text' }, flash.text),
        h(Button, { variant: 'ghost', size: 'sm', icon: h(IconCloseOutline16, { size: 13 }), onClick: onClose }, ''),
      )
    }

    /** 开关：一律用滑块（switch）。 */
    function Toggle({ checked, onChange, label, disabled }) {
      return h(
        'label',
        { className: 'dcc-switch' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          checked: checked === true,
          disabled: disabled === true,
          onChange: (event) => onChange(event.target.checked),
        }),
        label === '' || label === undefined ? null : label,
      )
    }

    function Empty({ text }) {
      return h('div', { className: 'dcc-empty' }, text)
    }

    /** 列表卡片：全站统一的条目外观。 */
    function Card({ off, title, badges, desc, meta, warning, error, children, actions, onPick }) {
      return h(
        'div',
        { className: 'dcc-card', 'data-off': off === true, 'data-pick': onPick !== undefined, onClick: onPick },
        h(
          'div',
          { className: 'dcc-col' },
          h(
            'div',
            { className: 'dcc-name' },
            title,
            ...(Array.isArray(badges) ? badges : badges === undefined || badges === null ? [] : [badges]).filter(
              (badge) => badge !== null && badge !== undefined && badge !== false,
            ),
          ),
          desc === undefined || desc === null || desc === '' ? null : h('div', { className: 'dcc-desc' }, desc),
          meta === undefined || meta === null || meta === '' ? null : h('div', { className: 'dcc-meta' }, meta),
          h(ErrorLine, { text: warning, tone: 'warn' }),
          h(ErrorLine, { text: error }),
          children ?? null,
        ),
        // `actions` 是单个 React 元素（h(RowActions, …)），当子节点渲染，不能展开。
        h('div', { className: 'dcc-acts' }, actions),
      )
    }

    /**
     * 条目右侧的「开关 + 编辑 + 删除」三件套。删除是二次确认。
     */
    function RowActions({ id, confirming, setConfirming, onEdit, onDelete, busy, toggle, extras }) {
      return [
        ...(extras ?? []),
        toggle === undefined || toggle === null ? null : toggle,
        onEdit === undefined ? null : h(Button, { key: 'edit', variant: 'ghost', size: 'sm', icon: h(IconEditOutline16, { size: 14 }), onClick: onEdit }, '编辑'),
        confirming === id
          ? h(Button, { key: 'del', variant: 'outline', size: 'sm', disabled: busy, onClick: onDelete }, '确认删除')
          : h(Button, { key: 'ask', variant: 'ghost', size: 'sm', icon: h(IconTrashOutline16, { size: 14 }), onClick: () => setConfirming(id) }, '删除'),
        confirming === id
          ? h(Button, { key: 'cancel', variant: 'ghost', size: 'sm', icon: h(IconCloseOutline16, { size: 14 }), onClick: () => setConfirming(null) }, '')
          : null,
      ]
    }

    /**
     * 表单弹窗的公共外壳。宽度必须落在 `className`（= .dialog）上。
     */
    function FormModal({ title, onClose, onSubmit, busy, submitLabel, wide, children, hint }) {
      return h(
        Modal,
        {
          open: true,
          onClose,
          title,
          closeLabel: '关闭',
          className: wide === true ? 'dcc-dialog dcc-dialog-wide' : 'dcc-dialog',
          contentClassName: 'dcc-modal',
          footer: h(
            'div',
            { className: 'dcc-foot' },
            busy ? h('span', { className: 'dcc-busy' }, h(IconLoadingOutline16, { size: 13 }), '保存中…') : null,
            hint === undefined ? null : h('span', { className: 'dcc-busy' }, hint),
            h(Button, { variant: 'outline', onClick: onClose }, '取消'),
            h(Button, { variant: 'primary', disabled: busy, onClick: onSubmit }, submitLabel ?? '保存'),
          ),
        },
        h('div', { className: 'dcc-form' }, children),
      )
    }

    /**
     * 用系统文件管理器打开目录，或定位到一个文件。
     *
     * **字段名必须和 host 对得上**：这里发 `path`（打开目录）或 `file`（定位文件）。
     * **失败必须说出来**：把错误回报给界面。
     *
     * @param target - `{ path }` 打开目录，或 `{ file }` 定位文件。
     * @param act - 页面的动作集（用它的浮层提示报错）。
     */
    async function reveal(target, act) {
      try {
        const { result } = await postAction({ section: 'reveal', ...target })
        if (act !== undefined) {
          act.flash({ tone: 'ok', text: `已在文件管理器中打开：${result?.target ?? target.path ?? target.file ?? ''}` })
        }
      } catch (failure) {
        if (act === undefined) throw failure
        act.flash({ tone: 'warn', text: `打开失败：${failure.message}` })
      }
    }

    /* ────────────────── 输入框优化按钮需要的那点开关 ────────────────── */

    const flagsStore = {
      value: null,
      listeners: new Set(),
      set(next) {
        this.value = next
        for (const listener of this.listeners) listener(next)
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
    }
    let flagsPromise
    /**
     * 拿不到 host 开关时的兜底：按「关 / 不可用」处理——优化按钮据此不渲染，
     * 而不是让用户点到一个必然报错的按钮。
     */
    const FLAGS_FALLBACK = {
      optimize: { enabled: false, available: false },
    }

    /** 拉取开关状态（同一次页面生命周期内只请求一次，除非强制刷新）。 */
    function loadFlags(force = false) {
      if (force) {
        flagsPromise = undefined
        flagsStore.set(null)
      }
      if (flagsPromise === undefined) {
        flagsPromise = getJson('/flags')
          .then((payload) => {
            flagsStore.set(payload.flags ?? FLAGS_FALLBACK)
            return payload.flags
          })
          .catch(() => {
            flagsStore.set(FLAGS_FALLBACK)
            return FLAGS_FALLBACK
          })
      }
      return flagsPromise
    }

    /** 订阅开关状态。 */
    function useFlags() {
      const [value, setValue] = useState(() => flagsStore.value)
      useEffect(() => {
        if (flagsStore.value === null) loadFlags()
        const sync = (next) => setValue(next)
        return flagsStore.subscribe(sync)
      }, [])
      return value
    }

    /* ──────────────────────────── 规则（全局 / 项目） ──────────────────────────── */

    /** 注入模式的两个选项：只给名字，不解释内部机制（用户知道这两个词就够了）。 */
    const RULE_MODES = [
      { id: 'always', label: '强加载' },
      { id: 'ondemand', label: '普通模式' },
    ]

    /** 模式在列表徽标上的显示名。 */
    function modeLabel(mode) {
      return mode === 'always' ? '强加载' : '普通模式'
    }

    /**
     * 「AI 改规则时的审批」三档，顺序即下拉顺序（与 host 侧 `settings.js` 的 `RULE_APPROVALS` 一一对应）。
     *
     * 这是**全局**档位，但项目规则视图与控制中心的规则页共用本组件，所以两个入口都能改——
     * 用户在「项目规则」页看到它才说得通：AI 改的规则里就包括项目规则。
     *
     * 「禁止一次」不在这里：它是「每次询问」时那个弹框上的一个按钮（只拒这一次，档位不动）。
     */
    const RULE_APPROVAL_CHOICES = [
      ['ask', '每次询问'],
      ['allow', '始终允许'],
      ['deny-always', '禁止且不再询问'],
    ]

    /** 选中某一档时的解释：说清「接下来会发生什么」。 */
    const RULE_APPROVAL_HINTS = {
      ask: 'AI 每次要改规则都弹框问你：本轮对话中始终允许 / 此工作区内始终允许 / 禁止一次 / 禁止且不再询问。',
      allow: 'AI 可以直接改规则，不再问你。',
      'deny-always': '一律拒绝 AI 改规则，不再询问；想恢复就改回「每次询问」。',
    }

    function RuleEditor({ draft, onClose, onSubmit, busy, scopeLabel }) {
      const [form, setForm] = useState(draft)
      const patch = (values) => setForm((previous) => ({ ...previous, ...values }))
      const isNew = draft.file === undefined
      return h(
        FormModal,
        {
          title: `${isNew ? '新建' : '编辑'}${scopeLabel === undefined ? '' : scopeLabel}规则`,
          onClose,
          busy,
          wide: true,
          onSubmit: () => onSubmit(form),
        },
        h(
          'div',
          { className: 'dcc-row2' },
          h(Field, { label: '名称' }, h('input', { value: form.name, onChange: (e) => patch({ name: e.target.value }), placeholder: '例如：驾驭工程核心规则' })),
          h(Field, { label: '描述' },
            h('input', { value: form.description, onChange: (e) => patch({ description: e.target.value }), placeholder: '一句话说清这条规则管什么' })),
        ),
        h(
          Field,
          { label: '模式' },
          h(
            'div',
            { className: 'dcc-modes' },
            ...RULE_MODES.map((mode) =>
              h(
                'div',
                { key: mode.id, className: 'dcc-mode', 'data-on': form.mode === mode.id, onClick: () => patch({ mode: mode.id }) },
                h('span', { className: 'dcc-dot' }),
                mode.label,
              ),
            ),
          ),
        ),
        h(Field, { label: '正文', hint: draft.file === undefined ? undefined : draft.path },
          h('textarea', { rows: 16, value: form.body, onChange: (e) => patch({ body: e.target.value }), placeholder: '规则正文…' })),
      )
    }

    /**
     * 规则列表 + 编辑，按作用域参数化。
     *
     * 全局规则（`~/.dsh/rules`）与项目规则（`<工作区>/.dsh/rules`）格式完全一样，
     * 所以整个界面只写一份：`scope` 决定读写哪个目录，`workspace` 决定是哪个项目。
     *
     * **作用域不是在这里切的**：控制中心只呈现全局规则，项目规则由会话里的「规则」视图负责
     * （那里的工作区来自会话本身，用户不必自己挑文件夹）。本组件因此不接受切换回调——
     * 作用域是调用方的事实，不是这一页的选项。
     *
     * @param props.scope - `'global'` 或 `'project'`。
     * @param props.workspace - 项目规则的工作区目录（scope=project 时用）。
     */
    function RulesSection({ state, act, busy, error, scope, workspace }) {
      const [query, setQuery] = useState('')
      const [editor, setEditor] = useState(null)
      const [confirming, setConfirming] = useState(null)
      const isProject = scope === 'project'
      const project = state.project
      const dir = isProject ? (project?.dir ?? '') : state.paths.rules
      const items = (isProject ? (project?.items ?? []) : state.rules.items).filter((rule) => {
        if (query.trim() === '') return true
        const needle = query.trim().toLowerCase()
        return `${rule.name} ${rule.description} ${rule.file}`.toLowerCase().includes(needle)
      })
      // 每个写操作都要带作用域：host 靠它决定落哪个目录。
      const scoped = (payload) => ({ ...payload, ...(isProject ? { scope: 'project', workspace } : {}) })

      // 「AI 改规则时的审批」存在插件设置里（全局档位，不分作用域）。
      const approval = state.settings?.rules?.approval ?? 'ask'
      const setApproval = async (value) => {
        const { ok } = await act.run({ section: 'settings', op: 'save', settings: { rules: { approval: value } } })
        if (ok) act.flash(`AI 改规则时的审批已设为「${RULE_APPROVAL_CHOICES.find(([id]) => id === value)?.[1] ?? value}」。`)
      }

      // 「此工作区内始终允许」豁免过的工作区：在审批弹框上点出来的，存在插件设置里。
      const exempt = state.settings?.rules?.allowedWorkspaces ?? []
      const clearExempt = async () => {
        const { ok } = await act.run({ section: 'settings', op: 'save', settings: { rules: { allowedWorkspaces: [] } } })
        if (ok) act.flash('已清除工作区豁免，AI 改规则会重新问你。')
      }

      const openCreate = () => setEditor({ name: '', description: '', mode: isProject ? 'always' : 'ondemand', enabled: true, body: '' })
      const openEdit = async (rule) => {
        try {
          const body = await fetchBody('rule', rule.file, isProject ? { workspace } : {})
          setEditor({ ...rule, body, enabled: rule.enabled !== false })
        } catch (failure) {
          act.report(failure)
        }
      }

      return h(
        'div',
        { className: 'dcc-layout' },
        isProject ? h('div', { className: 'dcc-pathbar' }, workspace === '' ? '这个会话还没有工作区' : `项目：${workspace}`) : null,
        h(
          'div',
          { className: 'dcc-bar' },
          h(Button, { variant: 'primary', icon: h(IconPlusOutline16, { size: 14 }), disabled: isProject && workspace === '', onClick: openCreate }, '新建规则'),
          h('span', { className: 'dcc-grow' }, h(Input, { icon: h(IconSearchOutline16, { size: 14 }), placeholder: '搜索规则…', value: query, onChange: (e) => setQuery(e.target.value) })),
          h(Button, { variant: 'outline', icon: h(IconRefreshOutline16, { size: 14 }), onClick: () => act.refresh() }, '刷新'),
          dir === '' ? null : h(Button, { variant: 'outline', icon: h(IconFolderOpenOutline16, { size: 14 }), onClick: () => reveal({ path: dir }, act) }, '打开目录'),
        ),
        h(
          'div',
          { className: 'dcc-stat' },
          h('span', null, `${isProject ? '项目' : '全局'}启用 ${isProject ? (project?.activeCount ?? 0) : state.rules.activeCount} 条`),
          h('span', null, `注入占用 ${(((isProject ? (project?.injectBytes ?? 0) : state.rules.injectBytes) || 0) / 1024).toFixed(1)} KB`),
        ),
        h(
          'div',
          { className: 'dcc-switchrow' },
          h(
            'div',
            { className: 'dcc-col' },
            h(Field, { label: 'AI 改规则时的审批', hint: RULE_APPROVAL_HINTS[approval] },
              h(
                'select',
                { value: approval, disabled: busy === true, onChange: (event) => setApproval(event.target.value) },
                ...RULE_APPROVAL_CHOICES.map(([id, label]) => h('option', { key: id, value: id }, label)),
              )),
          ),
        ),
        exempt.length === 0
          ? null
          : h(
              'div',
              { className: 'dcc-switchrow' },
              h(
                'div',
                { className: 'dcc-col' },
                h('span', { className: 'dcc-name' }, '已豁免的工作区'),
                h('span', { className: 'dcc-hint' }, `${exempt.join('、')} —— 这些工作区里 AI 改规则不再问你。`),
              ),
              h(Button, { variant: 'outline', disabled: busy === true, onClick: clearExempt }, '清除'),
            ),
        h(ErrorLine, { text: error }),
        h(
          'div',
          { className: 'dcc-list' },
          items.length === 0
            ? h(Empty, { text: isProject && workspace === '' ? '这个会话还没有工作区。' : query.trim() === '' ? '还没有规则。点「新建规则」开始。' : '没有匹配的规则。' })
            : null,
          ...items.map((rule) =>
            h(Card, {
              key: rule.file,
              off: rule.enabled !== true,
              title: rule.name,
              badges: [
                h(Badge, { key: 'mode', tone: rule.mode === 'always' ? 'always' : 'plain' }, modeLabel(rule.mode)),
                rule.enabled !== true ? h(Badge, { key: 'off', tone: 'warn' }, '已停用') : null,
                rule.error !== undefined ? h(Badge, { key: 'bad', tone: 'danger' }, '文件损坏') : null,
              ],
              desc: rule.description,
              meta: `${rule.file} · ${(rule.bytes / 1024).toFixed(1)} KB`,
              error: rule.error,
              actions: h(RowActions, {
                id: rule.file,
                confirming,
                setConfirming,
                busy,
                toggle: h(Toggle, {
                  checked: rule.enabled === true,
                  onChange: (value) => act.run(scoped({ section: 'rule', op: 'toggle', file: rule.file, enabled: value })),
                  label: '',
                }),
                onEdit: () => openEdit(rule),
                onDelete: () => act.run(scoped({ section: 'rule', op: 'delete', file: rule.file })),
              }),
            }),
          ),
        ),
        editor === null
          ? null
          : h(RuleEditor, {
              draft: editor,
              busy,
              scopeLabel: isProject ? '项目' : undefined,
              onClose: () => setEditor(null),
              onSubmit: async (form) => {
                const { ok } = await act.run(scoped({ section: 'rule', op: 'save', rule: form }))
                if (ok) setEditor(null)
              },
            }),
      )
    }

    /* ───────────────────────────── MCP 标签页 ───────────────────────────── */

    /** `KEY=VALUE` 多行文本 ↔ 对象。 */
    function parsePairs(text) {
      const out = {}
      for (const line of String(text).split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '' || trimmed.startsWith('#')) continue
        const index = trimmed.indexOf('=')
        if (index <= 0) continue
        out[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
      }
      return out
    }

    function formatPairs(record) {
      return Object.entries(record ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    }

    const STATUS_TEXT = { mounted: '已挂载', disabled: '已停用', error: '未激活', pending: '等待中' }

    function McpEditor({ draft, onClose, onSubmit, busy }) {
      const [form, setForm] = useState({
        ...draft,
        argsText: (draft.args ?? []).join('\n'),
        envText: formatPairs(draft.env),
        headersText: formatPairs(draft.headers),
        timeoutText: draft.toolCallTimeoutMs === undefined ? '' : String(draft.toolCallTimeoutMs),
      })
      const patch = (values) => setForm((previous) => ({ ...previous, ...values }))
      const isStdio = form.transport !== 'streamable-http'
      return h(
        FormModal,
        {
          title: draft.name === '' || draft.name === undefined ? '添加 MCP 服务器' : `编辑 MCP 服务器 · ${draft.name}`,
          onClose,
          busy,
          submitLabel: '保存并立即生效',
          onSubmit: () =>
            onSubmit({
              name: form.name,
              enabled: form.enabled !== false,
              transport: form.transport,
              command: form.command,
              args: form.argsText.split('\n').map((line) => line.trim()).filter((line) => line !== ''),
              env: parsePairs(form.envText),
              cwd: form.cwd,
              url: form.url,
              headers: parsePairs(form.headersText),
              toolCallTimeoutMs: form.timeoutText.trim() === '' ? undefined : Number(form.timeoutText),
              failOnStartupError: form.failOnStartupError === true,
            }),
        },
        h(
          'div',
          { className: 'dcc-row2' },
          h(Field, { label: '服务器名', hint: '字母/数字/下划线/连字符，1–32 位' },
            h('input', { value: form.name, onChange: (e) => patch({ name: e.target.value }), placeholder: '例如：playwright' })),
          h(Field, { label: '传输方式' },
            h(
              'select',
              { value: form.transport, onChange: (e) => patch({ transport: e.target.value }) },
              h('option', { value: 'stdio' }, 'stdio'),
              h('option', { value: 'streamable-http' }, 'streamable-http'),
            )),
        ),
        isStdio
          ? h(
              react.Fragment,
              null,
              h(Field, { label: '启动命令' },
                h('input', { value: form.command ?? '', onChange: (e) => patch({ command: e.target.value }), placeholder: '例如：npx 或 C:\\Tools\\my-mcp\\server.exe' })),
              h(Field, { label: '参数' },
                h('textarea', { rows: 3, value: form.argsText, onChange: (e) => patch({ argsText: e.target.value }), placeholder: '-y\n@playwright/mcp@latest' })),
              h(
                'div',
                { className: 'dcc-row2' },
                h(Field, { label: '环境变量', hint: '一行一个 KEY=VALUE' },
                  h('textarea', { rows: 3, value: form.envText, onChange: (e) => patch({ envText: e.target.value }), placeholder: 'GITHUB_TOKEN=xxx' })),
                h(Field, { label: '工作目录' },
                  h('input', { value: form.cwd ?? '', onChange: (e) => patch({ cwd: e.target.value }), placeholder: '留空则用会话工作目录' })),
              ),
            )
          : h(
              react.Fragment,
              null,
              h(Field, { label: '服务地址' },
                h('input', { value: form.url ?? '', onChange: (e) => patch({ url: e.target.value }), placeholder: 'http://localhost:3000/mcp' })),
              h(Field, { label: '请求头', hint: '一行一个 KEY=VALUE' },
                h('textarea', { rows: 3, value: form.headersText, onChange: (e) => patch({ headersText: e.target.value }), placeholder: 'Authorization=Bearer xxx' })),
            ),
        h(
          'div',
          { className: 'dcc-row2' },
          h(Field, { label: '单次调用超时' },
            h('input', { value: form.timeoutText, onChange: (e) => patch({ timeoutText: e.target.value }), placeholder: '60000' })),
          h(Field, { label: '选项' },
            h(Toggle, { checked: form.enabled !== false, onChange: (value) => patch({ enabled: value }), label: '对 Agent 启用' }),
            h(Toggle, { checked: form.failOnStartupError === true, onChange: (value) => patch({ failOnStartupError: value }), label: '启动失败时拒绝激活' })),
        ),
      )
    }

    function McpTab({ state, act, busy, error }) {
      const [editor, setEditor] = useState(null)
      const [confirming, setConfirming] = useState(null)
      const items = state.mcp.items ?? []
      const legacy = state.mcp.legacy ?? []
      const foreign = items.filter((server) => server.managed === false)
      const row = (server) => {
        const status = server.status ?? { state: 'pending' }
        const managed = server.managed !== false
        return h(Card, {
          key: server.rowId ?? server.name,
          off: server.enabled === false,
          title: server.name,
          badges: [
            h(StateDot, {
              key: 'dot',
              state: status.state === 'mounted' ? 'done' : status.state === 'error' ? 'error' : status.state === 'disabled' ? 'warning' : 'ongoing',
              size: 9,
            }),
            h(Badge, { key: 't', tone: status.state === 'mounted' ? 'ok' : status.state === 'error' ? 'danger' : 'plain' }, STATUS_TEXT[status.state] ?? status.state),
            h(Badge, { key: 'tr' }, server.transport),
            server.enabled === false ? h(Badge, { key: 'off', tone: 'warn' }, '不对 Agent 启用') : null,
            // 手工加进 profile 的官方行：只展示，不提供编辑/删除（改它请去配置文件）。
            managed ? null : h(Badge, { key: 'manual' }, '手工配置'),
          ],
          desc: server.transport === 'stdio' ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}`.trim() : server.url,
          meta: server.transport === 'stdio' && server.cwd !== undefined ? `cwd: ${server.cwd}` : '',
          error: status.error,
          actions: managed
            ? h(RowActions, {
                id: server.name,
                confirming,
                setConfirming,
                busy,
                toggle: h(Toggle, { checked: server.enabled !== false, onChange: (value) => act.run({ section: 'mcp', op: 'toggle', name: server.name, enabled: value }), label: '' }),
                onEdit: () => setEditor(server),
                onDelete: () => act.run({ section: 'mcp', op: 'delete', name: server.name }),
              })
            : null,
        })
      }
      return h(
        'div',
        { className: 'dcc-layout' },
        h(
          'div',
          { className: 'dcc-bar' },
          h(Button, { variant: 'primary', icon: h(IconPlusOutline16, { size: 14 }), onClick: () => setEditor({ name: '', transport: 'stdio', args: [], env: {}, enabled: true }) }, '添加服务器'),
          h('span', { className: 'dcc-grow' }),
          legacy.length > 0
            ? h(Button, { variant: 'outline', onClick: () => act.run({ section: 'mcp', op: 'migrate' }) }, `迁移旧配置（${legacy.length}）`)
            : null,
          h(Button, { variant: 'outline', icon: h(IconRefreshOutline16, { size: 14 }), onClick: () => act.run({ section: 'mcp', op: 'sync' }) }, '重新加载'),
          h(Button, { variant: 'outline', icon: h(IconFolderOpenOutline16, { size: 14 }), onClick: () => reveal({ file: state.paths.mcp }, act) }, '打开配置'),
        ),
        h(ErrorLine, { text: error }),
        h(ErrorLine, { text: state.mcp.error }),
        h(ErrorLine, { text: state.mcp.syncError }),
        h(ErrorLine, { text: state.mcp.legacyError }),
        h(
          'div',
          { className: 'dcc-hint' },
          `写入 ${state.mcp.patch ?? state.paths.mcp}：每台服务器是一条官方 @deepseek-ai/dsh-mcp-client 行，挂载与重连都归官方 Loader。`,
        ),
        legacy.length > 0
          ? h(
              'div',
              { className: 'dcc-hint' },
              `旧 ~/.dsh/mcp.json 里还有 ${legacy.length} 台没迁移：${legacy.map((server) => server.name).join('、')}。点「迁移旧配置」搬成官方行（同名跳过，旧文件保留）。`,
            )
          : null,
        h(
          'div',
          { className: 'dcc-list' },
          items.length === 0 ? h(Empty, { text: '还没有 MCP 服务器。' }) : null,
          ...items.map(row),
          foreign.length > 0
            ? h('div', { className: 'dcc-hint', key: 'foreign' }, `其中 ${foreign.length} 台是手工写进 profile 的官方行，这里只显示状态。`)
            : null,
        ),
        editor === null
          ? null
          : h(McpEditor, {
              draft: editor,
              busy,
              onClose: () => setEditor(null),
              onSubmit: async (server) => {
                const { ok } = await act.run({ section: 'mcp', op: 'save', server })
                if (ok) setEditor(null)
              },
            }),
      )
    }

    /* ──────────────── 输入框上的 AI 提示词优化（按钮 + 动画 + 撤销） ──────────────── */

    /**
     * 每个会话一份优化状态。
     *
     * 为什么按会话分：输入框是按会话挂载的，把状态放在模块级单一变量上，
     * 切会话后会看到「上一个会话的撤销按钮」——那是错的。
     *
     * 状态机：`idle → running → done →（撤销后回）idle`，失败时 `idle/… → error →（自动回）idle`。
     * 刻意**不**在输入框上/下再画一条「正在优化」的提示条——进行中只有「灰罩 + 扫光 + 按钮转圈」，
     * 完成即替换，错误只在按钮旁挂一个短暂的红点，让输入区保持干净。
     */
    const IDLE = { kind: 'idle' }
    const optimizeStates = new Map()
    const optimizeListeners = new Set()

    const optimizeStore = {
      get(sessionId) {
        return optimizeStates.get(sessionId) ?? IDLE
      },
      set(sessionId, next) {
        if (next.kind === 'idle') optimizeStates.delete(sessionId)
        else optimizeStates.set(sessionId, next)
        for (const listener of optimizeListeners) listener()
      },
      subscribe(listener) {
        optimizeListeners.add(listener)
        return () => optimizeListeners.delete(listener)
      },
    }

    /** 订阅「本会话」的优化状态。 */
    function useOptimizeState(sessionId) {
      const [state, setState] = useState(() => optimizeStore.get(sessionId))
      useEffect(() => {
        const sync = () => setState(optimizeStore.get(sessionId))
        sync()
        return optimizeStore.subscribe(sync)
      }, [sessionId])
      return state
    }

    /**
     * 优化进行中的输入区遮罩：把**文字显示区域**变灰、拦掉键鼠输入，并让一道光效从左往右扫过。
     *
     * 视觉部分走 CSS 伪元素（`.dcc-optimizing [data-input-scroll]::before/::after`），
     * 只覆盖文字显示区域（`data-input-scroll` 那个可滚动的编辑区），而不是整个输入卡片——
     * 卡片下排的「+ / 模型 / 发送」按钮不被盖住。
     * 本组件只负责「挂/摘 class」和「拦住输入事件」，不自己量尺寸、不画任何可见元素。
     */
    function ComposerVeil({ sessionId }) {
      const state = useOptimizeState(sessionId)
      const ref = useRef(null)
      const active = state.kind === 'running'
      useEffect(() => {
        const anchor = ref.current
        const card = anchor?.closest('[data-composer-card]')
        if (card === null || card === undefined) return undefined
        if (!active) {
          card.classList.remove('dcc-optimizing')
          return undefined
        }
        card.classList.add('dcc-optimizing')
        // 光效期间文字区不可输入：拦掉键盘与粘贴（捕获阶段先于编辑器的处理函数）。
        const block = (event) => {
          if (event.type === 'keydown' && event.key === 'Escape') return
          event.preventDefault()
          event.stopPropagation()
        }
        const types = ['keydown', 'keypress', 'beforeinput', 'paste', 'drop', 'cut']
        for (const type of types) card.addEventListener(type, block, true)
        const focused = document.activeElement
        if (focused !== null && typeof focused.blur === 'function' && card.contains(focused)) focused.blur()
        return () => {
          card.classList.remove('dcc-optimizing')
          for (const type of types) card.removeEventListener(type, block, true)
        }
      }, [active])
      return h('span', { key: 'anchor', ref, style: { display: 'none' } })
    }

    /**
     * 「撤销」还能不能点——它撤的是**刚写回输入框的那份优化结果**。
     *
     * 输入框空了就没有可撤的对象：宿主在一次成功发送里会把编辑器整篇清掉
     * （`send-committed` → 效果 `commit-draft`），而优化状态是按会话存在 store 里的，
     * 不清它的话按钮会**挂到下一段输入上**，看着像它还管着新写的内容。
     * 所以按钮的寿命挂在草稿上：草稿没了，按钮当帧就消失。
     */
    function canUndoOptimize(state, draft) {
      return state.kind === 'done' && typeof draft === 'string' && draft.trim() !== ''
    }

    /** ✨ 优化按钮 + 撤销按钮 + 失败提示（`conversation.input.right`）。 */
    function OptimizeButton({ sessionId, useInput, inputActions }) {
      const state = useOptimizeState(sessionId)
      const flags = useFlags()
      const [message, setMessage] = useState(null)
      const stripRef = useRef(null)
      const input = typeof useInput === 'function' ? useInput((snapshot) => snapshot) : undefined
      const draft = typeof input?.draft === 'string' ? input.draft : ''
      const running = state.kind === 'running'

      // 错误红色胶囊 8 秒后自己收走：不占输入区、不额外加一条提示行。
      useEffect(() => {
        if (state.kind !== 'error') return undefined
        const timer = setTimeout(() => optimizeStore.set(sessionId, IDLE), 8000)
        return () => clearTimeout(timer)
      }, [state.kind, sessionId])

      // 失败原因浮层与错误状态同生共死：错误自己收走时不能留下一个孤儿浮层。
      useEffect(() => {
        if (state.kind !== 'error') setMessage(null)
      }, [state.kind])

      /**
       * 发出去之后，把「撤销」的余地一起收掉。
       *
       * 宿主不给插件发「已发送」事件，能看到的信号就是**草稿变空**（成功发送会清空编辑器）。
       * 但不能只看草稿为空：写回草稿与状态落库不是同一帧，刚优化完那一帧草稿可能还是空的，
       * 照那样清会把按钮当场自己撤掉。所以先记住「见过非空草稿」，等它再变空才是真的发出去了。
       * 清 store 是必须的——否则下一次输入时，按会话存着的 `done` 会把按钮重新挂回来。
       */
      const armed = useRef(false)
      useEffect(() => {
        if (state.kind !== 'done') {
          armed.current = false
          return undefined
        }
        if (draft.trim() === '') {
          if (armed.current) {
            armed.current = false
            optimizeStore.set(sessionId, IDLE)
          }
          return undefined
        }
        armed.current = true
        return undefined
      }, [state.kind, draft, sessionId])

      /**
       * 点开失败原因：浮层**贴在输入卡片上方**。
       *
       * 为什么不用右下角那个固定的 `.dcc-toast` 位置：输入框本来就在窗口底部，
       * 那样浮层会正好盖住用户刚点的那颗按钮。这里现量一次卡片位置，把浮层放到它上面，
       * 而且用固定定位——任何宽度下都不会把输入卡片撑破。
       */
      const openMessage = () => {
        const card = stripRef.current?.closest('[data-composer-card]')
        const rect = card?.getBoundingClientRect()
        const gap = rect === undefined ? 20 : Math.round(window.innerHeight - rect.top + 12)
        setMessage({ bottom: Math.max(20, Math.min(gap, window.innerHeight - 96)) })
      }

      /**
       * 收起失败提示：浮层关掉、错误状态也一起清掉。
       *
       * 清状态是刻意的——失败时那颗按钮占的就是「优化」的位置，不清状态的话用户读完原因还得
       * 干等 8 秒自动过期才能重试。关掉即回到可用的「优化」。
       */
      const dismissError = () => {
        setMessage(null)
        optimizeStore.set(sessionId, IDLE)
      }

      const run = async () => {
        if (running) return
        const text = draft.trim()
        if (text === '') {
          optimizeStore.set(sessionId, { kind: 'error', message: '输入框是空的，先写点什么再优化。' })
          return
        }
        if (inputActions === undefined || typeof inputActions.setDraft !== 'function') {
          optimizeStore.set(sessionId, { kind: 'error', message: '这个版本的 DSH 没有暴露输入框写入接口，无法替换内容。' })
          return
        }
        optimizeStore.set(sessionId, { kind: 'running' })
        try {
          const result = await postJson('/optimize', { text })
          const optimized = String(result.optimized ?? '').trim()
          if (optimized === '') throw new Error('模型返回了空结果')
          inputActions.setDraft(optimized)
          optimizeStore.set(sessionId, {
            kind: 'done',
            original: text,
            optimized,
            route: `${result.provider}/${result.model}`,
          })
        } catch (failure) {
          optimizeStore.set(sessionId, { kind: 'error', message: failure?.message ?? String(failure) })
        }
      }

      const undo = () => {
        if (state.kind !== 'done') return
        if (inputActions !== undefined && typeof inputActions.setDraft === 'function') inputActions.setDraft(state.original)
        optimizeStore.set(sessionId, IDLE)
      }

      // 开关状态还没拿到（或已被设置页关掉）时，输入框上什么都不显示。
      if (flags === null || flags.optimize?.enabled !== true) return null

      return h(
        'div',
        { className: 'dcc-optbtn', ref: stripRef },
        // 失败时**占用同一个位置**（不再同时出现「优化失败」和「优化」两颗按钮）：
        //   1. 省宽度——320px 手机上输入行只剩 224px 可用，多一颗 31px 的按钮就能把发送按钮顶出卡片；
        //   2. 语义也更顺——出了错，用户要做的是「看发生了什么」，不是盲目再点一次。
        // 关掉浮层（或再点一次胶囊）就清掉错误状态，「优化」随即回来，所以不存在「等 8 秒才能重试」。
        state.kind === 'error'
          ? h(
              Tooltip,
              { label: state.message, side: 'top', delayMs: 400 },
              h(
                'button',
                {
                  type: 'button',
                  'data-tone': 'danger',
                  'aria-expanded': message !== null,
                  onClick: () => (message === null ? openMessage() : dismissError()),
                },
                h(IconWarningOutline16, { size: 13 }),
                // 文字在触屏上藏起来（见 .dcc-chip-text 的媒体查询）：窄屏上「优化失败」四个字
                // 要多占 67px。红色 + 感叹号已经说清「失败了」，原因点一下就有。
                h('span', { className: 'dcc-chip-text' }, '优化失败'),
              ),
            )
          : h(
              Tooltip,
              { label: running ? '正在优化…' : 'AI 优化提示词', side: 'top', delayMs: 400 },
              h(
                'button',
                { type: 'button', disabled: running, onClick: run },
                running ? h(IconLoadingOutline16, { size: 14, className: 'dcc-spin' }) : h(IconSparkle16, { size: 14 }),
                running ? '优化中…' : '优化',
              ),
            ),
        canUndoOptimize(state, draft)
          ? h(
              Tooltip,
              { label: `已按 ${state.route} 优化后写回输入框，点这里回到原文`, side: 'top', delayMs: 400 },
              h('button', { type: 'button', 'data-tone': 'accent', onClick: undo }, h(IconRefreshOutline16, { size: 13 }), '撤销'),
            )
          : null,
        message === null || state.kind !== 'error'
          ? null
          : h(
              'div',
              { className: 'dcc-toast', 'data-tone': 'danger', role: 'alert', style: { bottom: `${message.bottom}px` } },
              h('span', { className: 'dcc-toast-icon' }, h(IconWarningOutline16, { size: 14 })),
              h('div', { className: 'dcc-toast-text' }, state.message),
              h(Button, { variant: 'ghost', size: 'sm', icon: h(IconCloseOutline16, { size: 13 }), onClick: () => dismissError() }, ''),
            ),
      )
    }

    /* ──────────────── 控制中心整页 + 侧边栏入口 + 会话「规则」视图 ──────────────── */

    const TABS = [
      { id: 'rule', label: '规则', icon: IconContextInjectionOutline16 },
      { id: 'mcp', label: 'MCP 服务器', icon: IconCordisPluginOutline14 },
    ]

    /**
     * 侧边栏底部入口（`sidebar.footer.action`，正好在「设置」上方）。
     */
    function ControlCenterEntry({ wide }) {
      const panel = usePanelState()
      return h(
        'div',
        { className: wide ? 'dcc-sideentry-row' : 'dcc-sideentry-row dcc-sideentry-railrow' },
        h(
          'button',
          {
            type: 'button',
            className: wide ? 'dcc-sideentry' : 'dcc-sideentry dcc-sideentry-rail',
            'data-active': panel.open,
            'data-rail': wide ? undefined : 'true',
            title: '控制中心',
            'aria-label': '控制中心',
            onClick: () => (panel.open ? panelStore.close() : panelStore.open()),
          },
          h(IconSettingsOutline16, { size: wide ? 16 : 18 }),
          wide ? h('span', { className: 'dcc-sideentry-label' }, '控制中心') : null,
        ),
      )
    }

    /** 每个标签页右上角的条目数。 */
    function tabCount(state, id) {
      if (state === null) return null
      if (id === 'rule') return state.rules.items.length
      if (id === 'mcp') return state.mcp.items.length
      return null
    }

    /**
     * 控制中心整页。
     *
     * 挂在 `shell.overlay`（list 型、root 作用域）上，覆盖整个窗口——所以它是一个网页。
     * 顶部留白由 `useTitleBarGuard` 量出来：只在面板顶边真的压到 Windows 窗口按钮那一条时才补 padding。
     *
     * **这里只管全局规则**：项目规则由会话里的「规则」视图负责。
     */
    function ControlCenterPanel() {
      const panel = usePanelState()
      const rootRef = useRef(null)
      const guard = useTitleBarGuard(rootRef)
      const [tab, setTab] = useState('rule')
      const ctl = useController({})
      const { state, error, busy, flash, setFlash, act } = ctl

      // 外部（侧边栏入口）把面板叫起来时，切到它要求的那一页。
      useEffect(() => {
        if (!panel.open) return
        if (panel.tab !== null && panel.tab !== undefined) setTab(panel.tab)
      }, [panel.open, panel.tab])

      // Esc 关闭整页。
      useEffect(() => {
        if (!panel.open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') panelStore.close()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [panel.open])

      if (!panel.open) return null

      return h(
        'div',
        { className: 'dcc dcc-panel', ref: rootRef, style: { paddingTop: `${guard.top}px`, paddingLeft: `${guard.left}px` } },
        h(
          'div',
          { className: 'dcc-padlines', 'aria-hidden': 'true' },
          h('div', { className: 'dcc-padline' }),
          h('div', { className: 'dcc-padline' }),
        ),
        h(
          'div',
          { className: 'dcc-panel-head' },
          h('h2', { className: 'dcc-title' }, '控制中心'),
          h('div', { className: 'dcc-sub' }, state === null ? '加载中…' : `数据根目录 ${state.root}`),
          h(Button, { variant: 'outline', icon: h(IconCloseOutline16, { size: 14 }), onClick: () => panelStore.close() }, '关闭'),
        ),
        h(
          'div',
          { className: 'dcc-tabs' },
          ...TABS.map((item) =>
            h(
              'button',
              { key: item.id, type: 'button', className: 'dcc-tab', 'data-active': tab === item.id, onClick: () => setTab(item.id) },
              h(item.icon, { size: 14 }),
              item.label,
              tabCount(state, item.id) === null ? null : h('span', { className: 'dcc-count' }, tabCount(state, item.id)),
            ),
          ),
        ),
        h(Toast, { flash, onClose: () => setFlash(null) }),
        state === null
          ? h(Empty, { text: error === null ? '正在读取…' : `读取失败：${error}` })
          : h(
              'div',
              { className: 'dcc-panel-body' },
              tab === 'rule' ? h(RulesSection, { state, act, busy, error, scope: 'global', workspace: '' }) : null,
              tab === 'mcp' ? h(McpTab, { state, act, busy, error }) : null,
            ),
      )
    }

    /**
     * 会话里的「规则」视图（`conversation.view`，与「对话」「轨迹」并排）。
     *
     * 这是**项目规则**的唯一编辑入口。编辑的是当前会话工作区的项目规则：
     * host 用 session id 反查工作目录，浏览器侧因此不需要猜会话快照的形状。
     */
    function ProjectRulesView({ sessionId }) {
      const ctl = useController({ session: sessionId })
      // 平台的输入框与左右两条宽度拖动边缘跟规则页无关，本页在位时给 <body> 打标记。
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        document.body.setAttribute('data-dcc-rules-view', '')
        return () => document.body.removeAttribute('data-dcc-rules-view')
      }, [])
      const { state, error, busy, act } = ctl
      if (state === null) return h(Empty, { text: error === null ? '正在读取项目规则…' : `读取失败：${error}` })
      const workspace = state.project?.workspace ?? ''
      return h(
        'div',
        { className: 'dcc dcc-view' },
        h(Toast, { flash: ctl.flash, onClose: () => ctl.setFlash(null) }),
        h(RulesSection, { state, act, busy, error, scope: 'project', workspace }),
      )
    }

    /* ──────────────────────────── 插件接线 ──────────────────────────── */

    /**
     * 注册控制中心整页、侧边栏入口与会话「规则」视图。
     *
     * 各插槽的出现时机由宿主决定，所以统一用 `slots.inject(name, cb)`——
     * 它在目标插槽就绪时才执行 cb。会话视图需要 `conversation` 服务，放在
     * `ctx.inject(['conversation'])` 里注册：该服务缺失时整页与侧边栏入口照旧可用。
     */

    /**
     * 给控制中心自己的审批提问卡打上 `data-dcc-rule-ask`，由样式表把它画成带淡黄警示条的
     * 显眼卡（平台默认那张是无色输入卡，四档选项挤在灰底上很容易点错档位）。
     *
     * 卡片由平台的「提问」通道渲染，本插件拿不到它的组件树，只能用 DOM 观察认领；
     * 判据是卡片开头的文字——插件问的每张卡，header 都以「控制中心」开头。
     */
    function watchRuleAskCards() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      if (document.body === null || typeof document.querySelectorAll !== 'function') return
      let pending = false
      const mark = () => {
        pending = false
        document.querySelectorAll('[data-question-key]').forEach((frame) => {
          if (frame.getAttribute('data-dcc-rule-ask') === '1') return
          const head = (frame.textContent ?? '').slice(0, 60)
          if (head.includes('控制中心')) frame.setAttribute('data-dcc-rule-ask', '1')
        })
      }
      const schedule = () => {
        if (pending) return
        pending = true
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(mark)
        else setTimeout(mark, 0)
      }
      mark()
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true })
    }

    function apply(ctx) {
      installStyles()
      watchRuleAskCards()
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register({ name: 'sidebar.footer.action', id: 'z-dsh-control-center-entry', priority: 50 }, ControlCenterEntry),
      )
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register({ name: 'shell.overlay', id: 'z-dsh-control-center-panel', priority: 50 }, ControlCenterPanel),
      )
      ctx.inject(['conversation'], (conversationCtx) => {
        conversationCtx.slots.inject('conversation.view', () =>
          conversationCtx.slots.register(
            {
              name: 'conversation.view',
              // priority 5：夹在「对话」(0) 与「轨迹」(10) 之间。
              id: 'z-dsh-control-center-rules',
              priority: 5,
              label: () => '规则',
              inject: (sessionId) => ({ sessionId }),
            },
            ProjectRulesView,
          ),
        )
        // 输入框上的 ✨ 提示词优化按钮与优化进行中的灰罩。
        conversationCtx.slots.inject('conversation.input.right', () =>
          conversationCtx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'z-dsh-control-center-optimize',
              priority: 400,
              inject: (sessionId) => ({ sessionId }),
            },
            OptimizeButton,
          ),
        )
        conversationCtx.slots.inject('conversation.input.overlay', () =>
          conversationCtx.slots.register(
            {
              name: 'conversation.input.overlay',
              id: 'z-dsh-control-center-optimize-veil',
              priority: 10,
              inject: (sessionId) => ({ sessionId }),
            },
            ComposerVeil,
          ),
        )
      })
    }

    exports.apply = apply
    /** 注入面：`slots`（插槽注册）。 */
    exports.inject = inject
    /**
     * 测试接缝：`test/client-bundle.test.js` / `test/client-render-react.test.js` 在 node 侧
     * 把浏览器半侧跑起来时，需要直接拿到各页面组件。仅此导出，不对外使用。
     */
    exports.__internals = {
      withDefaults,
      panelStore,
      // 认领平台「提问」卡片的 DOM 观察器。
      dom: { watchRuleAskCards },
      tabs: { RulesSection, McpTab, ProjectRulesView, ControlCenterPanel, ControlCenterEntry },
      composer: {
        OptimizeButton,
        ComposerVeil,
        canUndoOptimize,
        optimizeStore,
        flagsStore,
      },
    }
    return module.exports
  },
})
