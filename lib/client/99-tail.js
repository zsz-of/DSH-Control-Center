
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
