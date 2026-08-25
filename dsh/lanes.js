// Lane assignment for the commit graph.
//
// A git history is a DAG rendered newest-first: each commit occupies one row,
// and each lane is a vertical track that one line of descent follows until a
// merge or a branch point moves it. The renderer only needs, per commit, its
// lane index and, per parent edge, the parent's lane — every line drawn is a
// segment between (row, lane) and (parentRow, parentLane).
//
// The algorithm walks commits newest-first over an `expected` array: cell i
// holds the hash lane i is waiting to receive, or null when the lane is free.
// A commit that some lane expects continues that lane; otherwise it takes the
// first free lane. Its first parent then occupies the commit's own lane
// (straight line down), and further parents occupy other free lanes, which is
// exactly what makes a merge fan out.

/**
 * Assign lanes to a newest-first commit list.
 *
 * @param {readonly {hash: string, parents: readonly string[]}[]} commits -
 *   commits in `git log` order (newest first), each with its parents in the
 *   order git reports them (first parent is the line the commit was on).
 * @returns {{rows: Map<string, number>, lanes: number[], edges: {from: number, to: number, toLane: number, fromLane: number, merge: boolean}[]}}
 *   per-commit lane index by hash, and the edge list the renderer draws.
 */
function assignLanes(commits) {
  const rowOf = new Map()
  commits.forEach((commit, row) => { rowOf.set(commit.hash, row) })

  /** Lane i waits for this hash, or null when the lane is free. */
  const expected = []
  const laneOf = new Map()
  const edges = []

  const laneWaitingFor = hash => expected.findIndex(waiting => waiting === hash)
  const firstFreeLane = () => expected.findIndex(waiting => waiting === null)

  for (let row = 0; row < commits.length; row += 1) {
    const commit = commits[row]

    let lane = laneWaitingFor(commit.hash)
    if (lane === -1) {
      const free = firstFreeLane()
      lane = free === -1 ? expected.length : free
    }
    // The commit consumes the lane's expectation; where its own line
    // continues is decided by its parents below.
    while (expected.length <= lane) expected.push(null)
    expected[lane] = null
    laneOf.set(commit.hash, lane)

    commit.parents.forEach((parent, index) => {
      const parentRow = rowOf.get(parent)
      // A shallow clone lists a missing parent; the edge simply cannot be
      // drawn, but the lanes around it must still settle.
      if (parentRow === undefined) return

      // First-registration wins: if some lane already waits for this parent,
      // the parent settles on that lane and this edge curves into it. This
      // mirrors gitgraph rendering — the lane a commit lands on belongs to
      // the child that claimed it first, and a lane never waits twice.
      let parentLane = laneWaitingFor(parent)
      if (parentLane !== -1) {
        edges.push({ from: row, to: parentRow, fromLane: lane, toLane: parentLane, merge: lane !== parentLane })
        return
      }
      if (index === 0) {
        // First parent with no claim yet continues this lane straight down.
        parentLane = lane
      } else {
        const free = firstFreeLane()
        parentLane = free === -1 ? expected.length : free
        while (expected.length <= parentLane) expected.push(null)
      }
      expected[parentLane] = parent
      edges.push({ from: row, to: parentRow, fromLane: lane, toLane: parentLane, merge: index > 0 })
    })
  }

  return {
    rows: rowOf,
    lanes: commits.map(commit => laneOf.get(commit.hash) ?? 0),
    edges,
  }
}

/**
 * Resolve the display color of one lane, cycling through the palette.
 *
 * The palette lives in the client, not here: this module must stay renderable
 * by tests with no DOM. The client indexes its palette by `lane % length`.
 *
 * @param {number} lane - lane index.
 * @param {number} paletteSize - client palette length.
 * @returns {number} palette index.
 */
function laneColorIndex(lane, paletteSize) {
  return lane % paletteSize
}

module.exports = { assignLanes, laneColorIndex }
