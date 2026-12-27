import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseBases, update, validateCheckpoints } from './update-model-fingerprints.mjs'

const bases = 'KNOWN_BASES: dict[str, dict] = {\n' +
  '  "wave": {"name":"Wave 2", "vocab_size":[100, 200], # comment\n' +
  '    "model_type_patterns":["wave"],},\n}'
const checkpoints = { version: 1, updated_at: '2026-06-01', checkpoint_mappings: { test: { model: 'Wave-2' } } }
const manifest = {
  updated_at: '2026-10-29T12:00:00Z', shard_strategy: 'by_family',
  shards: [{ family_id: 'vendor--lake', shard_path: 'catalog/by-family/vendor--lake.json', asset_count: 1 }],
}
const shard = {
  family: { family_id: 'vendor--lake', display_name: 'Lake', publisher: 'Vendor', baseline_model_ids: ['Lake-1'] },
  assets: [{}],
}

function fixture(overrides = {}) {
  return async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(new URL(url).origin, 'https://raw.githubusercontent.com')
    if (url.endsWith('/modeldna/bases.py')) return new Response(overrides.bases ?? bases)
    if (url.endsWith('/catalog/manifest.json')) return Response.json(overrides.manifest ?? manifest)
    assert.ok(url.endsWith('/catalog/by-family/vendor--lake.json'))
    return Response.json(overrides.shard ?? shard)
  }
}

async function setup(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'kdock-atlas-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const base = pathToFileURL(tmp + sep)
  const file = new URL('model_dna_atlas.json', base)
  const baseline = {
    version: 1, generated_at: '2026-01-01T12:00:00Z',
    sources: { modeldna: { license: 'Apache-2.0' }, provenance_kit: { license: 'Apache-2.0' } },
    modeldna_families: [], provenance_families: [],
  }
  await writeFile(file, JSON.stringify(baseline))
  await writeFile(new URL('model_fingerprints.json', base), JSON.stringify(checkpoints))
  return { file, run: (fetcher, dryRun) => update({ base, fetcher, dryRun }) }
}

test('only data literals are parsed, no Python execution or duplicate keys', () => {
  assert.deepEqual(parseBases(bases)[0].vocab_size, [100, 200])
  assert.throws(() => parseBases(bases + '\nprint("x")'))
  assert.throws(() => parseBases(bases.replace('[100, 200]', 'func()')))
  assert.throws(() => parseBases(bases.replace('"name":', '"name":"X","name":')))
})

test('checkpoint schema and duplicates are checked before contacting upstream', async t => {
  validateCheckpoints(JSON.stringify(checkpoints))
  for (const bad of [{ version: 2 }, { updated_at: '2026-02-31' }, { extra: true },
    { checkpoint_mappings: {} }, { checkpoint_mappings: { fp_bad: { model: 'X' } } },
    { checkpoint_mappings: { abc: { model: 'deepseek-flash' } } }]) {
    assert.throws(() => validateCheckpoints(JSON.stringify({ ...checkpoints, ...bad })))
  }
  const { file, run } = await setup(t)
  await writeFile(new URL('model_fingerprints.json', file), '{}')
  await assert.rejects(run(() => assert.fail()), /version/)
})

test('upstream timestamp and ordering alone never rewrite an existing atlas', async t => {
  const { file, run } = await setup(t)
  assert.equal(await run(fixture()), 'updated')
  const original = await readFile(file, 'utf8')
  assert.deepEqual(JSON.parse(original).provenance_families[0].model_ids, ['Lake-1'])
  const later = { ...manifest, updated_at: '2026-12-01T08:00:00Z' }
  assert.equal(await run(fixture({ manifest: later, bases: bases.replace('100, 200', '200, 100') })), 'unchanged')
  assert.equal(await readFile(file, 'utf8'), original)
  const changed = fixture({ bases: bases.replace('Wave 2', 'Surf 3') })
  assert.equal(await run(changed, true), 'updated')
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(await run(changed), 'updated')
  assert.equal(JSON.parse(await readFile(file)).modeldna_families[0].display_name, 'Surf 3')
})

test('missing or malformed sources cannot replace either baseline', async t => {
  const { file, run } = await setup(t)
  const original = await readFile(file, 'utf8')
  for (const unavailable of [async () => { throw new Error('timeout') }, async () => new Response('', { status: 302 })]) {
    assert.equal(await run(unavailable), 'unavailable')
  }
  await assert.rejects(run(fixture({ bases: 'a'.repeat(1048577) })), /1 MiB/)
  await assert.rejects(run(fixture({ shard: { ...shard, assets: [] } })), /shard/)
  await assert.rejects(run(fixture({ manifest: { ...manifest, shards: [{ family_id: '../../other' }] } })), /path/)
  await assert.rejects(run(fixture({ bases: '{}' })))
  assert.equal(await readFile(file, 'utf8'), original)
})

test('the workflow only creates or advances the dedicated branch after verification', async () => {
  const { runInNewContext } = await import('node:vm')
  const yaml = await readFile(new URL('../.github/workflows/update-fingerprints.yml', import.meta.url), 'utf8')
  const script = yaml.split('script: |').at(-1)
  assert.match(yaml, /needs\.verify\.outputs\.changed == 'true'/)
  assert.match(yaml, /cargo test --workspace --locked --lib -- fingerprint/)
  const calls = []
  let tip, previous, open = [], bot = 'github-actions[bot]'
  let content = JSON.stringify({ modeldna_families: ['new'], provenance_families: ['kit'] })
  const branch = 'heads/automation/model-dna-atlas'
  const git = {
    getRef({ ref }) {
      if (ref === 'heads/main') return { data: { object: { sha: 'base' } } }
      assert.equal(ref, branch)
      if (!tip) throw Object.assign(new Error(), { status: 404 })
      return { data: { object: { sha: tip } } }
    },
    getCommit: () => ({ data: { tree: { sha: 'tree' } } }),
    createTree({ tree }) {
      assert.equal(tree.length, 1)
      assert.equal(tree[0].path, 'src-tauri/src/agent/model_dna_atlas.json')
      previous = Buffer.from(tree[0].content).toString('base64')
      return { data: { sha: 'new-tree' } }
    },
    createCommit: () => ({ data: { sha: 'tip' } }),
    createRef({ ref, sha }) { assert.equal(ref, 'refs/' + branch); tip = sha; calls.push('createRef') },
    updateRef({ ref, force }) { assert.equal(ref, branch); assert.equal(force, false); calls.push('updateRef') },
  }
  const repos = {
    getCommit: () => ({ data: { commit: { message: 'chore: refresh model family atlas' }, committer: { login: bot } } }),
    getContent: () => ({ data: { content: previous } }),
  }
  const pulls = {
    list: () => ({ data: open }),
    create({ base, head }) {
      assert.equal(base, 'main')
      assert.equal('heads/' + head, branch)
      calls.push('createPR')
      open = [{ number: 7 }]
    },
    update({ pull_number }) { assert.equal(pull_number, 7); calls.push('updatePR') },
  }
  const simulate = (sha = 'base') => runInNewContext('(async () => {\n' + script + '\n})()', {
    context: { repo: { owner: 'example', repo: 'KDock' }, sha }, Buffer,
    require: name => { assert.equal(name, 'node:fs'); return { readFileSync: () => content } },
    github: { rest: { git, repos, pulls } }, core: { notice() {} },
  })
  await simulate('stale')
  assert.deepEqual(calls, [])
  await simulate()
  await simulate()
  assert.deepEqual(calls, ['createRef', 'createPR'])
  content = JSON.stringify({ modeldna_families: ['changed'], provenance_families: ['kit'] })
  await simulate()
  assert.deepEqual(calls.slice(2), ['updateRef', 'updatePR'])
  bot = 'human'
  await assert.rejects(simulate(), /branch owner/)
})
