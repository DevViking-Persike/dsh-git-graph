// The host half over a real repository: graph document, tool registration,
// and the HTTP route the browser fetches.
//
// The subprocess seam is faked with node's own child_process — same argv, no
// shell — wrapped in the handle shape the plugin reads. The web route runs on
// a real node:http server so the handler is exercised as HTTP, not called.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { execFileSync } = require('node:child_process')
const { createServer } = require('node:http')
const { mkdtempSync, rmSync, realpathSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const plugin = require('../dsh/index.js')

/** A subprocess seam that really executes git through node, no shell. */
function fakeSubprocess() {
  return {
    spawn({ argv, cwd, signal }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      const abort = () => { child.kill('SIGKILL') }
      signal?.addEventListener('abort', abort, { once: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      const done = new Promise(resolve => {
        child.on('close', (code, signalName) => {
          signal?.removeEventListener('abort', abort)
          resolve({ exitCode: signalName === 'SIGKILL' ? -1 : (code ?? -1) })
        })
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
        },
      }
    },
  }
}

/** A scratch repo with a merge, mirroring the data tests. */
function scratchRepo() {
  const root = mkdtempSync(join(tmpdir(), 'git-graph-host-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 'Tester')
  const commit = subject => {
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', subject], { cwd: root })
    return git('rev-parse', 'HEAD').trim()
  }
  commit('main-1')
  git('checkout', '-q', '-b', 'feature')
  commit('feature-1')
  git('checkout', '-q', 'main')
  commit('main-2')
  git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature')
  git('tag', 'v1')
  return { root, git, commit, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A context with fake seams that record registrations. */
function fakeCtx() {
  const registered = { tools: [], routes: [] }
  const disposers = []
  const tools = { register: tool => { registered.tools.push(tool); return () => {} } }
  const webServer = { register: route => { registered.routes.push(route); return () => {} } }
  return {
    registered,
    disposers,
    get: name => (name === 'subprocess' ? fakeSubprocess() : name === 'tools' ? tools : name === 'webServer' ? webServer : undefined),
    effect: (fn, label) => { disposers.push({ dispose: fn(), label }) },
  }
}

/** Run one graph query through the plugin's exported document builder. */
async function documentFor(repo, extra = {}) {
  const ctx = { get: name => (name === 'subprocess' ? fakeSubprocess() : undefined) }
  const { graphDocument } = plugin
  return graphDocument(ctx, repo.root, extra.limit, undefined)
}

test('the graph document carries lanes, refs, and the merge topology', async () => {
  const repo = scratchRepo()
  try {
    const doc = await documentFor(repo)
    const merge = doc.commits.find(commit => commit.subject === 'merge feature')

    assert.equal(doc.currentBranch, 'main')
    assert.equal(doc.commits[0].hash, merge.hash)
    assert.equal(merge.parents.length, 2)
    // The merge sits on lane 0 and carries the current-branch label.
    assert.equal(merge.lane, 0)
    assert.ok(merge.refs.some(ref => ref.name === 'main' && ref.current))
    assert.ok(merge.refs.some(ref => ref.name === 'v1' && ref.kind === 'tag'))
    // The side commit rode its own lane.
    assert.equal(doc.commits.find(c => c.subject === 'feature-1').lane, 1)
    assert.ok(Array.isArray(doc.edges) && doc.edges.length >= 4)
    // The main worktree is listed with its branch.
    assert.equal(doc.worktrees[0].branch, 'main')
  } finally { repo.cleanup() }
})

test('the model summary names lanes, refs, and parents', async () => {
  const repo = scratchRepo()
  try {
    const doc = await documentFor(repo)
    const { graphSummary } = plugin
    const text = graphSummary(doc)

    assert.ok(text.includes('[lane 0]'))
    assert.ok(text.includes('*main'))
    assert.ok(text.includes('merge feature'))
    assert.ok(text.includes('worktree:'))
  } finally { repo.cleanup() }
})

test('both seams are declared as injections so activation waits for them', () => {
  // ctx.get at apply time is a snapshot; without the declaration the route
  // raced webServer's activation and never mounted.
  assert.deepEqual(plugin.inject, ['tools', 'webServer'])
})

test('apply registers both tools and the route, inside effects', () => {
  const ctx = fakeCtx()
  plugin.apply(ctx, {})

  assert.deepEqual(ctx.registered.tools.map(tool => tool.name).sort(), ['git_graph', 'git_worktree'])
  assert.equal(ctx.registered.routes.length, 1)
  assert.equal(ctx.registered.routes[0].path, '/git-graph')
})

test('a deployment without the tools service still mounts the route', () => {
  const registered = { routes: [] }
  const routeOnly = {
    get: name => (name === 'webServer' ? { register: r => { registered.routes.push(r); return () => {} } } : undefined),
    effect: fn => { fn() },
  }
  plugin.apply(routeOnly, {})

  assert.equal(registered.routes.length, 1)
})

test('a headless deployment without webServer still mounts the tools', () => {
  const registered = { tools: [] }
  const toolsOnly = {
    get: name => (name === 'tools' ? { register: t => { registered.tools.push(t); return () => {} } } : undefined),
    effect: fn => { fn() },
  }
  plugin.apply(toolsOnly, {})

  assert.deepEqual(registered.tools.map(tool => tool.name).sort(), ['git_graph', 'git_worktree'])
})

test('the route serves the graph as JSON over real HTTP', async () => {
  const repo = scratchRepo()
  const ctx = fakeCtx()
  plugin.apply(ctx, {})
  const route = ctx.registered.routes[0]
  const server = createServer(route.handler)
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/git-graph?root=${encodeURIComponent(realpathSync(repo.root))}`
    const response = await fetch(url)
    const doc = await response.json()

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.ok(doc.commits.length === 4)
  } finally {
    server.close()
    repo.cleanup()
  }
})

test('a non-GET request is refused before touching git', async () => {
  const ctx = fakeCtx()
  plugin.apply(ctx, {})
  const route = ctx.registered.routes[0]
  const server = createServer(route.handler)
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/git-graph`, { method: 'POST' })

    assert.equal(response.status, 405)
  } finally { server.close() }
})

test('a directory that is not a repository answers 502 with the git diagnosis', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'git-graph-empty-'))
  const ctx = fakeCtx()
  plugin.apply(ctx, {})
  const server = createServer(ctx.registered.routes[0].handler)
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/git-graph?root=${encodeURIComponent(empty)}`,
    )
    const body = await response.json()

    assert.equal(response.status, 502)
    assert.ok(body.error.length > 0)
    // The failure names git's diagnosis, not a stack trace.
    assert.ok(!body.error.includes('\n    at '))
  } finally {
    server.close()
    rmSync(empty, { recursive: true, force: true })
  }
})
