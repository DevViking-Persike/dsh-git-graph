// Git CLI queries for the graph: commits with parents, refs, and worktrees.
//
// Everything runs through the harness subprocess seam with a fixed argv, the
// same discipline as the docker plugin: a branch or path name can never
// become a flag or a shell fragment, because there is no shell.

/** Field separator that cannot appear in a hash or a one-line subject. */
const US = '\x1f'

/** Default history depth; a full history of a large repo is not more useful. */
const DEFAULT_LIMIT = 300

/**
 * Parse `git log` records in the custom --format encoding.
 *
 * @param {string} stdout - raw git output.
 * @returns {{hash: string, parents: string[], author: string, timestamp: number, subject: string}[]}
 *   commits newest-first.
 */
function parseLog(stdout) {
  const commits = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const [hash, parentList, author, timestamp, subject] = line.split(US)
    if (hash === undefined) continue
    commits.push({
      hash,
      parents: parentList === undefined || parentList.length === 0 ? [] : parentList.split(' ').filter(p => p.length > 0),
      author: author ?? '',
      timestamp: Number(timestamp ?? 0),
      subject: subject ?? '',
    })
  }
  return commits
}

/**
 * Parse `git for-each-ref` records.
 *
 * The kind is derived from the FULL refname before shortening: a tag named
 * like a branch would classify wrong once `refs/tags/` is stripped.
 *
 * @param {string} stdout - raw git output, `%(refname)%(US)%(objectname)`.
 * @param {string} [currentBranch] - short name of the branch HEAD is on,
 *   from `symbolic-ref --short HEAD`. A hash cannot discriminate: two
 *   branches at the same commit would both read as current. Empty when HEAD
 *   is detached, in which case no ref is flagged.
 * @returns {{name: string, hash: string, kind: 'branch'|'tag'|'remote', current: boolean}[]}
 */
function parseRefs(stdout, currentBranch = '') {
  const refs = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const [refname, hash] = line.split(US)
    if (refname === undefined || hash === undefined) continue
    let kind = 'branch'
    if (refname.startsWith('refs/tags/')) kind = 'tag'
    else if (refname.startsWith('refs/remotes/')) kind = 'remote'
    else if (!refname.startsWith('refs/heads/')) continue
    const name = refname.replace(/^refs\/(heads|tags|remotes)\//, '')
    refs.push({
      name,
      hash,
      kind,
      current: kind === 'branch' && name === currentBranch,
    })
  }
  return refs
}

/**
 * Parse `git worktree list --porcelain`.
 *
 * @param {string} stdout - raw git output.
 * @returns {{root: string, head: string, branch: string|undefined, detached: boolean, bare: boolean, locked: string|undefined}[]}
 */
function parseWorktrees(stdout) {
  const worktrees = []
  let current = undefined
  const flush = () => {
    if (current !== undefined && current.root !== undefined) worktrees.push(current)
    current = undefined
  }
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush()
      current = { root: line.slice('worktree '.length), head: '', detached: false, bare: false }
      continue
    }
    if (current === undefined) continue
    if (line.startsWith('HEAD ')) current.head = line.slice(5)
    else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'detached') current.detached = true
    else if (line === 'bare') current.bare = true
    else if (line.startsWith('locked')) current.locked = line.slice(6).trim() || 'locked'
  }
  flush()
  return worktrees
}

/**
 * Build the git argv for one graph query.
 *
 * Exposed for tests: the argv is the security surface, so it is asserted, not
 * just executed.
 *
 * @param {object} [options] - `limit` overrides the depth.
 * @returns {string[]} argv for `git log`.
 */
function logArgv(options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT
  return [
    'log',
    `--format=%H${US}%P${US}%an${US}%at${US}%s`,
    `-${String(limit)}`,
    '--date-order',
  ]
}

module.exports = { DEFAULT_LIMIT, US, logArgv, parseLog, parseRefs, parseWorktrees }
