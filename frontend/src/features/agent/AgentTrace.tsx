import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import { sampleAsFile, syntheticCalibrations, UNDERLAY_SAMPLES, type UnderlaySample } from '../plan/samples.ts'
import type { Actions } from './AgentPanel.tsx'
import type { Workspace } from './AgentProvider.tsx'
import { field, errorText, type PlanPreview } from './client.ts'
import { maskBounds, maskedRaster, MAX_MASKS, readRaster, type Mask, type Point } from './raster.ts'
import { checkDraft, components, reviewMarks, type DraftWall, type Raster, type Trace } from './trace.ts'
import TraceCanvas from './TraceCanvas.tsx'
import WallEditor from './WallEditor.tsx'

type Props = Actions & Omit<Workspace, 'user'>
const samples = UNDERLAY_SAMPLES.filter(s => s.group === 'synthetic')
const hintText = {
  gap: '空白处被连成墙，请核对是否缺门窗',
  extension: '末端已自动延长，请核对连接',
  weakOpening: '门窗只识别到单线，请核对类型与宽度',
  loose: '端点未连接，请补齐或移除',
}
const distance = (points: Point[]) => points.length === 2 ?
  Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) : 0

export default function AgentTrace({ client, data, version, canDraw, onApplied, run, busy }: Props) {
  const [original, setOriginal] = useState<Raster>()
  const [masks, setMasks] = useState<Mask[]>([])
  const [masking, setMasking] = useState(false)
  const [anchor, setAnchor] = useState<Point>()
  const raster = useMemo(() => original && maskedRaster(original, masks), [original, masks])
  const [points, setPoints] = useState<Point[]>([])
  const [lengthCm, setCm] = useState('')
  const [cutoff, setCutoff] = useState(100)
  const [work, setWork] = useState(false)
  const [error, fail] = useState('')
  const [draft, setDraft] = useState<Trace>()
  const [selected, select] = useState(0)
  const [review, setReview] = useState<PlanPreview>()
  const epoch = useRef(0)
  const worker = useRef<Worker | null>(null)
  const source = useRef<Trace | undefined>(undefined)
  const px = distance(points)
  const scale = Number(lengthCm) / px
  useEffect(() => () => { epoch.current++; worker.current?.terminate() }, [])
  useEffect(() => { setReview(undefined) }, [version, canDraw])

  function trace(input: Raster, ratio: number) {
    setWork(true)
    fail('')
    setReview(undefined)
    select(0)
    const job = ++epoch.current
    const finish = (result: { trace?: Trace; error?: string }) => {
      if (job !== epoch.current) return
      worker.current?.terminate()
      setWork(false)
      if (result.trace) {
        source.current = result.trace
        setDraft(result.trace)
      } else fail(result.error || '识图失败，请重试。')
    }
    try {
      const w = new Worker(new URL('./trace.worker.ts', import.meta.url), { type: 'module' })
      worker.current = w
      w.onmessage = e => finish(e.data)
      w.onerror = () => finish({ error: '浏览器未能启动本机识图工具，请检查后重试。' })
      w.postMessage({ raster: input, scale: ratio, cutoff })
    } catch (e) { finish({ error: errorText(e) }) }
  }
  function clearImage() {
    epoch.current++
    worker.current?.terminate()
    worker.current = null
    source.current = undefined
    setWork(false)
    setDraft(undefined)
    setReview(undefined)
    setOriginal(undefined)
    setMasks([])
    setMasking(false)
    setAnchor(undefined)
    setPoints([])
    setCm('')
    fail('')
  }
  function pick(point: Point) {
    if (!raster || work || busy || draft) return
    if (!masking) return setPoints(old => old.length === 2 ? [point] : [...old, point])
    if (!anchor) return setAnchor(point)
    const area = maskBounds(raster, anchor, point)
    if (!area) return fail('请点选相隔至少 2 像素的两个对角。')
    setMasks([...masks, area])
    setAnchor(undefined)
    setMasking(false)
    fail('')
  }
  async function choose(file: File | UnderlaySample) {
    clearImage()
    const job = epoch.current
    setWork(true)
    try {
      const sample = 'path' in file ? file : undefined
      const image = await readRaster('path' in file ? await sampleAsFile(file) : file)
      const calibration = sample && (await syntheticCalibrations()).get(sample.path)
      if (job !== epoch.current) return
      setOriginal(image)
      if (calibration) {
        const marks = [calibration.p1, calibration.p2]
        setPoints(marks)
        setCm(String(calibration.lengthCm))
        trace(image, calibration.lengthCm / distance(marks))
      } else setWork(false)
    } catch (e) {
      if (job === epoch.current) { fail(errorText(e)); setWork(false) }
    }
  }
  function edit(walls: DraftWall[], index = selected) {
    setDraft({ walls, hints: draft?.hints ?? [] })
    setReview(undefined)
    select(index)
  }
  const walls = draft?.walls ?? []
  const groups = components(walls)
  const issue = draft && checkDraft(walls)
  const holes = walls.flatMap(w => w.openings)
  const marks = draft ? reviewMarks(draft) : []
  return <fieldset disabled={work || busy} className="min-w-0 space-y-3">
    <p className="text-xs leading-relaxed text-text-secondary">
      适合白底深色、水平垂直的清晰户型图。图片仅在当前浏览器中处理，不上传原图。校验前请核对每一处门窗与墙体。
    </p>
    <div className="flex flex-wrap items-center gap-2">
      <input type="file" accept="image/png,image/jpeg" aria-label="选择户型图片"
        className="min-w-0 max-w-full text-xs file:mr-2 file:rounded-md file:bg-accent-soft file:px-3 file:py-2 file:text-accent"
        onChange={e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void choose(file)
        }} />
      <select value="" aria-label="体验示例" className={field}
        onChange={e => { const s = samples.find(x => x.path === e.target.value); if (s) void choose(s) }}>
        <option value="">或体验示例…</option>
        {samples.map(s => <option key={s.path} value={s.path}>{s.label}</option>)}
      </select>
      <span className="text-xs text-text-muted">PNG / JPEG，最多 5 MB</span>
      {raster && <Button size="xs" variant="ghost" onClick={clearImage}>移除图片和草稿</Button>}
    </div>
    {work && <p role="status">正在本机处理图片…</p>}
    {error && <p role="alert" className="text-status-danger">{error}</p>}
    {!canDraw && <p className="rounded-md bg-accent-soft p-2 text-xs text-accent">此工作区已有物品、墙体或正在编辑，只允许本机预览。不会覆盖已有数据。</p>}
    {raster && <div className="grid gap-4 md:grid-cols-[minmax(0,6fr)_minmax(0,5fr)]">
      <div className="min-w-0 space-y-2">
        {!draft && <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={masks.length >= MAX_MASKS} onClick={() => {
            setMasking(!masking)
            setAnchor(undefined)
            fail('')
          }}>{masking ? '取消选区' : '遮盖地址或无关区域'}</Button>
          <Button size="sm" variant="ghost" disabled={masking || !masks.length}
            onClick={() => { setMasks(old => old.slice(0, -1)); fail('') }}>撤销上次遮盖</Button>
          <span className="text-xs text-text-muted">已遮盖 {masks.length} / {MAX_MASKS} 处</span>
        </div>}
        {masking && <p role="status" className="rounded-md bg-accent-soft p-2 text-xs text-accent">
          {anchor ? '再点选对角，矩形内会被涂白。' : '点选要遮盖区域的第一个角。'}避开墙线、门窗及尺寸标注。
        </p>}
        <TraceCanvas raster={raster} walls={draft?.walls} selected={selected} scale={scale}
          masks={masks} masking={masking} anchor={anchor} marks={marks}
          points={points} onPoint={pick} onSelect={select} />
        {masks.length > 0 && <p className="text-xs text-text-secondary">识别与叠图仅使用遮盖版。原图暂留本页用于撤销，移除或关闭面板后丢弃。</p>}
        {!draft && <p className="text-xs text-text-muted">也可聚焦图片后用方向键移动，按住 Shift 每次移动 10 像素，回车选点。Home、End 移到左上角、右下角。</p>}
        {draft && <p className="text-xs text-text-secondary">蓝色为墙，红色为选中墙，橙色为门，绿色为窗。紫色感叹号标出需核对处，点击可定位。</p>}
        {marks.length > 0 && <div className="max-h-32 space-y-1 overflow-y-auto" aria-label="待核对线索">
          {marks.map((m, i) => <button key={i} type="button" aria-pressed={m.index === selected}
            onClick={() => select(m.index)} className="block w-full rounded-md p-2 text-left text-xs hover:bg-bg-subtle aria-pressed:bg-accent-soft">
            墙 {m.index + 1} · {hintText[m.cause]}（{m.ax}, {m.ay} cm）
          </button>)}
        </div>}
      </div>
      {!draft ? <div className="space-y-3">
        <strong>校准比例</strong>
        <p className="text-xs leading-relaxed text-text-secondary">点选图中已知距离的两个端点，尽量选择较长的尺寸。点第三次可重新选择。已选 {points.length} / 2。</p>
        <label className="block">实际距离（厘米）
          <input type="number" min={1} max={5000} value={lengthCm} className={field + ' mt-1 w-full'}
            onChange={e => setCm(e.target.value)} />
        </label>
        <label className="block">深色识别阈值 {cutoff}
          <input type="range" min={30} max={180} value={cutoff} className="block w-full accent-accent"
            onChange={e => setCutoff(+e.target.value)} />
        </label>
        {px > 0 && lengthCm && <p className="text-xs">每像素 {scale.toFixed(3)} 厘米</p>}
        <Button variant="default" disabled={masking || px < 10 || Number(lengthCm) <= 0 || Number(lengthCm) > 5000}
          onClick={() => trace(raster, scale)}>开始自动描图</Button>
      </div> : <div className="space-y-2">
        <p className="font-medium">{walls.length} 面墙 · {holes.filter(h => h.kind === 'door').length} 扇门 · {holes.filter(h => h.kind === 'window').length} 扇窗</p>
        <p className="text-xs leading-relaxed text-text-muted">待核对线索 {marks.length} 处。即使没有标记，也请逐墙核查。</p>
        <div className="flex flex-wrap gap-1">
          <Button size="xs" onClick={() => {
            source.current = undefined
            setDraft(undefined)
            setReview(undefined)
          }}>重新定标或遮盖</Button>
          <Button size="xs" onClick={() => { setDraft(source.current); select(0); setReview(undefined) }}>恢复识图结果</Button>
          {groups.length > 1 && groups.map((g, i) => <Button key={i} size="xs" onClick={() =>
            edit(g, 0)}>仅保留第 {i + 1} 组（{g.length} 面）</Button>)}
        </div>
        <WallEditor walls={walls} index={selected} select={select} edit={edit} />
        {issue && <p role="alert" className="text-xs text-status-danger">{issue}</p>}
        {canDraw && !issue && !review && <p className="text-xs text-text-secondary">只向本组服务器发送墙线坐标、厚度、门窗几何和户型版本，校验不会写入户型。</p>}
        {canDraw && !issue && (!review ? <Button variant="default" disabled={busy}
          onClick={() => run(async () => setReview(await client.previewPlan(data.revision, { version, walls })))}>
          发送几何数据校验</Button> : <div className="space-y-2 rounded-md bg-bg-app p-3">
          <p className="font-medium">空户型版本 {version} · 预计新增 {review.rooms} 个房间，约 {review.area} ㎡</p>
          <p>新增 {review.segments} 段墙体、{review.doors} 扇门、{review.windows} 扇窗。墙体按交点切分。</p>
          <p className="text-xs leading-relaxed">修改已有对象 0，删除 0，受影响的家具、绑定和授权均为 0。不会下发设备指令。本户有户型查看权限的成员可以看到结果。</p>
          {marks.length > 0 && <p className="text-xs font-medium">仍有 {marks.length} 处识别线索，请在确认前对照图纸。</p>}
          <p className="text-xs text-text-muted">60 秒内有效。应用后可在同一编辑页面按 Ctrl+Z 整体撤销，刷新后可能无法撤销。</p>
          <Button variant="default" disabled={busy} onClick={() => {
            setReview(undefined)
            run(async () => {
              await client.applyPlan(data.revision, { version, walls }, review.token)
              await onApplied()
            }, true)
          }}>确认绘制到空户型</Button>
          <Button variant="ghost" onClick={() => run(async () => {
            setReview(undefined)
            await client.cancel(data.revision, review.token)
          })}>取消</Button>
        </div>)}
      </div>}
    </div>}
  </fieldset>
}
