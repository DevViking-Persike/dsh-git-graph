// dsh-git-graph — browser half.
//
// Registers a dock button beside the conversation input that opens the commit
// graph: an SVG lane rendering of the history plus the worktree list. Data
// comes from the host route the same plugin serves.
//
// Delivered in module-loader format: the factory receives `require`, React
// among the seeded modules. No JSX, no build step.

window.__ModuleLoader__.load({ id: 'dsh-git-graph', factory: (require) => {
  const module = { exports: {} }
  const exports = module.exports
  const React = require('react')

  /** Lane colors cycling through a compact palette that reads on both themes. */
  const LANE_COLORS = ['#4f8ef7', '#e0567a', '#3fa376', '#c07a2e', '#8a6fd6', '#2fa3b8', '#d6603d', '#7a8a2e']

  /** Vertical distance between commit rows, and lane column distance. */
  const ROW_HEIGHT = 34
  const LANE_WIDTH = 26
  const DOT_RADIUS = 5
  const GRAPH_LEFT = 16

  /** The dock button's own state lives in the component; nothing persists. */
  function GitGraphButton() {
    const [open, setOpen] = React.useState(false)
    return React.createElement(
      'button',
      {
        type: 'button',
        onClick: () => { setOpen(value => !value) },
        title: open ? 'Fechar grafo do Git' : 'Abrir grafo do Git',
        style: {
          border: '1px solid var(--dsw-alias-border-2, #444)',
          background: 'transparent',
          color: 'inherit',
          borderRadius: 8,
          padding: '4px 10px',
          cursor: 'pointer',
          fontSize: 13,
        },
      },
      open ? '✕ grafo' : '⎇ grafo',
      open === true ? React.createElement(GraphPanel, { onClose: () => { setOpen(false) } }) : null,
    )
  }

  /** The panel: graph SVG on the left, worktrees list on the right. */
  function GraphPanel({ onClose }) {
    const [state, setState] = React.useState({ kind: 'loading' })
    const [root, setRoot] = React.useState('')

    React.useEffect(() => {
      if (root.length === 0) return
      const controller = new AbortController()
      setState({ kind: 'loading' })
      fetch(`/git-graph?root=${encodeURIComponent(root)}&limit=200`, { signal: controller.signal })
        .then(async response => {
          const body = await response.json()
          if (!response.ok) throw new Error(body.error ?? `HTTP ${String(response.status)}`)
          return body
        })
        .then(doc => { setState({ kind: 'ready', doc }) })
        .catch(error => {
          if (controller.signal.aborted) return
          setState({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
        })
      return () => { controller.abort() }
    }, [root])

    return React.createElement(
      'div',
      {
        style: {
          position: 'fixed',
          right: 16,
          bottom: 96,
          width: 'min(720px, 92vw)',
          maxHeight: '70vh',
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--dsw-alias-border-2, #444)',
          borderRadius: 12,
          background: 'var(--dsw-alias-bg-2, #1e1e1e)',
          color: 'inherit',
          boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
          zIndex: 60,
          overflow: 'hidden',
        },
      },
      React.createElement(PanelHeader, { root, rootState: root, onRoot: setRoot, onClose }),
      state.kind === 'loading' ? React.createElement('div', { style: { padding: 24, opacity: 0.7 } }, 'carregando grafo…')
        : state.kind === 'error' ? React.createElement('div', { style: { padding: 24, color: '#e0567a' } }, state.message)
        : React.createElement(Body, { doc: state.doc }),
    )
  }

  /** Path input and close control. */
  function PanelHeader({ root, rootState, onRoot, onClose }) {
    return React.createElement(
      'div',
      { style: { display: 'flex', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--dsw-alias-border-2, #333)' } },
      React.createElement('input', {
        value: rootState,
        onChange: event => { onRoot(event.target.value) },
        placeholder: 'caminho do repositório (ex: /Volumes/HDX/Dev/projeto)',
        style: {
          flex: 1,
          background: 'transparent',
          border: '1px solid var(--dsw-alias-border-2, #444)',
          borderRadius: 8,
          color: 'inherit',
          padding: '4px 8px',
          fontSize: 13,
        },
      }),
      React.createElement('button', {
        type: 'button',
        onClick: onClose,
        style: { background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 15 },
      }, '✕'),
    )
  }

  /** Scrollable graph plus the worktree strip. */
  function Body({ doc }) {
    return React.createElement(
      'div',
      { style: { overflow: 'auto', padding: '8px 0' } },
      React.createElement(CommitGraph, { doc }),
      React.createElement(WorktreeList, { worktrees: doc.worktrees }),
    )
  }

  /** The SVG lane rendering. */
  function CommitGraph({ doc }) {
    const commits = doc.commits
    const edges = doc.edges
    const laneCount = Math.max(1, ...commits.map(commit => commit.lane + 1))
    const width = GRAPH_LEFT + laneCount * LANE_WIDTH + 8
    const height = commits.length * ROW_HEIGHT

    const xOf = lane => GRAPH_LEFT + lane * LANE_WIDTH + LANE_WIDTH / 2
    const yOf = row => row * ROW_HEIGHT + ROW_HEIGHT / 2

    return React.createElement(
      'svg',
      { width: '100%', viewBox: `0 0 ${String(width)} ${String(height)}`, role: 'img', 'aria-label': 'grafo de commits' },
      edges.map((edge, index) => {
        const x1 = xOf(edge.fromLane)
        const y1 = yOf(edge.from)
        const x2 = xOf(edge.toLane)
        const y2 = yOf(edge.to)
        const midY = (y1 + y2) / 2
        const color = LANE_COLORS[edge.toLane % LANE_COLORS.length]
        const path = x1 === x2
          ? `M ${x1} ${y1} L ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
        return React.createElement('path', {
          key: `edge-${String(index)}`,
          d: path,
          stroke: color,
          strokeWidth: 1.6,
          fill: 'none',
          opacity: 0.9,
        })
      }),
      commits.map((commit, row) => {
        const x = xOf(commit.lane)
        const y = yOf(row)
        const color = LANE_COLORS[commit.lane % LANE_COLORS.length]
        return React.createElement(
          'g',
          { key: commit.hash, transform: `translate(${String(x)},${String(y)})` },
          React.createElement('circle', { r: DOT_RADIUS, fill: color, stroke: 'var(--dsw-alias-bg-2, #1e1e1e)', strokeWidth: 2 }),
          React.createElement('text', {
            x: GRAPH_LEFT + laneCount * LANE_WIDTH - commit.lane * LANE_WIDTH + 4,
            y: 4,
            fill: 'currentColor',
            fontSize: 12,
            fontFamily: 'ui-monospace, monospace',
          },
          `${commit.refs.map(ref => (ref.current ? `*${ref.name}` : ref.name)).join(' ')}`),
          React.createElement('text', {
            x: GRAPH_LEFT + laneCount * LANE_WIDTH + 12,
            y: 4,
            fill: 'currentColor',
            fontSize: 12,
            opacity: 0.9,
          },
          `${commit.short} ${commit.subject}`),
          React.createElement('title', null, `${commit.hash}\n${commit.author}\n${commit.subject}`),
        )
      }),
    )
  }

  /** The worktree strip under the graph. */
  function WorktreeList({ worktrees }) {
    if (!Array.isArray(worktrees) || worktrees.length === 0) return null
    return React.createElement(
      'div',
      { style: { borderTop: '1px solid var(--dsw-alias-border-2, #333)', padding: '8px 12px', fontSize: 12 } },
      React.createElement('div', { style: { opacity: 0.7, marginBottom: 4 } }, 'worktrees'),
      ...worktrees.map(worktree => React.createElement(
        'div',
        { key: worktree.root, style: { fontFamily: 'ui-monospace, monospace', padding: '2px 0' } },
        `${worktree.root}${worktree.branch ? ` [${worktree.branch}]` : worktree.detached ? ' [detached]' : ' [bare]'}`,
      )),
    )
  }

  // Pure components exported for reuse and for the package's own tests.
  exports.CommitGraph = CommitGraph
  exports.WorktreeList = WorktreeList

  exports.inject = ['slots']
  exports.apply = function apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return
    slots.inject('conversation.input.dock', () => slots.register(
      { name: 'conversation.input.dock', id: 'git-graph', order: 40 },
      () => React.createElement(GitGraphButton),
    ))
  }

  return module.exports
} })
