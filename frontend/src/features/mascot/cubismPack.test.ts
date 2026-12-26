import { expect, it, vi } from 'vitest'
import { localPath, pickManifest, readFolder } from './cubismPack.ts'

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

it('imports a Cubism folder over LAN HTTP without randomUUID', async () => {
  const manifest = new File(['{}'], 'desk.model3.json')
  const model = new File(['cubism'], 'desk.moc3')
  class Settings {
    getDefinedFiles() { return [model.name] }
  }
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  try {
    const pack = await readFolder([manifest, model], Settings as unknown as Parameters<typeof readFolder>[1])
    expect(pack.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(await pack.files.get(model.name)?.text()).toBe('cubism')
  } finally {
    vi.unstubAllGlobals()
  }
})
