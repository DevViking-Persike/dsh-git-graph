// The browser half, loaded through a module-loader and React fake.
//
// The plugin's client is a module-loader factory closing over `require`; the
// test provides that seam with a minimal React whose createElement returns
// plain trees, so structure can be asserted with no DOM and no real React.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')

/** A React fake: element trees as plain objects, hooks as a state array. */
function fakeReact() {
  const states = []
  let cursor = 0
  return {
    states,
    resetHooks: () => { cursor = 0 },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => {
      const index = cursor
      cursor += 1
      if (states[index] === undefined) states[index] = initial
      const setValue = value => {
        states[index] = typeof value === 'function' ? value(states[index]) : value
      }
      return [states[index], setValue]
    },
    useEffect: () => {},
  }
}

/** Load the client module through a fake window.__ModuleLoader__. */
function loadClient(react) {
  let captured = undefined
  const sandboxWindow = {
    __ModuleLoader__: {
      load: entry => { captured = entry },
    },
  }
  const source = readFileSync(join(__dirname, '../dsh/client.js'), 'utf8')
  vm.runInNewContext(source, { window: sandboxWindow }, { filename: 'client.js' })

  assert.ok(captured !== undefined, 'the file must register with the module loader')
  const require = name => (name === 'react' ? react : undefined)
  return captured.factory(require)
}

test('the module loads and declares the slots injection', () => {
  const client = loadClient(fakeReact())

  assert.deepEqual([...client.inject], ['slots'])
  assert.equal(typeof client.apply, 'function')
})

test('apply injects the dock entry with a stable id', () => {
  const react = fakeReact()
  const client = loadClient(react)
  const registrations = []
  const slots = {
    inject: (name, register) => {
      assert.equal(name, 'conversation.input.dock')
      register()
    },
    register: (options, component) => { registrations.push({ options, component }); return () => {} },
  }

  client.apply({ get: name => (name === 'slots' ? slots : undefined) })

  // The options carry the slot name and a stable id; the component arrives as
  // the register call's second argument, per the slot protocol.
  const entry = registrations.find(item => item.options.id === 'git-graph')
  assert.ok(entry !== undefined)
  assert.equal(entry.options.name, 'conversation.input.dock')
  assert.equal(typeof entry.component, 'function')
})

test('apply without the slots service is a no-op, not a crash', () => {
  const client = loadClient(fakeReact())

  assert.doesNotThrow(() => { client.apply({ get: () => undefined }) })
})

test('the render factory produces the dock button', () => {
  const react = fakeReact()
  const client = loadClient(react)
  let render = undefined
  const slots = {
    inject: (_name, register) => { register() },
    register: (_options, component) => { render = component; return () => {} },
  }
  client.apply({ get: name => (name === 'slots' ? slots : undefined) })

  // The registered component returns an element of GitGraphButton; invoking
  // that component one level yields the actual button element.
  const element = render()
  react.resetHooks()
  const tree = element.type()

  assert.equal(String(tree.type), 'button')
  assert.ok(tree.props.onClick !== undefined)
  assert.ok(String(tree.props.title).includes('grafo'))
})

test('CommitGraph renders one group per commit and one path per edge', () => {
  const react = fakeReact()
  const client = loadClient(react)
  const doc = {
    commits: [
      { hash: 'd', short: 'd123456', lane: 0, subject: 'merge', refs: [{ name: 'main', current: true }] },
      { hash: 'c', short: 'c123456', lane: 1, subject: 'side', refs: [] },
      { hash: 'b', short: 'b123456', lane: 0, subject: 'base', refs: [] },
    ],
    edges: [
      { from: 0, to: 1, fromLane: 0, toLane: 1, merge: true },
      { from: 0, to: 2, fromLane: 0, toLane: 0, merge: false },
      { from: 1, to: 2, fromLane: 1, toLane: 0, merge: false },
    ],
  }

  const tree = client.CommitGraph({ doc })
  const typeOf = value => String(value?.type)
  // createElement receives edge and commit arrays as two children; a renderer
  // flattens them, so the test does the same before counting.
  const all = tree.children.flat()
  const groups = all.filter(child => typeOf(child) === 'g')
  const paths = all.filter(child => typeOf(child) === 'path')

  assert.equal(typeOf(tree), 'svg')
  assert.equal(groups.length, 3)
  assert.equal(paths.length, 3)
  // The current branch label renders with its asterisk.
  const labels = JSON.stringify(groups)
  assert.ok(labels.includes('*main'))
})

test('WorktreeList lists roots with branch markers', () => {
  const react = fakeReact()
  const client = loadClient(react)

  const tree = client.WorktreeList({ worktrees: [
    { root: '/repo', branch: 'main' },
    { root: '/repo-wt', detached: true },
  ] })
  const text = JSON.stringify(tree)

  assert.ok(text.includes('/repo [main]'))
  assert.ok(text.includes('[detached]'))
})

test('WorktreeList renders nothing for an empty list', () => {
  const react = fakeReact()
  const client = loadClient(react)

  assert.equal(client.WorktreeList({ worktrees: [] }), null)
})
