// Git data queries and lane assignment, over a real temporary repository.
//
// Fixtures are a real `git init` with real commits and a real merge, because
// the format being parsed is git's own output; a hand-written fixture could
// agree with the parser while disagreeing with git.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, realpathSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { US, logArgv, parseLog, parseRefs, parseWorktrees } = require('../dsh/git.js')
const { assignLanes } = require('../dsh/lanes.js')

/** Create a scratch repo with real history and return helpers over it. */
function scratchRepo() {
  const root = mkdtempSync(join(tmpdir(), 'git-graph-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 'Tester')
  const commit = subject => {
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', subject], { cwd: root })
    return git('rev-parse', 'HEAD').trim()
  }
  return { root, git, commit, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('the log argv is a fixed list with no shell and no injection point', () => {
  const argv = logArgv({ limit: 50 })

  assert.equal(argv[0], 'log')
  assert.ok(argv.some(a => a.startsWith('--format=%H')))
  // The limit is embedded as its own -N argument, never concatenated into a
  // string a name could escape from.
  assert.ok(argv.includes('-50'))
})

test('a limit below one falls back to the default depth', () => {
  assert.ok(logArgv({ limit: 0 }).includes(`-${String(300)}`))
})

test('linear history parses with first-parent chains intact', () => {
  const repo = scratchRepo()
  try {
    const a = repo.commit('a')
    const b = repo.commit('b')
    const c = repo.commit('c')
    const commits = parseLog(repo.git(...logArgv()))

    assert.deepEqual(commits.map(commit => commit.hash), [c, b, a])
    assert.deepEqual(commits.map(commit => commit.parents), [[b], [a], []])
    assert.equal(commits[0].subject, 'c')
    assert.equal(commits[0].author, 'Tester')
    assert.ok(commits[0].timestamp > 0)
  } finally { repo.cleanup() }
})

test('a branch and its merge parse with both parents in order', () => {
  const repo = scratchRepo()
  try {
    repo.commit('main-1')
    repo.git('checkout', '-q', '-b', 'feature')
    repo.commit('feature-1')
    repo.git('checkout', '-q', 'main')
    repo.commit('main-2')
    repo.git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature')

    const commits = parseLog(repo.git(...logArgv()))
    const merge = commits.find(commit => commit.subject === 'merge feature')

    // First parent is main-2 (the branch merged INTO), second is feature-1.
    assert.equal(merge.parents.length, 2)
    assert.ok(commits.find(c => c.hash === merge.parents[0]).subject === 'main-2')
    assert.ok(commits.find(c => c.hash === merge.parents[1]).subject === 'feature-1')
  } finally { repo.cleanup() }
})

test('refs parse into kinds with the current branch flagged', () => {
  const repo = scratchRepo()
  try {
    repo.commit('a')
    repo.git('tag', 'v1')
    repo.git('checkout', '-q', '-b', 'other')
    const refs = parseRefs(repo.git('for-each-ref', `--format=%(refname)${US}%(objectname)`), 'other')

    const current = refs.find(ref => ref.name === 'other')
    const tag = refs.find(ref => ref.name === 'v1')

    assert.equal(current.kind, 'branch')
    assert.equal(current.current, true)
    assert.equal(tag.kind, 'tag')
    assert.equal(refs.find(ref => ref.name === 'main').current, false)
  } finally { repo.cleanup() }
})

test('worktrees parse with branch, detached, and the main worktree first', () => {
  const repo = scratchRepo()
  try {
    repo.commit('a')
    const wt = join(repo.root, '..', `wt-${Date.now()}`)
    repo.git('worktree', 'add', '-q', '--detach', wt)
    const list = parseWorktrees(repo.git('worktree', 'list', '--porcelain'))

    assert.equal(list.length, 2)
    assert.equal(list[0].root, realpathSync(repo.root))
    assert.equal(list[0].branch, 'main')
    assert.equal(list[1].detached, true)
    assert.equal(list[1].branch, undefined)
  } finally { repo.cleanup() }
})

test('lane assignment keeps a linear history on one lane', () => {
  const commits = [
    { hash: 'c', parents: ['b'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'a', parents: [] },
  ]
  const { lanes, edges } = assignLanes(commits)

  assert.deepEqual(lanes, [0, 0, 0])
  assert.equal(edges.length, 2)
  assert.ok(edges.every(edge => edge.merge === false))
})

test('a branch and merge fan out into two lanes that rejoin', () => {
  // main: a - b - d(merge)
  // feature:      \ - c -/
  const commits = [
    { hash: 'd', parents: ['b', 'c'] },
    { hash: 'c', parents: ['b'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'a', parents: [] },
  ]
  const { lanes, edges } = assignLanes(commits)

  // The merge and main stay on lane 0; the side branch takes lane 1.
  assert.equal(lanes[0], 0)
  assert.equal(lanes[1], 1)
  assert.equal(lanes[2], 0)

  const mergeEdge = edges.find(edge => edge.from === 0 && edge.to === 1)
  assert.ok(mergeEdge !== undefined, 'the second-parent edge must exist')
  assert.equal(mergeEdge.merge, true)
  assert.equal(mergeEdge.toLane, 1)
  // The first-parent edge is straight down lane 0.
  const straight = edges.find(edge => edge.from === 0 && edge.to === 2)
  assert.equal(straight.fromLane, 0)
  assert.equal(straight.toLane, 0)
})

test('a missing parent (shallow clone) leaves lanes consistent', () => {
  const commits = [
    { hash: 'b', parents: ['ghost'] },
    { hash: 'a', parents: [] },
  ]
  const { lanes } = assignLanes(commits)

  // No crash; the undrawable edge is skipped rather than inventing a row.
  assert.equal(lanes.length, 2)
})

test('two sequential branches reuse freed lanes instead of growing forever', () => {
  // a - b - m1 - c - d - m2 - e, with s1 and s2 short side branches merged in
  // turn. After m1, the side lane is free, so s2 must take it again.
  const commits = [
    { hash: 'e', parents: ['m2'] },
    { hash: 'm2', parents: ['d', 's2'] },
    { hash: 's2', parents: ['c'] },
    { hash: 'd', parents: ['c'] },
    { hash: 'c', parents: ['m1'] },
    { hash: 'm1', parents: ['b', 's1'] },
    { hash: 's1', parents: ['b'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'a', parents: [] },
  ]
  const { lanes } = assignLanes(commits)

  assert.deepEqual(lanes, [0, 0, 1, 0, 1, 1, 0, 1, 1])
})
