// dsh-git-graph — DeepSeek Harness plugin: a Git commit-graph view with
// worktree management.
//
// Host half. Two surfaces share one data layer:
//
//   - model tools `git_graph` and `git_worktree`, so the agent can reason
//     about history and worktrees like any other tool;
//   - one HTTP route the browser half fetches, serving the same JSON the
//     tools summarize — one query implementation, two consumers.
//
// Everything shells out through the harness subprocess seam with a fixed
// argv: a branch name is data to git, never a flag or a shell fragment.

const { join } = require('node:path')
const { assignLanes } = require('./lanes.js')
const { DEFAULT_LIMIT, logArgv, parseLog, parseRefs, parseWorktrees } = require('./git.js')

/** Seconds of read budget for one git query. */
const READ_TIMEOUT_MS = 30_000

/** Colors cycle client-side; the palette size must match the client's. */
exports.name = 'dsh-git-graph'
/**
 * Both seams are declared as injections on purpose: Cordis activates services
 * asynchronously, and a `ctx.get` at apply time reads a snapshot. Reading
 * webServer that way raced its activation and silently skipped the route —
 * the browser half then fetched the SPA fallback forever. Declaring the
 * injection makes the fiber wait; each surface still guards its own seam
 * against a deployment that provides only one of them.
 */
exports.inject = ['tools', 'webServer']

/** Cap on collected output of one invocation. */
const MAX_OUTPUT_BYTES = 2_000_000

/**
 * Run one git invocation in a directory.
 *
 * @param {object} ctx - Cordis context carrying the subprocess seam.
 * @param {string[]} argv - fixed git argument vector.
 * @param {string} root - working directory, usually the session cwd.
 * @param {AbortSignal} [signal] - caller cancellation.
 * @returns {Promise<string>} stdout.
 */
async function git(ctx, argv, root, signal) {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) throw new Error('dsh-git-graph: the subprocess service is unavailable')
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
  const handle = subprocess.spawn({
    argv: ['git', ...argv],
    cwd: root,
    stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_OUTPUT_BYTES }, stderr: { maxBytes: MAX_OUTPUT_BYTES } },
    // Termination grace the local seam requires; five seconds is the same
    // default the docker plugin uses for read-sized invocations.
    graceMs: 5000,
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  })
  let outcome
  try {
    outcome = await handle.done
  } catch (error) {
    throw new Error(`git ${argv[0]} could not run: ${String(error instanceof Error ? error.message : error).slice(0, 160)}`)
  }
  if (outcome.exitCode !== 0) {
    const errText = handle.collected.stderr === undefined ? '' : handle.collected.stderr.readFrom(0).text
    const detail = errText.trim().split('\n').slice(0, 3).join('; ')
    throw new Error(`git ${argv[0]} failed (exit ${String(outcome.exitCode)}): ${detail.slice(0, 200)}`)
  }
  return handle.collected.stdout === undefined ? '' : handle.collected.stdout.readFrom(0).text
}

/**
 * Load the graph document for one repository root.
 *
 * @param {object} ctx - Cordis context.
 * @param {string} root - repository working directory.
 * @param {number} [limit] - history depth.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<object>} the graph JSON the client renders.
 */
async function graphDocument(ctx, root, limit = DEFAULT_LIMIT, signal) {
  const [logOut, refOut, branchOut, worktreeOut] = await Promise.all([
    git(ctx, logArgv({ limit }), root, signal),
    git(ctx, ['for-each-ref', `--format=%(refname)\x1f%(objectname)`], root, signal),
    git(ctx, ['symbolic-ref', '--short', 'HEAD'], root, signal).catch(() => ''),
    git(ctx, ['worktree', 'list', '--porcelain'], root, signal),
  ])

  const commits = parseLog(logOut)
  const currentBranch = branchOut.trim()
  const refs = parseRefs(refOut, currentBranch)
  const { lanes, edges } = assignLanes(commits)

  const refsByHash = new Map()
  for (const ref of refs) {
    const list = refsByHash.get(ref.hash) ?? []
    list.push(ref)
    refsByHash.set(ref.hash, list)
  }

  return {
    root,
    currentBranch,
    commits: commits.map((commit, index) => ({
      hash: commit.hash,
      short: commit.hash.slice(0, 7),
      lane: lanes[index],
      parents: commit.parents,
      author: commit.author,
      timestamp: commit.timestamp,
      subject: commit.subject,
      refs: (refsByHash.get(commit.hash) ?? []).map(ref => ({
        name: ref.name,
        kind: ref.kind,
        current: ref.current,
      })),
    })),
    edges,
    worktrees: parseWorktrees(worktreeOut),
  }
}

/**
 * One-line summaries for the model tool: the graph is visual, and the model
 * needs topology, not pixels.
 *
 * @param {object} doc - the graph document.
 * @returns {string} model-facing text.
 */
function graphSummary(doc) {
  const lines = []
  const byHash = new Map(doc.commits.map(commit => [commit.hash, commit]))
  for (const commit of doc.commits) {
    const refs = commit.refs.map(ref => (ref.current ? `*${ref.name}` : ref.name)).join(', ')
    const parents = commit.parents.map(p => byHash.get(p)?.short ?? p.slice(0, 7)).join(' ')
    lines.push(
      `${commit.short} [lane ${String(commit.lane)}]${refs.length > 0 ? ` (${refs})` : ''} `
      + `${commit.subject} — parents: ${parents.length > 0 ? parents : '(root)'}`,
    )
  }
  return [
    `history of ${doc.root}${doc.currentBranch.length > 0 ? ` (on ${doc.currentBranch})` : ''}, newest first:`,
    ...lines,
    ...doc.worktrees.map(worktree => `worktree: ${worktree.root}${worktree.branch ? ` [${worktree.branch}]` : worktree.detached ? ' [detached]' : ''}`),
  ].join('\n')
}

/**
 * The plugin body.
 * @param {object} ctx - Cordis context.
 * @param {object} [rawConfig] - cordis.yml entry config.
 */
exports.apply = function apply(ctx, rawConfig = {}) {
  const limit = Number.isSafeInteger(rawConfig.limit) && rawConfig.limit > 0 ? rawConfig.limit : DEFAULT_LIMIT
  const route = rawConfig.route ?? '/git-graph'

  // Each surface is independent: a deployment without the tools service (a
  // plain route host) or without webServer (headless agent use) still gets
  // the other. A missing seam degrades that half, it never blocks the rest.
  const tools = ctx.get('tools')

  if (tools !== undefined) {
  ctx.effect(() => tools.register({
    name: 'git_graph',
    description: 'Show the commit graph of the current repository: commits with lanes, parents, refs, and worktrees. Newest first.',
    parameters: {
      limit: { type: 'number', description: 'History depth. Defaults to 300.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    timeoutMs: READ_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const doc = await graphDocument(ctx, process.cwd(), args?.limit ?? limit, exec.signal)
      return graphSummary(doc)
    },
  }), 'dsh-git-graph: git_graph')

  ctx.effect(() => tools.register({
    name: 'git_worktree',
    description: 'List git worktrees of the current repository with their branches.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    timeoutMs: READ_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const doc = await graphDocument(ctx, process.cwd(), limit, exec.signal)
      if (doc.worktrees.length === 0) return 'No worktrees.'
      return doc.worktrees
        .map(worktree => `${worktree.root} — ${worktree.branch ?? (worktree.detached ? 'detached' : 'bare')}`)
        .join('\n')
    },
  }), 'dsh-git-graph: git_worktree')
  }

  // The browser half fetches this route; the graph is the same document the
  // tools summarize, so both consumers see one truth.
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: route,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'GET only' }))
          return
        }
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const root = url.searchParams.get('root') ?? process.cwd()
          const depth = Number(url.searchParams.get('limit'))
          const doc = await graphDocument(ctx, root, Number.isSafeInteger(depth) && depth > 0 ? depth : limit)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(doc))
        } catch (error) {
          // git's own message (e.g. "not a git repository") is the useful
          // part; anything else is a stack that belongs in server logs, not
          // in a response body.
          const message = error instanceof Error ? error.message : 'graph query failed'
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: message.slice(0, 300) }))
        }
      },
    }), 'dsh-git-graph: graph route')
  }
}

module.exports.DEFAULT_LIMIT = DEFAULT_LIMIT
module.exports.graphDocument = graphDocument
module.exports.graphSummary = graphSummary
