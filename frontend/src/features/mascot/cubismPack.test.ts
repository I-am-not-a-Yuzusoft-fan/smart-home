import { expect, it } from 'vitest'
import { localPath, pickManifest } from './cubismPack.ts'

it('keeps model references inside the selected folder', () => {
  expect(localPath('.\\textures\\0.png')).toBe('textures/0.png')
  for (const ref of ['../file', '/tmp/file', 'https://example.com/file', 'C:\\file', 'a/../file']) {
    expect(() => localPath(ref)).toThrow()
  }
})

it('rejects missing or ambiguous Cubism manifests before loading the runtime', () => {
  const entry = new File(['{}'], 'model.model3.json')
  expect(() => pickManifest([])).toThrow('.model3.json')
  expect(() => pickManifest([entry, entry])).toThrow('.model3.json')
  expect(pickManifest([entry])).toBe(entry)
})
