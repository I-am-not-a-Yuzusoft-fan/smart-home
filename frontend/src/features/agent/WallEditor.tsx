import { Button } from '../../components/ui/button.tsx'
import { field } from './client.ts'
import { MAX_WALLS, type DraftOpening, type DraftWall } from './trace.ts'

type Props = {
  walls: DraftWall[]; index: number; select: (index: number) => void
  edit: (walls: DraftWall[], index?: number) => void
}

function NumberInput({ name, value, onChange }: { name: string; value: number; onChange: (n: number) => void }) {
  return <label className="text-xs">{name}
    <input className={field + ' mt-1 block w-full'} type="number" min={0} max={5000}
      value={value} onChange={e => onChange(Number(e.target.value))} />
  </label>
}

export default function WallEditor({ walls, index, select, edit }: Props) {
  const w = walls[index]
  const update = (patch: Partial<DraftWall>) => edit(walls.map((x, i) => i === index ? { ...w, ...patch } : x))
  const opening = (i: number, patch: Partial<DraftOpening>) =>
    update({ openings: w.openings.map((o, j) => i === j ? { ...o, ...patch } : o) })
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-1">
      <select aria-label="选择墙体" className={field + ' flex-1'} value={index} onChange={e => select(+e.target.value)}>
        {walls.map((x, i) => <option key={i} value={i}>
          墙 {i + 1} · {x.ax === x.bx ? '竖' : '横'} · {x.bx - x.ax + x.by - x.ay} cm
        </option>)}
      </select>
      <Button size="xs" disabled={walls.length >= MAX_WALLS} onClick={() =>
        edit([...walls, { ax: 0, ay: 0, bx: 200, by: 0, thickness: 12, openings: [] }], walls.length)}>加墙</Button>
      {w && <Button size="xs" variant="ghost" onClick={() =>
        edit(walls.filter((_, i) => i !== index), 0)}>移除墙</Button>}
    </div>
    {w && <>
      <p className="text-xs text-text-secondary">单位为厘米。起点在左或上，终点在右或下。</p>
      <div className="grid grid-cols-3 gap-2">
        {([['ax', '起点 X'], ['ay', '起点 Y'], ['thickness', '厚度'], ['bx', '终点 X'], ['by', '终点 Y']] as const)
          .map(([k, title]) => <NumberInput key={k} name={title} value={w[k]} onChange={n => update({ [k]: n })} />)}
      </div>
      {w.openings.map((o, i) => <div key={i} className="grid grid-cols-[4rem_1fr_1fr_auto] items-end gap-1">
        <select aria-label={'开口类型 ' + (i + 1)} className={field} value={o.kind}
          onChange={e => opening(i, { kind: e.target.value as DraftOpening['kind'] })}>
          <option value="door">门</option><option value="window">窗</option>
        </select>
        <NumberInput name="距起点" value={o.offset} onChange={offset => opening(i, { offset })} />
        <NumberInput name="宽度" value={o.width} onChange={width => opening(i, { width })} />
        <Button size="sm" variant="ghost" onClick={() =>
          update({ openings: w.openings.filter((_, j) => j !== i) })}>移除</Button>
      </div>)}
      <Button size="xs" disabled={w.openings.length >= 20} onClick={() =>
        update({ openings: [...w.openings, { kind: 'door', offset: 30, width: 90 }] })}>添加门窗</Button>
    </>}
  </div>
}
