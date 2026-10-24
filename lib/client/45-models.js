
    /* ──────────────── 「模型」标签页：自动换源的思维导图画布 ──────────────── */

    /** 画布上节点卡片的外框（连线端点按它算）。 */
    const NODE_W = 224
    const NODE_H = 92

    /** 自动排布：列宽（链与链之间）/ 行高（同一列里一层到下一层）。 */
    const COL_STEP = 300
    const ROW_STEP = 118

    /** 没连线的孤点垫在链右边，一列放几个。 */
    const GRID_ROWS = 4

    /** 排布时跟链最多跟多少跳（防手写出来的环）。 */
    const MAX_CHAIN_HOPS = 64

    const MIN_ZOOM = 0.4
    const MAX_ZOOM = 1.8

    /** `provider/model`——换源图、屏蔽项与坐标表都用这个键。 */
    function routeKeyOf(provider, model) {
      return `${provider}/${model}`
    }

    /** 目录里所有路由键（按「提供方 → 模型」的目录顺序）。 */
    function keysOf(providers) {
      const keys = []
      for (const provider of providers) {
        for (const model of provider.models) keys.push(routeKeyOf(provider.id, model.id))
      }
      return keys
    }

    /** 画布世界边界（比所有节点都大一圈，拖动/连线时不会撞到边）。 */
    function worldSizeOf(points) {
      let width = 1200
      let height = 800
      for (const point of Object.values(points)) {
        width = Math.max(width, point.x + NODE_W + 240)
        height = Math.max(height, point.y + NODE_H + 240)
      }
      return { width, height }
    }

    /** 只保留两端都在目录里、且目标没被屏蔽的箭头（箭头指着屏蔽项等于断链）。 */
    function liveRoutesOf(providers, routes, blocked) {
      const live = new Set(keysOf(providers))
      const skip = blocked instanceof Set ? blocked : new Set(blocked ?? [])
      const out = {}
      for (const [from, to] of Object.entries(routes ?? {})) {
        if (from === to) continue
        if (live.has(from) !== true || live.has(to) !== true) continue
        if (skip.has(to) === true) continue
        out[from] = to
      }
      return out
    }

    /**
     * 「整理」用的自动排布：**一条链一列、纵向按层级往下排**——列里第 n 个节点就是第 n 层
     * （失败后依次换过去的顺序就是从下往上数的那条路径）；链与链之间按**连线顺序**从左到右排，
     * 没连线的孤点垫在右边（每列 4 个）。
     *
     * 为什么不是「一个提供方一列」：这一页看的是「失败后往哪儿走」，按链排出来才是一条条
     * 一眼能读完的竖路径；提供方只是卡片上的一行小字。
     *
     * @param providers - host 给的提供方（决定孤点的先后顺序）。
     * @param routes - 换源图。
     * @param blocked - 屏蔽项（箭头指着它的当断链）。
     * @returns `{ 'provider/model': { x, y } }`。
     */
    function tidyPositions(providers, routes, blocked) {
      const keys = keysOf(providers)
      const live = new Set(keys)
      const skip = blocked instanceof Set ? blocked : new Set(blocked ?? [])
      const next = new Map()
      const incoming = new Set()
      for (const key of keys) {
        const target = routes[key]
        if (typeof target !== 'string' || target === '' || live.has(target) !== true) continue
        if (skip.has(target) === true) continue
        next.set(key, target)
        incoming.add(target)
      }
      const chains = []
      const visited = new Set()
      const walk = (start) => {
        const chain = []
        let cursor = start
        let guard = 0
        while (cursor !== undefined && visited.has(cursor) !== true && guard < MAX_CHAIN_HOPS) {
          visited.add(cursor)
          chain.push(cursor)
          cursor = next.get(cursor)
          guard += 1
        }
        return chain
      }
      // 先从头（没人指向它）开始走；剩下的都落在环里，各自起一条。
      for (const key of keys) if (incoming.has(key) !== true) chains.push(walk(key))
      for (const key of keys) if (visited.has(key) !== true) chains.push(walk(key))

      const lanes = []
      const singles = []
      for (const chain of chains) {
        if (chain.length > 1) lanes.push(chain)
        else if (chain.length === 1) singles.push(chain[0])
      }
      // 链的左右顺序 = **连线顺序**：先连出来的那条排前面（`routes` 的键按插入顺序遍历）。
      const routeOrder = new Map(Object.keys(routes ?? {}).map((key, index) => [key, index]))
      lanes.sort((left, right) => {
        const order = (chain) => {
          const at = routeOrder.get(chain[0])
          return at === undefined ? Number.MAX_SAFE_INTEGER : at
        }
        return order(left) - order(right)
      })

      // 一条链一列、**纵向按层级往下排**：列内第 n 个节点就在第 n 层。
      const out = {}
      lanes.forEach((chain, column) => {
        chain.forEach((key, level) => {
          out[key] = { x: column * COL_STEP, y: level * ROW_STEP }
        })
      })
      // 没连线的孤点垫在链右边，每列 4 个，免得二十个孤点拉出二十列空白。
      const baseColumn = lanes.length
      singles.forEach((key, index) => {
        out[key] = {
          x: (baseColumn + Math.floor(index / GRID_ROWS)) * COL_STEP,
          y: (index % GRID_ROWS) * ROW_STEP,
        }
      })
      return out
    }

    /** 存下来的手工坐标（只留目录里还在的、有限数字的）。 */
    function overridesOf(providers, saved) {
      const live = new Set(keysOf(providers))
      const out = {}
      for (const [key, value] of Object.entries(saved ?? {})) {
        if (live.has(key) !== true) continue
        if (value === null || typeof value !== 'object') continue
        if (Number.isFinite(value.x) !== true || Number.isFinite(value.y) !== true) continue
        out[key] = { x: value.x, y: value.y }
      }
      return out
    }

    /**
     * 一键铺一版：每个模型失败后换到**下一个提供方的第一个没被屏蔽的模型**，最后一个提供方不再换。
     *
     * 只给一个能用的起点——用户要的是在画布上顺手改，不是从零连几十条线。
     *
     * @param providers - host 给的提供方。
     * @param blocked - 屏蔽项。
     * @returns 换源图。
     */
    function autoRoutes(providers, blocked) {
      const skip = blocked instanceof Set ? blocked : new Set(blocked ?? [])
      const usable = (provider) =>
        provider.models.find((model) => skip.has(routeKeyOf(provider.id, model.id)) !== true)
      const routes = {}
      for (let index = 0; index < providers.length; index += 1) {
        const next = providers.slice(index + 1).find((provider) => usable(provider) !== undefined)
        if (next === undefined) break
        const first = usable(next)
        const target = routeKeyOf(next.id, first.id)
        for (const model of providers[index].models) {
          const key = routeKeyOf(providers[index].id, model.id)
          if (key === target || skip.has(key) === true) continue
          routes[key] = target
        }
      }
      return routes
    }

    /**
     * 图里有没有环。
     *
     * 有环不是错误（引擎用「这条会话已经试过的路由不再入选」收尾，不会转不停），但要在界面上
     * 说一声——不然用户会以为自己连错了。
     *
     * @param routes - 换源图。
     * @returns 是否存在环。
     */
    function hasCycle(routes) {
      const marks = new Map()
      const walk = (key) => {
        const mark = marks.get(key)
        if (mark === 2) return false
        if (mark === 1) return true
        marks.set(key, 1)
        const next = routes[key]
        const cyclic = typeof next === 'string' && next !== '' ? walk(next) : false
        marks.set(key, 2)
        return cyclic
      }
      for (const key of Object.keys(routes)) {
        if (walk(key)) return true
      }
      return false
    }

    /** 一条连线的路径：从源节点右边中点到目标节点左边中点（横向三次贝塞尔）。 */
    function edgePath(from, to) {
      const x1 = from.x + NODE_W
      const y1 = from.y + NODE_H / 2
      const x2 = to.x
      const y2 = to.y + NODE_H / 2
      const bend = Math.max(56, Math.abs(x2 - x1) * 0.45)
      return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
    }

    /** 把缩放夹在可用区间里。 */
    function clampZoom(zoom) {
      return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
    }

    /**
     * 模型页：自动换源的**思维导图画布**。
     *
     * 这一页就是那条换源规则的唯一入口：
     * 1. **点一个节点，再点另一个节点** → 把前者「失败后」连到后者（画出一条带箭头的线），
     *    连完**自动整理**一次，路径立刻排成一行行能读的链；
     * 2. **拖动节点**摆位置（坐标随策略保存），**拖空白**平移，**滚轮 / －＋**缩放，`整理`回到按链排布；
     * 3. **点连线**断开它——断开之后源节点就成了链尾：失败就停，让会话照常报余额不足；
     * 4. 卡片右上角的**屏蔽**：这个模型永远不会被切换**过去**（有箭头指着它也算链尾），
     *    但它自己失败时照样按它的箭头换走。
     *
     * 连线与屏蔽就是决策本身（host 侧的 `chooseRoute` 只读 `models.routes` + `models.blocked`）。
     *
     * @param props - `{ state, act, busy, error }`（与其他标签页一致）。
     * @returns 模型页。
     */
    function ModelTierTab({ state, act, busy, error }) {
      const models = state.models ?? {}
      const providers = Array.isArray(models.providers) ? models.providers : []
      const labelOf = new Map()
      const providerOf = new Map()
      for (const provider of providers) {
        for (const model of provider.models) {
          const key = routeKeyOf(provider.id, model.id)
          labelOf.set(key, typeof model.name === 'string' && model.name !== '' ? model.name : model.id)
          providerOf.set(key, typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id)
        }
      }
      const baseline = {
        autoSwitch: models.autoSwitch !== false,
        blocked: Array.isArray(models.blocked) ? [...models.blocked] : [],
        routes: liveRoutesOf(providers, models.routes, new Set(models.blocked ?? [])),
        positions: overridesOf(providers, models.positions),
      }
      const [form, setForm] = useState(() => JSON.parse(JSON.stringify(baseline)))
      const [dirty, setDirty] = useState(false)
      const [selected, setSelected] = useState(null)
      // 初始视角：稍微缩一点，一屏能先看到一小片图，再靠拖动/滚轮看全；
      // 100% 时首屏只能看到两三个节点，容易被误认为「没画出来」。
      const [view, setView] = useState({ x: 16, y: 16, zoom: 0.75 })
      /** 当前这次拖拽：`{ kind: 'node' | 'canvas', key?, startX, startY, originX, originY, moved }`。 */
      const drag = useRef(null)
      const canvasRef = useRef(null)

      const blockedSet = new Set(form.blocked)
      const patch = (values) => {
        setForm((previous) => ({ ...previous, ...values }))
        setDirty(true)
      }

      // 位置 = 自动按链排布 + `form.positions` 里的坐标。连线/断开/屏蔽会先把当前坐标整份
      // 钉进 `form.positions`，所以**规则怎么改都不会动卡片**；只有 `整理` 会清掉它重新排。
      const points = { ...tidyPositions(providers, form.routes, blockedSet), ...form.positions }
      const world = worldSizeOf(points)

      // 滚轮缩放：React 的 onWheel 在根上是被动的，preventDefault 不生效（页面会跟着滚），
      // 所以这里自己挂一个非被动监听。
      useEffect(() => {
        const element = canvasRef.current
        if (element === null || element === undefined) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const rect = element.getBoundingClientRect()
          const px = event.clientX - rect.left
          const py = event.clientY - rect.top
          setView((current) => {
            const zoom = clampZoom(current.zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12))
            const ratio = zoom / current.zoom
            return { zoom, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio }
          })
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [])

      const connect = (from, to) => {
        if (from === null || to === null || from === to) return
        if (blockedSet.has(to) === true) {
          act.flash({ tone: 'warn', text: `「${labelOf.get(to) ?? to}」已屏蔽，不能换到它：先取消它的屏蔽再连。` })
          setSelected(null)
          return
        }
        // 连线**绝不改坐标**：把当前坐标整份钉下来（`positions` 优先于自动排布），
        // 于是新连线只是多一条箭头，卡片一个都不动。想按新图重排就按 `整理`。
        patch({ routes: { ...form.routes, [from]: to }, positions: { ...points } })
        setSelected(null)
      }

      const unlink = (from) => {
        // 断开同样不碰坐标：先钉住当前坐标，再撤掉那条规则。
        const routes = { ...form.routes }
        delete routes[from]
        patch({ routes, positions: { ...points } })
        if (selected === from) setSelected(null)
      }

      const toggleBlocked = (key) => {
        const blocked = blockedSet.has(key)
          ? form.blocked.filter((item) => item !== key)
          : [...form.blocked, key]
        // 屏蔽一个节点＝它退出换源图：把指着它的箭头一起撤掉（否则留下一条指不进去的线）。
        // 坐标一样先钉住——屏蔽只是改规则，不是重排。
        const routes = { ...form.routes }
        for (const [from, to] of Object.entries(routes)) {
          if (to === key) delete routes[from]
        }
        patch({ blocked, routes, positions: { ...points } })
      }

      const onCanvasPointerDown = (event) => {
        if (event.button !== 0) return
        drag.current = {
          kind: 'canvas',
          startX: event.clientX,
          startY: event.clientY,
          originX: view.x,
          originY: view.y,
          moved: false,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }

      const onCanvasPointerMove = (event) => {
        const current = drag.current
        if (current === null || current.kind !== 'canvas') return
        const dx = event.clientX - current.startX
        const dy = event.clientY - current.startY
        if (Math.abs(dx) + Math.abs(dy) > 3) current.moved = true
        setView((value) => ({ ...value, x: current.originX + dx, y: current.originY + dy }))
      }

      const onCanvasPointerUp = () => {
        const current = drag.current
        drag.current = null
        // 点空白＝取消选择（真拖动过就只是平移）。
        if (current !== null && current.kind === 'canvas' && current.moved !== true) setSelected(null)
      }

      const onNodePointerDown = (event, key) => {
        if (event.button !== 0) return
        event.stopPropagation()
        const point = points[key]
        drag.current = {
          kind: 'node',
          key,
          startX: event.clientX,
          startY: event.clientY,
          originX: point.x,
          originY: point.y,
          moved: false,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }

      const onNodePointerMove = (event, key) => {
        const current = drag.current
        if (current === null || current.kind !== 'node' || current.key !== key) return
        const dx = event.clientX - current.startX
        const dy = event.clientY - current.startY
        if (Math.abs(dx) + Math.abs(dy) > 3) current.moved = true
        if (current.moved !== true) return
        // 拖动写的是**覆盖项**（只记这一条），这样「整理」还能把其余的按链重排。
        patch({
          positions: {
            ...form.positions,
            [key]: { x: current.originX + dx / view.zoom, y: current.originY + dy / view.zoom },
          },
        })
      }

      const onNodePointerUp = (_event, key) => {
        const current = drag.current
        drag.current = null
        if (current === null || current.kind !== 'node' || current.key !== key) return
        if (current.moved === true) return
        // 单击：没选就选中它；选的是它就取消；选了别的就连过去。
        if (selected === null) setSelected(key)
        else if (selected === key) setSelected(null)
        else connect(selected, key)
      }

      const save = async () => {
        const { ok } = await act.run({ section: 'model', op: 'save', models: form })
        if (ok) {
          setDirty(false)
          act.flash({ tone: 'ok', text: '换源图已保存。' })
        }
      }

      const reset = () => {
        setForm(JSON.parse(JSON.stringify(baseline)))
        setSelected(null)
        setDirty(false)
      }

      const keys = keysOf(providers)

      return h(
        'div',
        { className: 'dcc-layout' },
        h(
          'div',
          { className: 'dcc-bar' },
          h(
            'span',
            { className: 'dcc-grow' },
            h(
              'span',
              { className: 'dcc-desc' },
              '余额不足时照这张图换：**点一个节点，再点另一个节点 = 把「这条失败了」连到「那条」**（连线不动卡片位置）；没连线的模型失败就停。只改当前这条会话。',
            ),
          ),
          h(
            Button,
            {
              variant: 'outline',
              disabled: providers.length === 0,
              onClick: () => patch({ routes: autoRoutes(providers, blockedSet), positions: {} }),
            },
            '一键铺一版',
          ),
          h(Button, { variant: 'outline', disabled: !dirty, onClick: reset }, '撤销改动'),
          h(Button, { variant: 'primary', disabled: busy || !dirty, onClick: save }, '保存'),
        ),
        h(ErrorLine, { text: error }),
        h(
          'div',
          { className: 'dcc-switchrow' },
          h(
            'div',
            { className: 'dcc-col' },
            h('div', { className: 'dcc-name' }, '自动换模型'),
            h('div', { className: 'dcc-hint' }, '关掉之后余额不足只会在对话里报错：不换源，也不代发「继续」。'),
          ),
          h(Toggle, { checked: form.autoSwitch, onChange: (value) => patch({ autoSwitch: value }), label: '' }),
        ),
        models.available === false
          ? h(
              'div',
              { className: 'dcc-hint' },
              `平台没有给出模型目录（${models.error ?? 'sessionController 未挂载'}）：画布上还没有节点，策略仍可保存。`,
            )
          : null,
        form.blocked.length > 0
          ? h('div', { className: 'dcc-hint' }, `已屏蔽 ${form.blocked.length} 个模型：永远不会被切换过去。`)
          : null,
        hasCycle(form.routes)
          ? h(
              'div',
              { className: 'dcc-hint' },
              '图里有环：引擎靠「这条会话已经试过的路由不再入选」停下来，不会转不停；想在链尾停住就点掉环里的一条线。',
            )
          : null,
        h(
          'div',
          { className: 'dcc-canvasbar' },
          selected === null
            ? '点一个节点选中，再点另一个节点连线（连线不改位置）；拖节点摆位置，拖空白平移，滚轮缩放，点连线断开；「整理」＝一条链一列、按连线顺序纵向分层重排；卡片右上角「屏蔽」＝永不切换到它。'
            : `已选「${labelOf.get(selected) ?? selected}」：点另一个节点就连过去。`,
          selected === null ? null : h(Button, { variant: 'ghost', size: 'sm', onClick: () => unlink(selected) }, '断开它的线'),
          selected === null ? null : h(Button, { variant: 'ghost', size: 'sm', onClick: () => setSelected(null) }, '取消'),
          h('span', { className: 'dcc-grow' }),
          h(
            Button,
            { variant: 'ghost', size: 'sm', disabled: providers.length === 0, onClick: () => patch({ positions: {} }) },
            '整理',
          ),
          h(
            Button,
            { variant: 'ghost', size: 'sm', onClick: () => setView((value) => ({ ...value, zoom: clampZoom(value.zoom / 1.15) })) },
            '－',
          ),
          h('span', { className: 'dcc-zoom' }, `${Math.round(view.zoom * 100)}%`),
          h(
            Button,
            { variant: 'ghost', size: 'sm', onClick: () => setView((value) => ({ ...value, zoom: clampZoom(value.zoom * 1.15) })) },
            '＋',
          ),
        ),
        h(
          'div',
          {
            className: 'dcc-canvas',
            ref: canvasRef,
            onPointerDown: onCanvasPointerDown,
            onPointerMove: onCanvasPointerMove,
            onPointerUp: onCanvasPointerUp,
            onPointerCancel: onCanvasPointerUp,
          },
          providers.length === 0
            ? h(Empty, { text: '还没有可配置的模型：等平台给出目录后再来这一页。' })
            : h(
                'div',
                { className: 'dcc-world', style: { transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` } },
                h(
                  'svg',
                  { className: 'dcc-edges', width: world.width, height: world.height },
                  h(
                    'defs',
                    null,
                    h(
                      'marker',
                      {
                        id: 'dcc-mind-arrow',
                        viewBox: '0 0 10 8',
                        markerWidth: 9,
                        markerHeight: 7,
                        refX: 9,
                        refY: 4,
                        orient: 'auto',
                        markerUnits: 'strokeWidth',
                      },
                      h('path', { d: 'M0,0 L10,4 L0,8 z', style: { fill: 'var(--dcc-warn, #e0a63c)' } }),
                    ),
                  ),
                  ...Object.entries(form.routes).map(([from, to]) =>
                    h(
                      'g',
                      { key: `${from}->${to}` },
                      h('path', {
                        className: 'dcc-edge-hit',
                        d: edgePath(points[from], points[to]),
                        onClick: () => unlink(from),
                      }),
                      h('path', {
                        className: 'dcc-edge',
                        d: edgePath(points[from], points[to]),
                        markerEnd: 'url(#dcc-mind-arrow)',
                      }),
                    ),
                  ),
                ),
                ...keys.map((key) =>
                  h(
                    'div',
                    {
                      key,
                      className: 'dcc-node',
                      'data-selected': selected === key ? 'true' : 'false',
                      'data-end': form.routes[key] === undefined ? 'true' : 'false',
                      'data-blocked': blockedSet.has(key) ? 'true' : 'false',
                      style: {
                        left: `${points[key].x}px`,
                        top: `${points[key].y}px`,
                        width: `${NODE_W}px`,
                        height: `${NODE_H}px`,
                      },
                      onPointerDown: (event) => onNodePointerDown(event, key),
                      onPointerMove: (event) => onNodePointerMove(event, key),
                      onPointerUp: (event) => onNodePointerUp(event, key),
                      onPointerCancel: (event) => onNodePointerUp(event, key),
                    },
                    h(
                      'div',
                      { className: 'dcc-node-head' },
                      h('div', { className: 'dcc-node-name' }, labelOf.get(key) ?? key),
                      h(
                        'label',
                        {
                          className: 'dcc-node-block',
                          title: '屏蔽：永远不切换到这个模型（它自己失败时仍按它自己的箭头换走）',
                          onPointerDown: (event) => event.stopPropagation(),
                          onPointerUp: (event) => event.stopPropagation(),
                        },
                        h('input', {
                          type: 'checkbox',
                          checked: blockedSet.has(key),
                          onChange: () => toggleBlocked(key),
                        }),
                        '屏蔽',
                      ),
                    ),
                    h('div', { className: 'dcc-node-prov' }, providerOf.get(key) ?? ''),
                    h(
                      'div',
                      { className: 'dcc-node-foot' },
                      blockedSet.has(key)
                        ? '不切换到这里'
                        : form.routes[key] === undefined
                          ? '链尾 · 失败就停'
                          : `失败 → ${labelOf.get(form.routes[key]) ?? form.routes[key]}`,
                    ),
                  ),
                ),
              ),
        ),
      )
    }
