import { expect, it } from 'vitest'
import { endAccess } from '../../api/sessionBoundary.ts'
import { withDeviceCommand } from './pending.ts'

it('换账号立即清理在途操作，旧回执不能解锁新会话的命令', async () => {
  const sent: string[] = []
  const hold = (label: string) => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const done = withDeviceCommand('shared', label, async () => {
      sent.push(label)
      await gate
    })
    return async () => { release(); await done }
  }
  const old = hold('旧命令')
  endAccess()
  const next = hold('新命令')
  await old()
  await hold('重复点击')()
  await next()
  expect(sent).toEqual(['旧命令', '新命令'])
})

it('列表与详情不能同时操作同一台灯，另一台灯无需等待，也不会排队补发', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const sent: string[] = []
  const first = withDeviceCommand('lamp-a', '调亮', async () => {
    sent.push('调亮')
    await gate
  })
  const start = (id: string, label: string) => withDeviceCommand(id, label, async () => { sent.push(label) })
  await start('lamp-a', '关闭')
  await start('lamp-b', '另一盏灯')
  expect(sent).toEqual(['调亮', '另一盏灯'])
  release()
  await first
  await start('lamp-a', '手动再次操作')
  expect(sent).toEqual(['调亮', '另一盏灯', '手动再次操作'])
})
