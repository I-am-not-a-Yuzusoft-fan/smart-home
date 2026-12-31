// Run from repository root. Vite copies public assets verbatim, so a GLB
// referring to a missing external texture can pass a normal production build.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'frontend/public/models'
const files = readdirSync(dir).filter(x => x.endsWith('.glb'))
assert.ok(files.length > 0, 'missing furniture assets')
for (const name of files) {
  const bytes = readFileSync(join(dir, name))
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF', name)
  assert.equal(bytes.readUInt32LE(8), bytes.length, name)
  const model = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
  for (const ref of [...(model.images ?? []), ...(model.buffers ?? [])]) {
    assert.ok(!ref.uri || ref.uri.startsWith('data:'), name + ' references ' + ref.uri)
  }
}
console.log(files.length, 'self-contained GLB files')
