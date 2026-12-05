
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
