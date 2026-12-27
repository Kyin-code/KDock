// This job reads public data only. Do not execute Python or any upstream script.
import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const dir = new URL('../src-tauri/src/agent/', import.meta.url)
const DNA = 'https://raw.githubusercontent.com/RadicalNotion/modeldna-cli/main/modeldna/bases.py'
const KIT = 'https://raw.githubusercontent.com/cisco-ai-defense/model-provenance-kit/main/src/provenancekit/data/database/catalog/'
const LIMIT = 1024 * 1024
const id = /^[a-z0-9][a-z0-9_.-]{0,127}$/
const safe = x => typeof x === 'string' && x.trim() && Buffer.byteLength(x) <= 256 && !/[<>\p{Cc}]/u.test(x)
const validDate = x => typeof x === 'string' && /^\d{4}-\d\d-\d\dT/.test(x) && Number.isFinite(Date.parse(x))
const strings = xs => Array.isArray(xs) && xs.every(safe)
function check(ok, message) {
  if (!ok) throw new Error(message)
}
function object(x, fields) {
  check(x && typeof x === 'object' && !Array.isArray(x) &&
    (!fields || Object.keys(x).every(k => fields.includes(k))), 'Unexpected JSON structure')
  return x
}

// Keep the input grammar to JSON literals, optionally with Python comments
// and trailing commas. Reject duplicate keys before they can shadow data.
function parse(text, python = false) {
  check(typeof text === 'string' && Buffer.byteLength(text) <= LIMIT, 'Input exceeds 1 MiB')
  const token = /\s+|#[^\n]*|"(?:[^"\\\p{Cc}]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|null|true|false|[{}[\]:,]/uy
  let i = 0
  const next = () => {
    while (i < text.length) {
      token.lastIndex = i
      const found = token.exec(text)
      check(found, 'Invalid data literal')
      i = token.lastIndex
      if (/^\s/.test(found[0]) || (python && found[0][0] === '#')) continue
      return found[0]
    }
  }
  let t = next()
  const take = () => { const old = t; t = next(); return old }
  function value(depth) {
    check(depth <= 16 && t && t[0] !== '#', 'Invalid nesting or missing data')
    if (t !== '{' && t !== '[') return JSON.parse(take())
    const map = take() === '{'
    const end = map ? '}' : ']'
    const out = map ? Object.create(null) : []
    while (t !== end) {
      if (map) {
        check(t?.startsWith('"'), 'Missing key')
        const key = JSON.parse(take())
        check(!Object.hasOwn(out, key) && take() === ':', 'Duplicate or malformed key')
        out[key] = value(depth + 1)
      } else out.push(value(depth + 1))
      if (t === end) break
      check(take() === ',' && (python || t !== end), 'Invalid delimiter')
    }
    take()
    return out
  }
  const parsed = value(0)
  check(!t, 'Unexpected content after data')
  return parsed
}


export function validateCheckpoints(text) {
  const doc = object(parse(text), ['version', 'updated_at', 'vendors', 'checkpoint_mappings'])
  const date = doc.updated_at
  check(doc.version === 1 && /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date, 'Unknown registry version or date')
  const entries = Object.entries(object(doc.checkpoint_mappings))
  check(entries.length && entries.length <= 4096, 'Invalid checkpoint count')
  const seen = new Set()
  for (const [key, row] of entries) {
    object(row, ['model', 'vendor', 'sources'])
    const lower = key.toLowerCase()
    check(/^[a-z0-9_.-]{1,192}$/.test(lower) && !/^(fp_|vllm-)/.test(lower) && !seen.has(lower),
      'Invalid checkpoint key')
    seen.add(lower)
    check(safe(row.model) && /^[a-z0-9_.:/-]{1,192}$/i.test(row.model) &&
      !/^(unknown|deepseek-(flash|chat|reasoner))$/i.test(row.model) &&
      (!('vendor' in row) || safe(row.vendor)) && (!('sources' in row) || strings(row.sources)), 'Invalid checkpoint')
  }
  for (const entry of Object.values(object(doc.vendors === undefined ? {} : doc.vendors))) {
    object(entry, ['fingerprint_kind', 'model_source', 'observations', 'sources'])
    check(safe(entry.fingerprint_kind) && (!('model_source' in entry) || safe(entry.model_source)) &&
      (!('sources' in entry) || strings(entry.sources)) &&
      (!('observations' in entry) || Array.isArray(entry.observations)), 'Invalid vendor')
    for (const obs of entry.observations ?? []) {
      object(obs, ['fingerprint', 'model'])
      check(safe(obs.model) && (obs.fingerprint == null || safe(obs.fingerprint)), 'Invalid observation')
    }
  }
}

function terms(...labels) {
  const found = labels.join(' ').toLowerCase().match(/[a-z0-9]{3,}/g) ?? []
  return [...new Set(found.filter(x => !['family', 'the', 'model', 'and'].includes(x)))].slice(0, 64)
}

export function parseBases(text) {
  const header = /^KNOWN_BASES\s*(?::\s*dict\[str,\s*dict\])?\s*=\s*/m.exec(text)
  check(header, 'Missing KNOWN_BASES')
  const rows = Object.entries(object(parse(text.slice(header.index + header[0].length), true)))
  check(rows.length && rows.length <= 2048, 'Empty or oversized model catalogue')
  return rows.map(([key, row]) => {
    const { name, vocab_size, model_type_patterns } = object(row)
    const sizes = [vocab_size].flat()
    check(id.test(key) && safe(name) && strings(model_type_patterns) && model_type_patterns.length &&
      sizes.length && sizes.every(s => Number.isSafeInteger(s) && s > 0 && s <= 100000000), 'Malformed model family')
    const match = terms(name)
    check(match.length, 'Missing model family tokens')
    return { id: key, display_name: name, vendor: match[0], match, vocab_size, model_type_patterns, source: 'modeldna' }
  })
}


class Unavailable extends Error {}
async function download(url, fetcher) {
  check(url === DNA || url === KIT + 'manifest.json' || (url.startsWith(KIT) &&
    /^by-family\/[a-z0-9][a-z0-9_.-]{0,127}\.json$/.test(url.slice(KIT.length))), 'Source not allowed')
  const chunks = []
  let length = 0
  const timer = AbortSignal.timeout(15000)
  try {
    const res = await fetcher(url, { redirect: 'error', signal: timer, credentials: 'omit' })
    if (res.status !== 200 || res.redirected || (res.url && res.url !== url)) throw new Unavailable()
    for await (const chunk of res.body) {
      length += chunk.length
      if (length > LIMIT) break
      chunks.push(chunk)
    }
  } catch {
    throw new Unavailable()
  }
  check(length <= LIMIT, 'Source exceeds 1 MiB')
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

export async function collect(fetcher) {
  const dna = parseBases(await download(DNA, fetcher))
  const manifest = parse(await download(KIT + 'manifest.json', fetcher))
  const shards = manifest.shards
  check(validDate(manifest.updated_at) && manifest.shard_strategy === 'by_family' &&
    Array.isArray(shards) && shards.length && shards.length <= 256, 'Bad provenance manifest')
  const rows = []
  const models = new Set()
  const ids = new Set()
  let budget = 12 * LIMIT
  for (const { family_id: key, shard_path, asset_count } of shards) {
    check(safe(key) && id.test(key) && !ids.has(key) && shard_path === 'catalog/by-family/' + key + '.json',
      'Invalid shard identifier or path')
    ids.add(key)
    const raw = await download(KIT + 'by-family/' + key + '.json', fetcher)
    budget -= Buffer.byteLength(raw)
    check(budget >= 0, 'Combined size limit exceeded')
    const shard = parse(raw)
    const { family_id, display_name, publisher, baseline_model_ids: model_ids } = object(shard.family)
    check(family_id === key && safe(display_name) && safe(publisher) && strings(model_ids) && model_ids.length &&
      Array.isArray(shard.assets) && shard.assets.length === asset_count, 'Inconsistent shard')
    for (const m of model_ids) {
      check(!models.has(m), 'Duplicate model id')
      models.add(m)
    }
    const match = terms(display_name, publisher, key)
    check(match.length, 'Missing family identifiers')
    rows.push({ id: key, display_name, publisher, match, model_ids, source: 'provenance-kit' })
  }
  return { dna, rows, date: manifest.updated_at }
}


// Ignore upstream iteration order. Preserve existing curated match terms
// when the identifying fields have not changed.
function stabilize(previous, incoming) {
  const byId = new Map(previous.map(x => [x.id, x]))
  const byRank = new Map(previous.map((x, i) => [x.id, i]))
  for (const row of incoming) {
    const old = byId.get(row.id)
    if (!old) continue
    if (old.display_name === row.display_name && old.publisher === row.publisher) {
      row.match = old.match
      if (row.source === 'modeldna') row.vendor = old.vendor
    }
    for (const k of ['model_ids', 'vocab_size', 'model_type_patterns']) {
      if (Array.isArray(row[k]) && Array.isArray(old[k]) &&
          isDeepStrictEqual([...row[k]].sort(), [...old[k]].sort())) row[k] = old[k]
    }
  }
  const index = x => byRank.get(x.id) ?? Infinity
  return incoming.sort((a, b) => index(a) - index(b) || a.id.localeCompare(b.id, 'en'))
}

export function generate(before, { dna, rows, date }, now = new Date()) {
  check(before.version === 1 && validDate(before.generated_at) && before.sources.modeldna.license === 'Apache-2.0' &&
    before.sources.provenance_kit.license === 'Apache-2.0', 'Unexpected baseline')
  const modeldna_families = stabilize(before.modeldna_families, dna)
  const provenance_families = stabilize(before.provenance_families, rows)
  if (isDeepStrictEqual(modeldna_families, before.modeldna_families) &&
      isDeepStrictEqual(provenance_families, before.provenance_families)) return null
  const result = {
    ...before, generated_at: now.toISOString(),
    sources: { ...before.sources, provenance_kit: { ...before.sources.provenance_kit, catalog_updated_at: date } },
    modeldna_families, provenance_families,
  }
  const text = JSON.stringify(result, null, 2) + '\n'
  check(Buffer.byteLength(text) <= LIMIT, 'Generated atlas exceeds 1 MiB')
  return text
}

export async function update({ base = dir, fetcher = fetch, dryRun = false } = {}) {
  validateCheckpoints(await readFile(new URL('model_fingerprints.json', base), 'utf8'))
  const path = fileURLToPath(new URL('model_dna_atlas.json', base))
  const before = JSON.parse(await readFile(path, 'utf8'))
  let input
  try {
    input = await collect(fetcher)
  } catch (err) {
    if (!(err instanceof Unavailable)) throw err
    return 'unavailable'
  }
  const result = generate(before, input)
  if (!result) return 'unchanged'
  if (!dryRun) {
    const tmp = path + '.tmp-' + process.pid
    await writeFile(tmp, result, { flag: 'wx' })
    try { await rename(tmp, path) } finally { await unlink(tmp).catch(() => {}) }
  }
  return 'updated'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const status = await update({ dryRun: process.argv.includes('--check') })
  console.log({ unavailable: 'Upstream unavailable. Both catalogues were left intact.',
    unchanged: 'No semantic changes.', updated: 'Family changes detected.' }[status])
}
