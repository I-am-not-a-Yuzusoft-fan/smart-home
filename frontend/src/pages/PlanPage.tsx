import { Loader2, SlidersHorizontal, Sparkles } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Circle, Group, Image as KonvaImage, Layer, Line, Path, Rect, Stage, Text } from 'react-konva'
import type Konva from 'konva'
import { toast } from 'sonner'
import {
  ApiError,
  createItem,
  createOpening,
  clearRoomName,
  clearUnderlay,
  createWall,
  deleteItem,
  deleteOpening,
  deleteWall,
  getPlan,
  listItems,
  listItemTypes,
  logout,
  updateItem,
  updateRoomName,
  updateUnderlay,
  uploadUnderlay,
  underlayImageUrl,
  updateWall,
  type Corner,
  type DeviceBinding,
  type Item,
  type ItemType,
  type Opening,
  type Plan,
  type Room,
  type RoomKind,
  type SessionUser,
  type Underlay,
  type UnderlayPatch,
  type Wall,
} from '../api/client.ts'
import ItemInspector from '../components/ItemInspector.tsx'
import ItemSidebar, { type ItemFilters } from '../components/ItemSidebar.tsx'
import HomekitBindingDialog from '../components/HomekitBindingDialog.tsx'
import MijiaBindingDialog from '../components/MijiaBindingDialog.tsx'
import { isMijiaSensor } from '../features/device/mijiaIdentity.ts'
import { deviceReady, isHomekitType, isMijiaType } from '../features/device/binding.ts'
import { UnderlayPanel } from '../components/UnderlayPanel.tsx'
const TypeManager = lazy(() => import('../components/TypeManager.tsx'))
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../components/ui/alert-dialog.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.tsx'
import AppHeader, { type WorkspaceMode } from '../components/workspace/AppHeader.tsx'
import CanvasFloatingBar, { type CanvasViewMode } from '../components/workspace/CanvasFloatingBar.tsx'
const CommandLogSheet = lazy(() => import('../components/workspace/CommandLogSheet.tsx'))
const ImportExportDialog = lazy(() => import('../components/workspace/ImportExportDialog.tsx'))
import RoomDeviceList from '../components/workspace/RoomDeviceList.tsx'
const ShortcutHelpDialog = lazy(() => import('../components/workspace/ShortcutHelpDialog.tsx'))
import { readImage, resolveRoomTextureSpec, useFloorTextureImages } from '../features/assets/textures.ts'
import MascotLayer from '../features/mascot/MascotLayer.tsx'
import ModesPanel from '../features/modes/ModesPanel.tsx'
import { deviceLabels, type DeviceLabel } from '../features/plan/deviceLabels.ts'
import { editedPlacement, placementAt, type Placement } from '../features/plan/placement.ts'
import { ItemArtwork2D, ItemGraphic } from '../features/plan/itemArtwork2d.tsx'
import { revealSelection } from '../features/plan/reveal.ts'
import { makeOBB2D, obbsIntersect, type OBB2D } from '../features/plan/collision.ts'
import { useThemeStore } from '../lib/themeStore.ts'
import { useCanvasTheme, type CanvasTheme } from '../lib/useCanvasTheme.ts'

const PlacementDialog = lazy(() => import('../features/plan/PlacementDialog.tsx'))
const AccessDialog = lazy(() => import('../features/access/AccessDialog.tsx'))
const Canvas3D = lazy(() => import('../features/scene3d/Canvas3D.tsx'))
import { tidy, wallAngle, wallLength, withAngle, withEndpoint, withLength } from '../features/plan/edit.ts'
import {
  arcCircle,
  arcLength,
  arcPointAt,
  arcPoints,
  clampWallOffset,
  distanceToPolyline,
  distanceToSegment,
  pointInPolygon,
  type Pt,
  type Seg,
} from '../features/plan/geometry.ts'
import { DEFAULT_RULES, snap as snapTo, type Guide as SnapGuide, type SnapRule } from '../features/plan/snap.ts'
import {
  axisSegments,
  collinearRuns,
  outerRunsInBounds,
  polygonCentroid,
  type AxisSegment,
} from '../features/plan/dimensions.ts'
import {
  calibrate,
  imageCenter,
  imageRect,
  imageToPlan,
  planToImage,
  type UnderlayTransform,
} from '../features/plan/underlay.ts'
import { usePlanTools } from '../features/plan/usePlanTools.ts'
import { PlanToolBar, SelectionOverlay, WallBeacon, WallMarkers } from '../features/plan/PlanTools.tsx'
import { bounds, wallPath } from '../features/plan/selection.ts'
import { restoreHistory } from '../api/client.ts'
import { capturePlanGuard, emptyHistory, startPlanSession } from '../api/planSession.ts'
import { sampleAsFile, syntheticCalibrations, type UnderlaySample } from '../features/plan/samples.ts'
import FamilyCenter from '../features/family/FamilyCenter.tsx'
import { scopeOf } from '../features/access/session.ts'
import { recheckAccess } from '../api/sessionBoundary.ts'
import { connectLiveState, useLiveStore } from '../store/liveState.ts'
import { useNow } from '../features/control/useNow.ts'
import { liveValuesFor, stampedSummary } from '../features/control/live.ts'
import { AgentProvider, type Workspace } from '../features/agent/AgentProvider.tsx'
import { Button } from '../components/ui/button.tsx'

type Props = {
  user: SessionUser
  agentEnabled?: boolean
  onSignedOut: () => void
  onUserUpdated?: (user: SessionUser) => void
}

/** 网格步长（厘米）。缩得太小时会翻倍，避免一屏几千条线。 */
const GRID_CM = 20
/** 1 厘米 = 1 世界单位。户型按厘米存，画布也按厘米画，中间不做单位换算。 */
const PX_PER_CM = 1
/** 端点/墙线吸附半径（屏幕像素）。换算成世界单位要除以缩放。 */
const SNAP_PX = 12
/** 短于这个长度的拖拽当成点击，不建墙（屏幕像素）。 */
/** 元数据 → 纯函数用的变换参数：字段名对得上，只是把接口类型收窄成数学类型。 */
function transformOf(u: Underlay): UnderlayTransform {
  return {
    widthPx: u.widthPx,
    heightPx: u.heightPx,
    cmPerPx: u.cmPerPx,
    offsetXCm: u.offsetXCm,
    offsetYCm: u.offsetYCm,
    rotationDeg: u.rotationDeg,
  }
}

const MIN_DRAG_PX = 8

// 下限要低于 25%：annotations 占的是一圈固定的屏幕像素（约 110px），
// 窄窗口里 25% 会把户型撑到边缘，最外一排尺寸被画布裁掉。
const ZOOM_MIN = 0.18
const ZOOM_MAX = 4

type DragPreview = Placement & { moving?: Item }
type Viewport = { scale: number; x: number; y: number }

/** 墙属性面板的草稿值；一律用字符串，避免"输入 4." 时被数字回写打断。 */
type WallForm = {
  length: string
  angle: string
  thickness: string
  arc: string
  ax: string
  ay: string
  bx: string
  by: string
}

function newWallForm(w: Wall): WallForm {
  return {
    arc: String(w.arcExtent ?? 0),
    length: (wallLength(w) / 100).toFixed(2),
    angle: wallAngle(w).toFixed(1),
    thickness: String(tidy(w.thickness)),
    ax: String(tidy(w.ax)),
    ay: String(tidy(w.ay)),
    bx: String(tidy(w.bx)),
    by: String(tidy(w.by)),
  }
}

type Draft = {
  /** 起点（世界坐标，已吸附） */
  ax: number
  ay: number
  /** 当前点（世界坐标，已吸附） */
  bx: number
  by: number
  /** 拉弧模式下正在调的角度（度），松手落库前一直为空 */
  arcExtent?: number
}

type Edit = { wallId: string; end: 'a' | 'b'; ax: number; ay: number; bx: number; by: number }

type Guide = SnapGuide<Wall>

type SnapResult = { x: number; y: number; guide: Guide }

/**
 * 平面图主页（首屏）。
 *
 * T2：拖出墙、端点吸附、长度显示、刷新后仍在、可删除。
 * T21：视口（平移/缩放/回到全览）、选中（悬停高亮、标签可点）、
 *      吸附正交（端点、墙线投影、0°/90°）、Esc/右键取消。
 *
 * 坐标一律按厘米与后端对话；屏幕上 1 cm 画 1 px，缩放交给 Stage。
 */
export default function PlanPage({ user, onSignedOut, onUserUpdated, agentEnabled = false }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<Konva.Stage>(null)
  const [history, setHistory] = useState(emptyHistory)
  const [resetOpen, setResetOpen] = useState(false)
  const [readIssue, setReadIssue] = useState('')
  const [imageRetry, setImageRetry] = useState(0)
  useEffect(() => {
    if (user.role === 'admin') return startPlanSession(setHistory, setReadIssue)
  }, [user.role, user.id])
  const [showUnderlay, setShowUnderlay] = useState(false)
  // 画布左上角那行操作提示：一开始给新用户看，真开始缩放/平移之后就淡出——
  // 它没有背景，高倍时底下的墙和标注正好从字后面穿过去，看着像字糊在一起。
  // 提示只在操作时淡一点，停手 3 秒再亮回来：彻底藏起来用户就再也找不到了。
  const [hintDimmed, setHintDimmed] = useState(false)
  const hintTimer = useRef<number | null>(null)
  const dimHint = () => {
    setHintDimmed(true)
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current)
    hintTimer.current = window.setTimeout(() => setHintDimmed(false), 3000)
  }
  const showHint = () => {
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current)
    hintTimer.current = null
    setHintDimmed(false)
  }
  const [underlayBusy, setUnderlayBusy] = useState(false)
  const [underlayImage, setUnderlayImage] = useState<HTMLImageElement | null>(null)
  // 两点定标：进入后画布点击只标点，不画墙；点满两个再填真实长度。
  const [calibrating, setCalibrating] = useState(false)
  const [calibPoints, setCalibPoints] = useState<Pt[]>([])
  const [size, setSize] = useState({ width: 800, height: 600 })
  // 画布真实尺寸要等 ResizeObserver 报一次；在那之前 fit 会按 800×600 算，
  // 结果内容偏在左上角（第一次打开时尤其明显）。
  const [sizeReady, setSizeReady] = useState(false)
  const [plan, setPlan] = useState<Plan>({
    corners: [],
    walls: [],
    rooms: [],
    openings: [],
    openWalls: 0,
    openWallIds: [],
    underlay: null,
    staleRooms: [],
    version: 0,
  })
  // 回调里要读「最新」的户型：闭包捕获的 plan 可能落后一次渲染。
  const planRef = useRef<Plan>(plan)
  planRef.current = plan

  // 底图的「图片像素 ↔ 世界厘米」变换：只从元数据算，不从画布读。
  const underlayTransform = useMemo<UnderlayTransform | null>(
    () => (plan.underlay ? transformOf(plan.underlay) : null),
    [plan.underlay],
  )

  // 图片按 sha 拉一次：换图必然换 sha，所以不必担心拿到旧缓存。
  useEffect(() => {
    const sha = plan.underlay?.sha256
    if (!sha) {
      setUnderlayImage(null)
      return
    }
    let cancelled = false
    setUnderlayImage(null)
    void readImage(underlayImageUrl(sha)).then(img => {
      if (!cancelled) setUnderlayImage(img)
    }).catch(() => {
      if (!cancelled) setError('底图读取失败，请重新读取')
    })
    return () => { cancelled = true }
  }, [plan.underlay?.sha256, imageRetry])

  useEffect(() => {
    const online = () => setImageRetry(v => v + 1)
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  }, [])

  /** 底图相关的异步操作都有同一套收尾：置忙、统一报错、复位忙。 */
  const withUnderlayBusy = async (fallback: string, run: () => Promise<void>) => {
    setUnderlayBusy(true)
    try {
      await run()
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : fallback)
    } finally {
      setUnderlayBusy(false)
    }
  }

  const saveUnderlay = (file: File) =>
    withUnderlayBusy('上传底图失败', async () => {
      setPlan(await uploadUnderlay(file))
    })

  const dropUnderlay = () =>
    withUnderlayBusy('删除底图失败', async () => {
      await clearUnderlay()
      setPlan(await getPlan())
    })

  /** 示例图：上传后若图自带定标点，顺手把比例与应用内真实尺寸对上。 */
  const loadSample = (sample: UnderlaySample) =>
    withUnderlayBusy('示例图加载失败', async () => {
      // 先读齐示例数据，避免定标索引加载失败时底图已经被替换。
      const file = await sampleAsFile(sample)
      const calibration = sample.group === 'synthetic' ? (await syntheticCalibrations()).get(sample.path) : undefined
      const next = await uploadUnderlay(file)
      setPlan(next)
      if (!calibration || !next.underlay) return
      const t = transformOf(next.underlay)
      // 钉住第一个标定点，只改比例与平移——和手动定标走同一个函数。
      const anchor = imageToPlan(calibration.p1, t)
      setPlan(
        await updateUnderlay(
          calibrate(calibration.p1, calibration.p2, anchor, calibration.lengthCm, t),
        ),
      )
    })

  const patchUnderlay = (patch: UnderlayPatch) =>
    withUnderlayBusy('修改底图失败', async () => {
      setPlan(await updateUnderlay(patch))
    })

  const startCalibration = () => {
    if (!plan.underlay) return
    setCalibrating(true)
    setCalibPoints([])
    setError(null)
  }

  const cancelCalibration = () => {
    setCalibrating(false)
    setCalibPoints([])
  }

  const applyCalibration = (lengthCm: number) => {
    if (!underlayTransform || calibPoints.length !== 2) return
    return withUnderlayBusy('定标失败', async () => {
      const [p1, p2] = calibPoints
      // 用户点的是世界坐标；定标要在图片像素里量距离，所以反解回去。
      const u1 = planToImage(p1, underlayTransform)
      const u2 = planToImage(p2, underlayTransform)
      setPlan(await updateUnderlay(calibrate(u1, u2, p1, lengthCm, underlayTransform)))
      setCalibPoints([])
      setCalibrating(false)
    })
  }

  // 两个点在图上的当前距离：给用户一个「现在是多少」的参照，默认值也用它。
  const calibMeasureCm =
    calibPoints.length === 2
      ? Math.round(Math.hypot(calibPoints[1].x - calibPoints[0].x, calibPoints[1].y - calibPoints[0].y))
      : null
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  // 拉弧模式：Ctrl/Alt 松手后不马上建墙，先跟着鼠标定弧度，再点一下落库。
  const [bend, setBend] = useState<Draft | null>(null)
  // macOS 的 Ctrl+点击是系统右键，拉弧只能用 Option；Windows/Linux 上是 Ctrl。
  const arcModifier = /mac|iphone|ipad/i.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
      navigator.platform,
  )
    ? '⌥'
    : 'Ctrl'
  const [guide, setGuide] = useState<Guide>({ kind: 'none' })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 物品与墙各自有选中态，但同一时刻只允许一个：点墙清物品，点物品清墙。
  const [items, setItems] = useState<Item[]>([])
  const [types, setTypes] = useState<ItemType[]>([])
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [revealId, setRevealId] = useState<string>()
  // 新布放的网络设备先落库，再打开接入对话框；取消则保留为“未接入”。
  const [bindingItem, setBindingItem] = useState<Item | null>(null)
  const [mijiaDiscovery, setMijiaDiscovery] = useState<{
    point?: Pt
    scope: string
    current: () => boolean
    request?: Parameters<NonNullable<Workspace['openMijiaBinding']>>[0]
  }>()
  const allowMijia = user.role === 'admin' && !user.panel && !user.policy?.restricted
  const [homekitBindingItem, setHomekitBindingItem] = useState<Item | null>(null)
  // 非选中物品的轮换相位：每隔几秒换一个到顶层，让被压住的重叠设备也能被看到/点到。
  const [topPhase, setTopPhase] = useState(0)
  // 房间按哈希选中：几何由后端推导，前端只认这个键。
  const [selectedRoomHash, setSelectedRoomHash] = useState<string | null>(null)
  const [filters, setFilters] = useState<ItemFilters>({ room: '', kind: '', q: '' })
  const [showTypes, setShowTypes] = useState(false)
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('control')
  const [preferredView, setViewMode] = useState<CanvasViewMode>('2d')
  // Only the renderer receives temporary objects. The editor, history, live
  // equipment store and device handlers always refer to the committed home.
  const drawing = plan
  const viewMode = preferredView
  const visibleItems = items
  const [showTextures, setShowTextures] = useState(true)
  const { loaded: floorTextures, failed: textureError } = useFloorTextureImages(showTextures || viewMode === '3d', imageRetry, viewMode === '3d')
  const [leftOpen, setLeftOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 1280 : true))
  const [rightOpen, setRightOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 1280 : true))
  const [rightTab, setRightTab] = useState<'modes' | 'device'>('modes')
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showMembers, setShowMembers] = useState(false)
  const [showLogs, setShowLogs] = useState(false)
  const [showImportExport, setShowImportExport] = useState(false)
  const [pendingWallDelete, setPendingWallDelete] = useState<{ id: string; message: string } | null>(null)
  const canvasTheme = useCanvasTheme()
  const effectiveMode: WorkspaceMode = user.role === 'admin' ? workspaceMode : 'control'
  const [showDims, setShowDims] = useState(true)
  // 正在拖的端点：整段坐标都存下来，渲染预览时直接用，不必回头找 wall。
  const [editing, setEditing] = useState<Edit | null>(null)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [editorViewport, setEditorViewport] = useState<Viewport>({ scale: 1, x: 0, y: 0 })
  const viewport = editorViewport
  const setViewport = setEditorViewport
  const [spaceDown, setSpaceDown] = useState(false)
  // 网格吸附默认关：户型以真实尺寸为准，网格是辅助对齐，不该在你没要求时替你改数字。
  const [gridSnap, setGridSnap] = useState(false)
  const [wallForm, setWallForm] = useState<WallForm | null>(null)
  const [workSeg, setWorkSeg] = useState<Seg | null>(null)
  const lengthRef = useRef<HTMLInputElement>(null)
  // 刚画完一面墙时把焦点放到长度输入上，这样"画完就能输数字"不用先点一下。
  const focusLengthRef = useRef(false)
  // 只接受"最后一次请求"的响应：连拖两面墙时，先发的请求可能后到，
  // 若整份覆盖就会把后画的墙抹掉（刷新才回来，用户以为丢了）。
  const writeSeq = useRef(0)
  // 按下时落点与命中的墙：松手时若几乎没动，就当成"点选"，而不是画一面极短的墙。
  const pressRef = useRef<{ x: number; y: number; wallId: string | null; roomHash: string | null } | null>(
    null,
  )
  // 按下时就把「要不要拉弧」记下来：先松 ⌥ 再松鼠标的人很多，
  // 只认 mouseup 那一刻的 altKey 会静默退化成画直墙。
  const arcKeyRef = useRef(false)
  // 按住修饰键时给一句提示，否则「拖出弧」这个手势没人猜得到。
  const [arcKeyHeld, setArcKeyHeld] = useState(false)
  // 画弧模式：不用按修饰键，先点这个按钮再拖，拖完松手就在等定弧度。
  const [arcMode, setArcMode] = useState(false)
  const panRef = useRef<{ sx: number; sy: number; vx: number; vy: number } | null>(null)
  const fittedRef = useRef(false)

  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.key === 'Control') setArcKeyHeld(true)
    }
    const onUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.key === 'Control') setArcKeyHeld(false)
    }
    const onBlur = () => setArcKeyHeld(false)
    window.addEventListener('keydown', onDown)
    window.addEventListener('keyup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onDown)
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  const loadID = useRef(0)
  const load = useCallback(async () => {
    const id = ++loadID.current
    setLoading(true)
    setReadIssue('')
    try {
      const [nextPlan, nextItems, nextTypes] = await Promise.all([getPlan(), listItems(), listItemTypes()])
      if (id !== loadID.current) return
      setPlan(nextPlan)
      setItems(nextItems)
      setTypes(nextTypes)
      setError(null)
      return nextItems
    } catch (e) {
      if (id === loadID.current) setReadIssue(e instanceof Error ? e.message : '读取户型失败')
    } finally {
      if (id === loadID.current) setLoading(false)
    }
  }, [])

  const [modeRevision, setModeRevision] = useState(0)
  const [liveRevision, setLiveRevision] = useState(0)
  useEffect(() => {
    return connectLiveState(
      () => {
        setError('实时状态序号异常，正在重新获取快照')
      },
      () => {
        setError((current) => (current === '实时状态序号异常，正在重新获取快照' ? null : current))
      },
      recheckAccess,
    )
  }, [liveRevision])

  const typeByKey = useMemo(() => new Map(types.map((typ) => [typ.key, typ])), [types])
  const liveStates = useLiveStore((store) => store.states)
  const nowMs = useNow()
  const liveConnected = useLiveStore((store) => store.connected)
  const selectedItem = items.find((item) => item.id === selectedItemId) ?? null
  const selectedItemType = selectedItem ? typeByKey.get(selectedItem.typeKey) : undefined
  const selectedRoom = plan.rooms.find((room) => room.hash === selectedRoomHash) ?? null

  // 只轮换“设备”，家具不参与层级抖动；选中项固定最后（最上层）。
  const rotatingDevices = useMemo(
    () => items.filter((item) => item.kind === 'device' && item.id !== selectedItemId),
    [items, selectedItemId],
  )

  const hasRotatingOverlap = useMemo(
    () => rotatingDevices.some((item) => overlapsAny(item, rotatingDevices, typeByKey)),
    [rotatingDevices, typeByKey],
  )

  useEffect(() => {
    if (!hasRotatingOverlap || rotatingDevices.length < 2) return
    const timer = window.setInterval(() => setTopPhase((value) => value + 1), 2400)
    return () => window.clearInterval(timer)
  }, [hasRotatingOverlap, rotatingDevices.length])

  // 选中项在同类中置顶。桌面设备始终在家具上方，选中桌子后也能点到台灯。
  const renderedItems = useMemo(() => {
    const selected = visibleItems.find((item) => item.id === selectedItemId)
    const rest = visibleItems.filter((item) => item.id !== selectedItemId)
    const furniture = rest.filter((item) => item.kind !== 'device')
    const devices = rest.filter((item) => item.kind === 'device')
    const offset = devices.length > 0 ? topPhase % devices.length : 0
    const rotatedDevices = [...devices.slice(offset), ...devices.slice(0, offset)]
    if (selected?.kind === 'furniture') furniture.push(selected)
    if (selected?.kind === 'device') rotatedDevices.push(selected)
    return [...furniture, ...rotatedDevices]
  }, [visibleItems, selectedItemId, topPhase])

  const labels = useMemo(() => effectiveMode === 'control' ? deviceLabels(items, typeByKey, viewport.scale, selectedItemId)
    : new Map<string, DeviceLabel>(), [items, typeByKey, viewport.scale, selectedItemId, effectiveMode])

  const labelObstacles = useMemo(() => visibleItems.map(item => {
    const type = typeByKey.get(item.typeKey)
    return makeOBB2D(item.x, item.y, type?.defaultWidth ?? 60, type?.defaultDepth ?? 60, item.rotation)
  }).concat([...labels.values()].map(({ x, y, width, height }) => makeOBB2D(x + width / 2, y + height / 2, width, height, 0))),
    [visibleItems, typeByKey, labels])

  const topNonSelectedId = [...renderedItems]
    .reverse()
    .find(
      (item) =>
        item.id !== selectedItemId &&
        item.kind === 'device' &&
        overlapsAny(item, items, typeByKey),
    )?.id

  // 户型一变（撤销、别人改墙），选中的房间可能已经不在了；留着面板会指向幽灵。
  useEffect(() => {
    if (selectedRoomHash && !plan.rooms.some((room) => room.hash === selectedRoomHash)) {
      setSelectedRoomHash(null)
    }
  }, [plan.rooms, selectedRoomHash])

  async function saveRoomName(hash: string, name: string, kind: RoomKind) {
    try {
      setPlan(await updateRoomName(hash, { name, kind }))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存房间名失败')
    }
  }

  async function forgetRoomName(hash: string) {
    try {
      await clearRoomName(hash)
      setPlan(await getPlan())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '清除房间名失败')
    }
  }

  async function forgetAllStaleRooms() {
    try {
      for (const stale of plan.staleRooms) {
        await clearRoomName(stale.hash)
      }
      setPlan(await getPlan())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '清理失配房间名失败')
    }
  }

  // 房间命中：后端已经把多边形算好了，这里只做点面判断。
  function roomAt(x: number, y: number): string | null {
    for (const room of plan.rooms) {
      if (pointInPolygon({ x, y }, room.ring)) return room.hash
    }
    return null
  }

  useEffect(() => {
    void load()
  }, [load])


  // 首帧先量一次：ResizeObserver 的首次回调在某些环境（无头浏览器、隐藏标签页）
  // 要等到真正绘制才来，而 fit 必须拿到真实尺寸，否则内容会按 800×600 摆偏。
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const r = host.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      setSize({ width: Math.max(r.width, 320), height: Math.max(r.height, 240) })
      setSizeReady(true)
    }
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize({ width: Math.max(width, 320), height: Math.max(height, 240) })
      setSizeReady(true)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  const restoring = useRef(false)
  const restore = useCallback(async (action: 'undo' | 'redo' | 'reset', agentOnly = false) => {
    if (restoring.current || saving || underlayBusy || loading || readIssue) return
    if (action === 'undo' && !history.undo || action === 'redo' && !history.redo) return
    restoring.current = true
    setSaving(true)
    try {
      await restoreHistory(action, agentOnly ? user.id : undefined)
      cad.clear()
      setSelectedId(null)
      setSelectedItemId(null)
      setSelectedRoomHash(null)
      setEditing(null)
      setDraft(null)
      setBend(null)
      setGuide({ kind: 'none' })
      setCalibrating(false)
      setCalibPoints([])
      setBindingItem(null)
      setHomekitBindingItem(null)
      const restored = await load()
      // 被删除后恢复的设备可能已不在 WebSocket 快照内。
      if (restored?.some(it => it.kind === 'device' && !items.some(old => old.id === it.id))) {
        setLiveRevision(v => v + 1)
      }
      return !!restored
    } catch (e) {
      if (agentOnly) throw e
      setError(e instanceof Error ? e.message : '恢复户型失败')
    } finally {
      restoring.current = false
      setSaving(false)
    }
  }, [history, load, loading, saving, underlayBusy, readIssue, user.id])

  /** 让所有墙正好落进视口，四周留 60 px。空户型就回到 1:1 原点。 */
  const fitToContent = useCallback(() => {
    showHint()
    if (drawing.corners.length === 0) {
      setViewport({ scale: 1, x: 0, y: 0 })
      return
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const take = (x: number, y: number) => {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
    for (const c of drawing.corners) take(c.x, c.y)
    // 半圆墙会鼓到包围盒外面（顶墙弯 180° 能顶出去一个半径），
    // 只按角点算会把它和弧长标注一起裁掉。
    for (const w of drawing.walls) {
      if (Math.abs(w.arcExtent) < 0.5) continue
      for (const pt of arcPoints({ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }, w.arcExtent)) take(pt.x, pt.y)
    }
    // 三级标注画在户型外侧（墙厚/2 + 102px 起），全览必须留出这一圈，
    // 否则最外一排总尺寸会被裁在视口外。132 是「102 + 数字高度 + 余量」。
    const pad = size.width < 640 || size.height < 540 ? Math.min(size.width, size.height) * 0.10 : 120
    const bw = Math.max(maxX - minX, 1)
    const bh = Math.max(maxY - minY, 1)
    const scale = clamp(Math.min((size.width - pad * 2) / bw, (size.height - pad * 2) / bh), ZOOM_MIN, ZOOM_MAX)
    setViewport({
      scale,
      x: (size.width - bw * scale) / 2 - minX * scale,
      y: (size.height - bh * scale) / 2 - minY * scale,
    })
  }, [drawing.corners, drawing.walls, size.height, size.width, setViewport])
  // 首次打开或跨过窄屏断点时重新全览，普通编辑和缩放保持视角。
  const compact = size.width < 640
  useEffect(() => { fittedRef.current = false }, [compact])
  useEffect(() => {
    if (loading || !sizeReady || fittedRef.current || plan.corners.length === 0) return
    fittedRef.current = true
    fitToContent()
  }, [fitToContent, loading, plan.corners.length, sizeReady])

  useEffect(() => {
    if (!revealId || loading || !sizeReady || viewMode !== '2d') return
    const frame = requestAnimationFrame(() => {
      const stage = stageRef.current?.container().getBoundingClientRect()
      const chat = document.querySelector('[data-expanded-chat]')?.getBoundingClientRect()
      if (stage && selectedItem?.id === revealId) {
        setViewport(view => revealSelection(view, selectedItem, stage, chat))
      }
      setRevealId(undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [revealId, selectedItem, loading, sizeReady, viewMode, setViewport])

  function focusArea(points: Pt[]) {
    if (!points.length) return
    const box = bounds(points)
    const w = Math.max(1, size.width - 80)
    const h = Math.max(1, size.height - 208)
    const scale = clamp(Math.min(w / Math.max(1, box.right - box.left), h / Math.max(1, box.bottom - box.top)), ZOOM_MIN, ZOOM_MAX)
    setViewport({ scale, x: size.width / 2 - box.x * scale, y: size.height / 2 - 12 - box.y * scale })
  }

  const editBusy = saving || loading || underlayBusy || !!readIssue
  const cad = usePlanTools({
    plan, items, types: typeByKey, active: effectiveMode === 'edit' && viewMode === '2d',
    busy: editBusy, scale: viewport.scale, singleItem: selectedItemId, singleWall: selectedId,
    clearSingle: () => { setSelectedId(null); setSelectedItemId(null); setSelectedRoomHash(null) },
    stopDrawing: () => {
      pressRef.current = null
      setDraft(null)
      setEditing(null)
      setBend(null)
      setArcMode(false)
      setCalibrating(false)
      setCalibPoints([])
      setShowUnderlay(false)
      setGuide({ kind: 'none' })
    },
    save: setSaving, load: async () => { await load() }, zoom: focusArea, fit: fitToContent,
  })

  function locateOpenWalls() {
    if (!cad.flashing) {
      const points = plan.walls.filter(w => cad.problems.has(w.id)).flatMap(wallPath)
      if (points.some(p => {
        const x = viewport.x + p.x * viewport.scale, y = viewport.y + p.y * viewport.scale
        return x < 16 || x > size.width - 16 || y < 85 || y > size.height - 110
      })) focusArea(points)
    }
    cad.setFlashing(!cad.flashing)
  }

  // 删墙也支持键盘：选中后按 Delete / Backspace；Esc 取消正在画的墙。
  useEffect(() => {
    function isTyping(target: EventTarget | null) {
      const el = target as HTMLElement | null
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
    }
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || document.querySelector('[role="alertdialog"], [role="dialog"]')) return
      if (e.code === 'Space' && !isTyping(e.target) && !(e.target as HTMLElement)?.closest?.('button,select,a')) {
        e.preventDefault()
        setSpaceDown(true)
      }
      if (e.key === 'Escape' && isTyping(e.target)) {
        ;(e.target as HTMLElement).blur()
        setDraft(null)
        setEditing(null)
        setGuide({ kind: 'none' })
        return
      }
      if (isTyping(e.target) || e.isComposing) return
      // Ctrl/Cmd+Z 撤销，再加 Shift 重做；Ctrl+Y 也认（仅户型编辑模式生效）
      if (resetOpen) return
      const mod = e.metaKey || e.ctrlKey
      if (effectiveMode === 'edit' && mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault()
        if (e.shiftKey) void restore('redo')
        else void restore('undo')
        return
      }
      if (effectiveMode === 'edit' && mod && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault()
        void restore('redo')
        return
      }
      if (e.key === 'Escape') {
        if (cad.tool) { cad.cancel(); return }
        cad.clear()
        pressRef.current = null
        setCalibrating(false)
        setCalibPoints([])
        setDraft(null)
        setBend(null)
        setEditing(null)
        setArcMode(false)
        setGuide({ kind: 'none' })
        setSelectedItemId(null)
        setSelectedId(null)
        setSelectedRoomHash(null)
        if (window.innerWidth < 1280) {
          setLeftOpen(false)
          setRightOpen(false)
        }
        return
      }
      if (effectiveMode !== 'edit' || editBusy || resetOpen) return
      if (!draft && !editing && !bend && !calibrating && cad.key(e)) {
        e.preventDefault()
        return
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      if (selectedItemId) {
        e.preventDefault()
        if (!e.repeat) cad.setConfirmDelete(true)
        return
      }
      if (selectedId) void removeWall(selectedId)
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.code === 'Space') setSpaceDown(false)
    }
    function onBlur() {
      setSpaceDown(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
    // 删除确认要用最新的门窗和挂墙物品数量。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedItemId, effectiveMode, restore, saving, items, plan, resetOpen, cad, editBusy, draft, editing, bend, calibrating])

  // 只认"被墙引用"的端点：删墙后留下的孤立端点既不该画出来，也不该被吸附——
  // 否则用户会吸到一个看不见的点上，还以为是 bug。
  // 墙的四个角点：两端各按「斜接」裁一刀。
  //
  // 以前的画法是四边形沿轴线外延半个墙厚——90° 恰好拼成方角，斜角就会探出方头，
  // 放大看像墙头被啃了一口。现在把每面墙的端面直接取成**斜接线**：
  // 两面墙在转角处共用同一条 `M外—M内` 线段，任意夹角都严丝合缝，
  // 直角时它就是那条 45° 斜接线，和制图习惯一致。
  const { wallQuads } = useMemo(() => {
    const byCorner = new Map<string, typeof drawing.walls>()
    for (const wall of drawing.walls) {
      for (const id of [wall.aId, wall.bId]) {
        const list = byCorner.get(id)
        if (list) list.push(wall)
        else byCorner.set(id, [wall])
      }
    }
    const unit = (dx: number, dy: number): Pt | null => {
      const len = Math.hypot(dx, dy)
      return len < 1e-6 ? null : { x: dx / len, y: dy / len }
    }
    /**
     * 从 p 出发、沿这面墙指向另一端的方向。
     *
     * 弧墙必须给出**端点切线**而不是弦方向：转角处的斜接是按两墙方向求平分线的，
     * 一边用切线、一边用弦，算出来的端面就对不上，放大看是一道楔形缺口。
     */
    const outOf = (wall: Wall, p: Pt): Pt | null => {
      const da = Math.hypot(wall.ax - p.x, wall.ay - p.y)
      const db = Math.hypot(wall.bx - p.x, wall.by - p.y)
      if (Math.min(da, db) > 1) return null
      if (Math.abs(wall.arcExtent) >= 0.5) {
        const pts = arcPoints({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, wall.arcExtent)
        const n = pts.length
        if (n >= 3) {
          return da <= db
            ? unit(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
            : unit(pts[n - 2].x - pts[n - 1].x, pts[n - 2].y - pts[n - 1].y)
        }
      }
      return da <= db ? unit(wall.bx - wall.ax, wall.by - wall.ay) : unit(wall.ax - wall.bx, wall.ay - wall.by)
    }
    /** 两墙夹角的一半正弦；自由端 / T 型路口返回 null。 */
    const sinHalfAt = (wall: Wall, p: Pt, corner: typeof drawing.walls): number | null => {
      if (corner.length !== 2) return null
      const a = outOf(wall, p)
      const other = corner[0] === wall ? corner[1] : corner[0]
      const b = outOf(other, p)
      if (!a || !b) return null
      const cos = Math.min(1, Math.max(-1, a.x * b.x + a.y * b.y))
      return Math.sin(Math.acos(cos) / 2)
    }
    // 法线必须始终按 a→b 方向算。以前用的是「从 p 指向另一端」的方向，
    // 到 b 端就反了过来，端面两点的正负号跟着翻转，四边形被拧成蝴蝶结，
    // 画出来就是转角处飞出去的尖刺。
    const wallNormal = (wall: Wall): Pt => {
      const dir = unit(wall.bx - wall.ax, wall.by - wall.ay)
      return dir ? { x: -dir.y, y: dir.x } : { x: 1, y: 0 }
    }
    const endFace = (
      wall: Wall,
      p: Pt,
      corner: typeof drawing.walls,
      normal: Pt,
      dir: Pt | null,
    ): [Pt, Pt] => {
      const half = Math.max(wall.thickness, 4) / 2
      const flat = (): [Pt, Pt] => [
        { x: p.x + normal.x * half, y: p.y + normal.y * half },
        { x: p.x - normal.x * half, y: p.y - normal.y * half },
      ]
      const sinHalf = sinHalfAt(wall, p, corner)
      if (!dir || sinHalf === null) return flat()
      // 所有转角统一走斜接，只用「斜接上限」防尖刺：
      // 上限内是标准斜接（90° 就是方角），超了就把斜接点截短，
      // 锐角于是变成一个短短的尖，不会甩出长针。两面墙共用同一个 reach，
      // 端面始终重合，所以不会再出现「一个圆角一个尖角」这种混合接头。
      const other = corner[0] === wall ? corner[1] : corner[0]
      const otherDir = outOf(other, p)
      if (!otherDir) return flat()
      const sum = { x: dir.x + otherDir.x, y: dir.y + otherDir.y }
      const sumLen = Math.hypot(sum.x, sum.y)
      if (sumLen < 1e-6) return flat()
      const shared = Math.max(half, Math.max(other.thickness, 4) / 2)
      // 锐角时 shared/sinHalf 会甩出很长的针，夹在 1.6 倍半厚以内；sinHalf 太小时退平头。
      if (sinHalf < 0.3) return flat()
      const reach = Math.min(shared / sinHalf, 1.6 * shared)
      const ux = sum.x / sumLen
      const uy = sum.y / sumLen
      const a = { x: p.x - ux * reach, y: p.y - uy * reach }
      const b = { x: p.x + ux * reach, y: p.y + uy * reach }
      const da = a.x * normal.x + a.y * normal.y
      const db = b.x * normal.x + b.y * normal.y
      return da >= db ? [a, b] : [b, a]
    }
    const quads = new Map<string, Pt[]>()
    for (const wall of drawing.walls) {
      const a = { x: wall.ax, y: wall.ay }
      const b = { x: wall.bx, y: wall.by }
      if (Math.abs(wall.arcExtent) >= 0.5) {
        // 弧墙：沿弧取偏移点拼成一条带，两端仍用斜接端面（按端点切线算，
        // 不能用弦方向，否则 90° 以上的弧端面会明显偏）。
        const pts = arcPoints(a, b, wall.arcExtent)
        const half = Math.max(wall.thickness, 4) / 2
        const n = pts.length
        const tangentAt = (i: number): Pt | null => {
          const prev = pts[Math.max(0, i - 1)]
          const next = pts[Math.min(n - 1, i + 1)]
          return unit(next.x - prev.x, next.y - prev.y)
        }
        const normalAt = (i: number): Pt => {
          const t = tangentAt(i) ?? { x: 1, y: 0 }
          return { x: -t.y, y: t.x }
        }
        const plus: Pt[] = []
        const minus: Pt[] = []
        for (let i = 1; i < n - 1; i += 1) {
          const nm = normalAt(i)
          plus.push({ x: pts[i].x + nm.x * half, y: pts[i].y + nm.y * half })
          minus.push({ x: pts[i].x - nm.x * half, y: pts[i].y - nm.y * half })
        }
        const dirA = unit(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
        const dirB = unit(pts[n - 2].x - pts[n - 1].x, pts[n - 2].y - pts[n - 1].y)
        const [aPlus, aMinus] = endFace(wall, a, byCorner.get(wall.aId) ?? [], normalAt(0), dirA)
        const [bPlus, bMinus] = endFace(wall, b, byCorner.get(wall.bId) ?? [], normalAt(n - 1), dirB)
        quads.set(wall.id, [aPlus, ...plus, bPlus, bMinus, ...minus.reverse(), aMinus])
        continue
      }
      const normal = wallNormal(wall)
      const dir = outOf(wall, a)
      const [aPlus, aMinus] = endFace(wall, a, byCorner.get(wall.aId) ?? [], normal, dir)
      const [bPlus, bMinus] = endFace(wall, b, byCorner.get(wall.bId) ?? [], normal, outOf(wall, b))
      quads.set(wall.id, [aPlus, aMinus, bMinus, bPlus])
    }
    // 斜接是端点自带的，不再额外补圆点——以前锐角补圆、直角斜接，
    // 同一个三角形上就会出现「一个圆角一个尖角」。
    return { wallQuads: quads }
  }, [drawing.walls])

  const liveCorners = useMemo(
    () => drawing.corners.filter((c) => drawing.walls.some((w) => w.aId === c.id || w.bId === c.id)),
    [drawing.corners, drawing.walls],
  )

  /** 屏幕坐标 → 世界坐标（厘米）。 */
  function toWorld(p: { x: number; y: number }): { x: number; y: number } {
    return { x: (p.x - viewport.x) / viewport.scale, y: (p.y - viewport.y) / viewport.scale }
  }

  /** 平面图的几何中心，用来判断墙的哪一侧算"外侧"。 */
  /** 两级标注的第一级：共线且相接的墙合成一条链，出总长。 */
  const runs = useMemo(() => collinearRuns(drawing.walls), [drawing.walls])
  /** 只有一面墙的链：它已经开始画外侧尺寸线，墙上的分段标签就重复了，让位。 */
  const singleRunWallIds = useMemo(
    () => new Set(runs.filter((run) => run.wallIds.length === 1).flatMap((run) => run.wallIds)),
    [runs],
  )

  /** 户型包围盒：外轮廓尺寸链与弧长尺寸都靠它判断"里侧/外侧"。 */
  const planBounds = useMemo(() => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const c of drawing.corners) {
      if (c.x < minX) minX = c.x
      if (c.x > maxX) maxX = c.x
      if (c.y < minY) minY = c.y
      if (c.y > maxY) maxY = c.y
    }
    return { minX, minY, maxX, maxY }
  }, [drawing.corners])

  /**
   * 包住所有墙的包围盒（弧墙按采样点算）：尺寸线要注写在图形轮廓线以外，
   * 阳台这种伸出去的弧会把尺寸线吞进去，所以得知道这一侧伸出去多远。
   */
  const planExtent = useMemo(() => {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const push = (x: number, y: number) => {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    for (const c of drawing.corners) push(c.x, c.y)
    for (const w of drawing.walls) {
      push(w.ax, w.ay)
      push(w.bx, w.by)
      if (Math.abs(w.arcExtent) >= 0.5) {
        for (const pt of arcPoints({ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }, w.arcExtent)) push(pt.x, pt.y)
      }
    }
    return { minX, minY, maxX, maxY }
  }, [drawing.corners, drawing.walls])

  /** 只有外轮廓上的链才画尺寸线；内墙的长度由墙上的标签负责。 */
  const outerRuns = useMemo(
    () => (drawing.corners.length === 0 ? [] : outerRunsInBounds(runs, planBounds)),
    [runs, drawing.corners.length, planBounds],
  )

  /**
   * 尺寸只标在**下方与左方**两侧。
   *
   * GB/T 50001—2017 §11.2 要求尺寸线尽量注写在图形轮廓线以外、同一方向的尺寸集中排列；
   * 制图惯例是一个方向只标一侧——开间标在下方、进深标在左方，四边都标属于重复标注。
   * 这里按惯例取「下 + 左」，同时把四边都有的绿色预览、悬停标签留给交互用。
   */
  const dimRuns = useMemo(() => {
    if (outerRuns.length === 0) return []
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const c of drawing.corners) {
      if (c.x < minX) minX = c.x
      if (c.x > maxX) maxX = c.x
      if (c.y < minY) minY = c.y
      if (c.y > maxY) maxY = c.y
    }
    const near = (a: number, b: number) => Math.abs(a - b) < 1
    return outerRuns.filter((run) =>
      run.horizontal
        ? near(run.a.y, maxY) && near(run.b.y, maxY)
        : near(run.a.x, minX) && near(run.b.x, minX),
    )
  }, [outerRuns, drawing.corners])

  /** 每个房间的开间×进深：后端的栋深多边形是绕中线走的，这里只报边长，不改几何。 */

  /** 这条链所在的这一侧，几何比尺寸链还外伸了多少厘米（弧墙阳台靠它绕开）。 */
  function protrusionOf(run: { a: Pt; b: Pt; horizontal: boolean }): number {
    const outward = run.horizontal
      ? (run.a.y + run.b.y) / 2 < center.y
        ? -1
        : 1
      : (run.a.x + run.b.x) / 2 < center.x
        ? -1
        : 1
    const line = run.horizontal ? run.a.y : run.a.x
    const reach = run.horizontal
      ? outward > 0
        ? planExtent.maxY - line
        : line - planExtent.minY
      : outward > 0
        ? planExtent.maxX - line
        : line - planExtent.minX
    return Math.max(0, reach)
  }

  const center = (() => {
    if (drawing.corners.length === 0) return { x: 0, y: 0 }
    let sx = 0
    let sy = 0
    for (const c of drawing.corners) {
      sx += c.x
      sy += c.y
    }
    return { x: sx / drawing.corners.length, y: sy / drawing.corners.length }
  })()

  /**
   * 指针是否按在了「选中墙」的端点手柄上。
   *
   * 和 wallAt 一样走几何判定：端点手柄比墙线更"精确"，所以先判它，
   * 否则用户想拖端点时会变成又画出一条新墙。
   */
  function handleAt(
    x: number,
    y: number,
    tolPx = 10,
  ): { wallId: string; end: 'a' | 'b'; ax: number; ay: number; bx: number; by: number } | null {
    const wall = editing
      ? { id: editing.wallId, ax: editing.ax, ay: editing.ay, bx: editing.bx, by: editing.by }
      : selectedId
        ? plan.walls.find((w) => w.id === selectedId)
        : undefined
    if (!wall) return null
    const tol = tolPx / viewport.scale
    const near = (px: number, py: number) => Math.hypot(px - x, py - y) <= tol
    if (near(wall.ax, wall.ay)) {
      return { wallId: wall.id, end: 'a', ax: wall.ax, ay: wall.ay, bx: wall.bx, by: wall.by }
    }
    if (near(wall.bx, wall.by)) {
      return { wallId: wall.id, end: 'b', ax: wall.ax, ay: wall.ay, bx: wall.bx, by: wall.by }
    }
    return null
  }

  /**
   * 指针落在哪面墙上；没落在任何墙上返回 null。
   *
   * 自己算点到线段的距离，不依赖 Konva 的 hit graph：在自定义 Stage 变换下
   * 那一层的 hit canvas 实测是空的，而且命中区只该跟几何和缩放有关。
   */
  function wallAt(x: number, y: number, tolPx = 10): string | null {
    const tol = tolPx / viewport.scale
    let best: string | null = null
    let bestDist = tol
    for (const w of plan.walls) {
      const d =
        Math.abs(w.arcExtent) >= 0.5
          ? distanceToPolyline(
              x,
              y,
              arcPoints({ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }, w.arcExtent),
            )
          : distanceToSegment(x, y, w)
      if (d <= bestDist) {
        bestDist = d
        best = w.id
      }
    }
    return best
  }

  function pointer(): { x: number; y: number } | null {
    const p = stageRef.current?.getPointerPosition()
    return p ? toWorld(p) : null
  }

  /**
   * 吸附：端点 → （正交 ∧ 墙线）交点 → 墙线投影 → 正交 → 1 cm 取整。
   *
   * 正交与墙线同时开时不能只做投影：贴着别人墙中段画时，投影会给出一个
   * 斜点，正交就"消失"了。正确的是求「过锚点的水平/竖直线」与目标墙的交点，
   * 既落在墙上、又保持 0°/90°。交点够不着（平行或落在段外）才退回自由拉。
   */
  const snapRules = useMemo<SnapRule[]>(
    () => DEFAULT_RULES.map((rule) => (rule.kind === 'grid' ? { ...rule, enabled: gridSnap } : rule)),
    [gridSnap],
  )

  /**
   * 吸附落点。规则本体在 `features/plan/snap.ts`：纯函数、可单测。
   * 这里只把当前的端点、墙与缩放喂进去，并把「没命中」时补一次 1 厘米取整。
   */
  function snap(
    x: number,
    y: number,
    opts: { anchor?: { x: number; y: number }; orthogonal?: boolean; ignoreWallId?: string } = {},
  ): SnapResult {
    const out = snapTo<Wall>({
      x,
      y,
      scale: viewport.scale,
      corners: liveCorners,
      walls: plan.walls,
      anchor: opts.anchor ?? null,
      orthogonal: opts.orthogonal ?? false,
      gridCm: GRID_CM,
      rules: snapRules,
      ignoreWallId: opts.ignoreWallId,
    })
    const round = out.kind === 'none'
    return {
      x: round ? Math.round(out.x) : out.x,
      y: round ? Math.round(out.y) : out.y,
      guide: out.guide,
    }
  }

  function onMouseDown(e: Konva.KonvaEventObject<MouseEvent>) {
    if (effectiveMode === 'edit' && (saving || loading || readIssue || restoring.current)) return
    arcKeyRef.current = e.evt.altKey || e.evt.ctrlKey
    if (bend) {
      const b = bend
      const extent = Math.round(b.arcExtent ?? 0)
      if (e.evt.button === 0) {
        // 松手后没动鼠标就点了一下：这时弧度还是 0，落定等于画一条直墙，
        // 十有八九还会和已有的墙撞上（409）。直接说清楚，别让人以为"点了没反应"。
        if (Math.abs(extent) < 1) {
          setError('弧度还是 0°：先移动鼠标把弧拉出来，再单击落定')
          return
        }
        setBend(null)
        void submitWall({ ...b, arcExtent: extent })
        return
      }
      setBend(null)
      return
    }
    const stage = stageRef.current
    if (!stage) return
    const raw = stage.getPointerPosition()
    if (!raw) return
    const p = toWorld(raw)

    // 中键或按住空格：拖画布，不画墙。
    if (e.evt.button === 1 || spaceDown) {
      panRef.current = { sx: raw.x, sy: raw.y, vx: viewport.x, vy: viewport.y }
      dimHint()
      return
    }

    // 运行控制模式下：左键空白处取消选中并直接拖动画布，绝不误画墙体。
    if (effectiveMode !== 'edit') {
      if (e.evt.button === 0) {
        setSelectedItemId(null)
        setSelectedId(null)
        setSelectedRoomHash(null)
        panRef.current = { sx: raw.x, sy: raw.y, vx: viewport.x, vy: viewport.y }
        dimHint()
      }
      return
    }
    if (cad.down(p, e.evt)) {
      pressRef.current = null
      return
    }
    if (e.evt.button === 2) {
      // 右键取消进行中的画线或拖动。
      setDraft(null)
      setEditing(null)
      setGuide({ kind: 'none' })
      return
    }

    // 定标模式下点击只落两个点，不画墙、不选中，第三个点重新开始。
    if (calibrating) {
      setCalibPoints((cur) => (cur.length >= 2 ? [p] : [...cur, p]))
      return
    }

    // 先看有没有按在选中墙的端点上——那是拖动改墙，不是画新墙。
    const grabbed = handleAt(p.x, p.y)
    if (grabbed) {
      pressRef.current = { x: p.x, y: p.y, wallId: null, roomHash: null }
      setEditing({ wallId: grabbed.wallId, end: grabbed.end, ax: grabbed.ax, ay: grabbed.ay, bx: grabbed.bx, by: grabbed.by })
      return
    }

    const wallId = wallAt(p.x, p.y)
    // 墙上的点击优先给墙；只有落在空地上才去找房间——否则永远选不中墙。
    const roomHash = wallId ? null : roomAt(p.x, p.y)
    pressRef.current = { x: p.x, y: p.y, wallId, roomHash }
    // 按在空白或墙上都算「离开物品」，否则点完物品再画墙，Delete 会删错东西。
    if (!e.evt.shiftKey) setSelectedItemId(null)

    const s = snap(p.x, p.y)
    setDraft({ ax: s.x, ay: s.y, bx: s.x, by: s.y })
    setGuide(s.guide)
  }

  function onMouseMove(e: Konva.KonvaEventObject<MouseEvent>) {
    const stage = stageRef.current
    if (!stage) return
    const raw = stage.getPointerPosition()
    if (!raw) return

    if (panRef.current) {
      const start = panRef.current
      setViewport((vp) => ({ ...vp, x: start.vx + (raw.x - start.sx), y: start.vy + (raw.y - start.sy) }))
      return
    }

    const p = toWorld(raw)
    if (cad.tool) { cad.move(p); return }
    if (editing) {
      const anchor = editing.end === 'a' ? { x: editing.bx, y: editing.by } : { x: editing.ax, y: editing.ay }
      // 拖动端点默认自由旋转，只在线段接近水平/垂直时轻轻吸一下（8px）。
      // `Shift` 在画墙和拖端点里都表示「不要吸附」——同一个修饰键必须是一个意思，
      // 否则用户按 Shift 想画斜的，却被锁成正交。
      const free = e.evt.shiftKey
      let sn = snap(p.x, p.y, {
        ignoreWallId: editing.wallId,
      })
      if (!free) {
        const tol = 8 / viewport.scale
        if (Math.abs(sn.y - anchor.y) <= tol) {
          sn = { ...sn, y: anchor.y }
        } else if (Math.abs(sn.x - anchor.x) <= tol) {
          sn = { ...sn, x: anchor.x }
        }
      }
      setEditing((cur) =>
        cur
          ? cur.end === 'a'
            ? { ...cur, ax: sn.x, ay: sn.y }
            : { ...cur, bx: sn.x, by: sn.y }
          : cur,
      )
      setGuide(sn.guide)
      return
    }
    if (bend) {
      const dx = bend.bx - bend.ax
      const dy = bend.by - bend.ay
      const chord = Math.hypot(dx, dy) || 1
      // 指针到弦的有向距离（沿左法线为正），矢高 → 圆心角：s = (L/2)·tan(θ/4)
      const sag = (-dy * (p.x - bend.ax) + dx * (p.y - bend.ay)) / chord
      const theta = (4 * Math.atan((2 * Math.abs(sag)) / chord) * 180) / Math.PI
      // 屏幕 y 向下为正，而正弧度向上凸出，所以向下拖取负号，手势才跟手。
      // 接近半圆时吸附到正 180°：s = (L/2)·tan(θ/4)，θ 由矢高反解，
      // 手抖一点就到不了 180，直接给个吸附更顺手。
      const raw = sag >= 0 ? -theta : theta
      const snapped = Math.abs(raw) >= 178 ? Math.sign(raw) * 180 : raw
      setBend({ ...bend, arcExtent: clamp(snapped, -180, 180) })
      return
    }
    if (!draft) {
      setHoverId(wallAt(p.x, p.y))
      return
    }
    const s = snap(p.x, p.y, {
      anchor: { x: draft.ax, y: draft.ay },
      // 画弧时弦要能斜着，预览就必须跟落点用同一套吸附，否则松手会突然跳一下。
      orthogonal: !e.evt.shiftKey && !arcMode && !e.evt.altKey && !e.evt.ctrlKey,
    })
    setDraft((d) => (d ? { ...d, bx: s.x, by: s.y } : d))
    setGuide(s.guide)
  }

  async function onMouseUp(e: Konva.KonvaEventObject<MouseEvent>) {
    const stage = stageRef.current
    if (panRef.current) {
      panRef.current = null
      return
    }
    if (!stage) return
    const raw = stage.getPointerPosition()
    const press = pressRef.current
    pressRef.current = null
    if (cad.tool) {
      if (raw) cad.up(toWorld(raw), e.evt)
      return
    }

    if (editing) {
      const cur = editing
      setEditing(null)
      setGuide({ kind: 'none' })
      if (Math.hypot(cur.bx - cur.ax, cur.by - cur.ay) < 1) return
      await submitEdit(cur)
      return
    }

    const d = draft
    setDraft(null)
    setGuide({ kind: 'none' })
    if (!raw || !press) return

    const p = toWorld(raw)
    const moved = Math.hypot(p.x - press.x, p.y - press.y) * viewport.scale

    // 几乎没动 = 点击：点中墙就选中，点空白就取消选中。
    if (moved < MIN_DRAG_PX) {
      if (e.evt.shiftKey && press.wallId) { cad.toggle(press.wallId, false); return }
      cad.clear()
      setSelectedItemId(null)
      setSelectedId(press.wallId)
      // 墙优先：有墙就选墙，没有再看落点有没有踩中房间。
      setSelectedRoomHash(press.wallId ? null : press.roomHash)
      return
    }
    cad.clear()
    setSelectedItemId(null)
    // 开始画墙就离开房间面板，否则属性面板会一直压着画布右边。
    setSelectedRoomHash(null)
    if (!d) {
      // 以前这里静默 return，用户只会看到"拖了半天没反应"。
      setError('没进入画墙状态：请从空白处按住鼠标拖动，而不是单击一下')
      return
    }

    // 终点要用松手那一刻的指针，不能用最后一次 mousemove 的位置：
    // 浏览器可能在松手前不再发 mousemove，那样墙会短一截、四个角对不上。
    // 必须带上 anchor，否则松手这一下会退化成「只吸附墙线、不做正交」，
    // 预览是直的、落库却是斜的。
    const arcWanted = arcMode || e.evt.altKey || e.evt.ctrlKey || arcKeyRef.current
    const end = snap(p.x, p.y, {
      anchor: { x: d.ax, y: d.ay },
      // 弦不强制正交：斜着的弦才画得出常见的弧（想正交按住 Shift）。
      orthogonal: !e.evt.shiftKey && !arcWanted,
    })
    const wall = { ax: d.ax, ay: d.ay, bx: end.x, by: end.y }
    if (Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) < MIN_DRAG_PX / viewport.scale) {
      setError(`拖得太短了：至少拖出 ${Math.round(MIN_DRAG_PX)} 像素再松手`)
      return
    }
    const wantsArc = arcWanted
    arcKeyRef.current = false
    if (wantsArc) {
      // 拉弧模式：墙先不落库，指针定弧度，再点一下才建。
      setBend({ ...wall, arcExtent: 0 })
      return
    }
    await submitWall(wall)
  }

  function onWheel(e: Konva.KonvaEventObject<WheelEvent>) {
    e.evt.preventDefault()
    const stage = stageRef.current
    const raw = stage?.getPointerPosition()
    if (!raw) return
    // 以指针为锚点缩放：缩放前后，指针下面的那个点不动。
    const before = toWorld(raw)
    const factor = e.evt.deltaY < 0 ? 1.1 : 1 / 1.1
    dimHint()
    const scale = clamp(viewport.scale * factor, ZOOM_MIN, ZOOM_MAX)
    setViewport({ scale, x: raw.x - before.x * scale, y: raw.y - before.y * scale })
  }

  async function submitWall(d: Draft) {
    if ([d.ax, d.ay, d.bx, d.by].some(v => !Number.isFinite(v) || v < 0 || v > 5000)) {
      setError('墙体超出 0–50 米绘图范围，请向画布内移动后重试')
      return
    }
    const seq = ++writeSeq.current
    setSaving(true)
    try {
      const before = new Set(plan.walls.map((w) => w.id))
      // 墙的身份是「端点对 + 弧度」：同端点的直墙与弧墙是两面墙，
      // 半圆阳台的弦墙（带门）和外面那段弧就靠这条共存。
      // 完全相同的墙由服务端按幂等处理，用 X-Wall-Existing 告诉我们。
      const { plan: next, existing } = await createWall({
        ax: d.ax,
        ay: d.ay,
        bx: d.bx,
        by: d.by,
        ...(d.arcExtent ? { arcExtent: d.arcExtent } : {}),
      })
      if (seq === writeSeq.current) {
        setPlan(next)
        if (existing) {
          const same = (x: number, y: number, px: number, py: number) => Math.abs(x - px) < 1 && Math.abs(y - py) < 1
          const hit = next.walls.find(
            (w) =>
              (same(w.ax, w.ay, d.ax, d.ay) && same(w.bx, w.by, d.bx, d.by)) ||
              (same(w.ax, w.ay, d.bx, d.by) && same(w.bx, w.by, d.ax, d.ay)),
          )
          if (hit) setSelectedId(hit.id)
          setError(
            d.arcExtent === undefined
              ? '这面墙已经存在：想改弧度就选中它改，或者用「画弧」再画一段弧墙'
              : '这个位置上已经有一模一样的弧墙了：想改弧度就选中它改',
          )
          return
        }
        setError(null)
        const created = next.walls.find((w) => !before.has(w.id))
        if (created) {
          focusLengthRef.current = true
          setSelectedId(created.id)
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '保存失败'
      setError(msg)
    } finally {
      setSaving(false)
    }
  }

  // 墙体的端点变化也会改变挂墙物品的坐标和朝向。
  async function refreshMountedItems(seq: number) {
    if (!items.some(item => item.wallId)) return
    const next = await listItems()
    if (seq === writeSeq.current) setItems(next)
  }

  async function submitEdit(cur: Edit) {
    const seq = ++writeSeq.current
    setSaving(true)
    try {
      const next = await updateWall(cur.wallId, { ax: cur.ax, ay: cur.ay, bx: cur.bx, by: cur.by })
      if (seq === writeSeq.current) {
        setPlan(next)
        setSelectedId(cur.wallId)
        const wall = next.walls.find(w => w.id === cur.wallId)
        if (wall) {
          setWallForm(newWallForm(wall))
          setWorkSeg({ ax: wall.ax, ay: wall.ay, bx: wall.bx, by: wall.by })
        }
        setError(null)
        await refreshMountedItems(seq)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  /** 改一个字段：先更新草稿字符串，再用纯函数换算，最后回填没在编辑的派生字段。 */
  function updateWallField(field: keyof WallForm, raw: string) {
    setWallForm((f) => (f ? { ...f, [field]: raw } : f))
    const n = Number(raw)
    if (!raw.trim() || !Number.isFinite(n) || !workSeg) return
    if (field === 'length' && (n <= 0 || n > 71)) return
    // 厚度与弧度不影响端点几何，只留在表单里等「应用」
    if (field === 'arc' || field === 'thickness') return

    let next = workSeg
    if (field === 'length') next = withLength(workSeg, n * 100)
    else if (field === 'angle') next = withAngle(workSeg, n % 360)
    else if (field === 'ax') next = withEndpoint(workSeg, 'a', n, workSeg.ay)
    else if (field === 'ay') next = withEndpoint(workSeg, 'a', workSeg.ax, n)
    else if (field === 'bx') next = withEndpoint(workSeg, 'b', n, workSeg.by)
    else if (field === 'by') next = withEndpoint(workSeg, 'b', workSeg.bx, n)

    setWorkSeg(next)
    const movedPoint = field === 'ax' || field === 'ay' || field === 'bx' || field === 'by'
    setWallForm((f) =>
      f
        ? {
            ...f,
            ...(field === 'length' ? {} : { length: (wallLength(next) / 100).toFixed(2) }),
            ...(field === 'angle' ? {} : { angle: wallAngle(next).toFixed(1) }),
            ...(movedPoint
              ? {}
              : { ax: String(tidy(next.ax)), ay: String(tidy(next.ay)), bx: String(tidy(next.bx)), by: String(tidy(next.by)) }),
          }
        : f,
    )
  }

  /** 把面板上的数字写回库里。校验与拖动走同一条 PATCH，规则只有一份。 */
  async function applyWallForm() {
    if (!selected || !workSeg || !wallForm) return
    if (Object.values(wallForm).some(v => !v.trim() || !Number.isFinite(Number(v)))) {
      setError('请填写有效的墙体数值，不能留空')
      return
    }
    if (Number(wallForm.length) < 0.01 || wallLength(workSeg) < 1) {
      setError('墙长不能小于 1 厘米')
      return
    }
    if (Number(wallForm.length) > 71 || Object.values(workSeg).some(v => !Number.isFinite(v) || tidy(v) < 0 || tidy(v) > 5000)) {
      setError('墙体端点必须在 0–5000 厘米之间')
      return
    }
    const thickness = Number(wallForm.thickness)
    if (thickness < 1 || thickness > 100) {
      setError('墙厚必须在 1–100 厘米之间')
      return
    }
    const arcExtent = Number(wallForm.arc)
    if (Math.abs(arcExtent) > 180) {
      setError('弧度必须在 −180° 到 180° 之间')
      return
    }
    const seq = ++writeSeq.current
    setSaving(true)
    try {
      const next = await updateWall(selected.id, {
        ax: tidy(workSeg.ax),
        ay: tidy(workSeg.ay),
        bx: tidy(workSeg.bx),
        by: tidy(workSeg.by),
        thickness,
        arcExtent,
      })
      if (seq === writeSeq.current) {
        setPlan(next)
        setError(null)
        const w = next.walls.find((x) => x.id === selected.id)
        if (w) {
          setWallForm(newWallForm(w))
          setWorkSeg({ ax: w.ax, ay: w.ay, bx: w.bx, by: w.by })
        }
        await refreshMountedItems(seq)
      }
    } catch (e) {
      const err = e as { status?: number; code?: string; message?: string }
      if (err.status === 404) setError('这面墙已经被删除了')
      else setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function executeRemoveWall(id: string) {
    const seq = ++writeSeq.current
    setSaving(true)
    try {
      await deleteWall(id)
    } catch (e) {
      // 404 说明库里本来就没有（双击、连按 Delete、别人先删了）：
      // 当作成功继续本地清理，否则会出现"库里没了、画布还在"。
      if (!(e instanceof ApiError && e.status === 404)) {
        const msg = e instanceof Error ? e.message : '删除失败'
        setError(msg)
        toast.error(msg)
        setSaving(false)
        return
      }
    }
    // 房间是后端每次读时重算的，本地只删一面墙的话 rooms/openWalls 会停在旧值：
    // 删掉矩形的一条边，房间填充还在、提示也不出现。所以删完重新取一次整份户型。
    if (seq === writeSeq.current) {
      try {
        const next = await getPlan()
        if (seq === writeSeq.current) {
          setPlan(next)
          setItems((current) => current.filter(item => item.wallId !== id))
          setSelectedId(null)
          setError(null)
          toast.success('已删除墙体')
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : '刷新户型失败')
      }
    }
    setSaving(false)
  }

  function syncBinding(id: string, binding: DeviceBinding) {
    setItems(current => current.map(row => row.id === id ? { ...row, attrs: { ...row.attrs, binding } } : row))
  }

  function selectionDeleteMessage() {
    const walls = new Set(cad.selected.wallIds)
    const selected = new Set(cad.selected.itemIds)
    const openings = plan.openings.filter(o => walls.has(o.wallId)).length
    const mounted = items.filter(it => it.wallId && walls.has(it.wallId) && !selected.has(it.id)).length
    const extra = [openings && `${openings} 个门窗`, mounted && `${mounted} 件挂墙物品`].filter(Boolean)
    return (extra.length ? `还将一并删除 ${extra.join('、')}。` : '') + '可以使用撤销恢复整组选区。'
  }

  async function removeWall(id: string) {
    // 开口与挂墙物品是级联删除的（issue #8 二选一里选了级联）：
    // 删之前用 AlertDialog 把数量说清楚，替代原生 window.confirm。
    const openingCount = plan.openings.filter((o) => o.wallId === id).length
    const itemCount = items.filter((it) => it.wallId === id).length
    if (openingCount + itemCount > 0) {
      const parts = [
        openingCount > 0 ? `${openingCount} 个门窗` : '',
        itemCount > 0 ? `${itemCount} 件挂墙物品` : '',
      ].filter(Boolean)
      setPendingWallDelete({
        id,
        message: `这面墙上还有 ${parts.join('、')}，删墙会把它们一起级联删除。确认继续吗？`,
      })
      return
    }
    await executeRemoveWall(id)
  }

  async function removeItem(id: string) {
    setSaving(true)
    try {
      await deleteItem(id)
      setItems((current) => current.filter((item) => item.id !== id))
      if (selectedItemId === id) setSelectedItemId(null)
      setError(null)
    } catch (e) {
      // 已经没了（别的标签页删的、双击 Delete）不该报错，本地跟着清掉即可。
      if (!(e instanceof ApiError && e.status === 404)) {
        setError(e instanceof Error ? e.message : '删除物品失败')
      } else {
        setItems((current) => current.filter((item) => item.id !== id))
        if (selectedItemId === id) setSelectedItemId(null)
      }
    } finally {
      setSaving(false)
    }
  }

  /** 在当前选中的墙上开一个门/窗；位置默认居中。 */
  async function addOpening(kind: 'door' | 'window') {
    if (!selected) return
    const length = wallLength(selected)
    const width = kind === 'door' ? 90 : 150
    if (Math.abs(selected.arcExtent) >= 0.5) {
      setError('弧墙不支持门窗，请选择直墙')
      return
    }
    if (length < width) {
      setError(`这面墙太短，${kind === 'door' ? '门' : '窗'}需要至少 ${width} 厘米`)
      return
    }
    const offset = Math.max(0, Math.round(length / 2 - width / 2))
    setSaving(true)
    try {
      setPlan(await createOpening({ wallId: selected.id, kind, offset, width }))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '开洞失败')
    } finally {
      setSaving(false)
    }
  }

  async function removeOpening(id: string) {
    setSaving(true)
    try {
      await deleteOpening(id)
      setPlan(await getPlan())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除开口失败')
    } finally {
      setSaving(false)
    }
  }

  async function updateItemFields(
    id: string,
    patch: {
      name?: string
      roomHash?: string
      x?: number
      y?: number
      rotation?: number
      wallId?: string
      wallOffset?: number
      attrs?: Record<string, unknown>
    },
  ) {
    const saved = await updateItem(id, patch)
    setItems((current) => current.map((item) => (item.id === saved.id ? saved : item)))
    setError(null)
  }

  function inferNamedRoom(px: number, py: number): string | undefined {
    const h = roomAt(px, py)
    if (!h) return undefined
    const rm = planRef.current.rooms.find((r) => r.hash === h)
    return rm?.name ? h : undefined
  }

  async function editItemProperties(id: string, patch: Parameters<typeof updateItemFields>[1]) {
    const item = items.find((candidate) => candidate.id === id)
    if (!item || user.role !== 'admin' || editBusy) throw new Error('当前不能保存物品，请等待同步后核对。')
    const placement = editedPlacement(item, patch, viewport.scale, planRef.current, items, typeByKey)
    if (!placement) return updateItemFields(id, patch)
    const { x, y, rotation, wallId, wallOffset } = placement
    await updateItemFields(id, {
      name: patch.name,
      roomHash: x !== item.x || y !== item.y ? inferNamedRoom(x, y) ?? '' : patch.roomHash,
      ...(wallId ? { wallId, wallOffset } : { x, y, rotation }),
    })
  }

  function selectFromList(id: string, keyboard?: boolean) {
    cad.clear()
    if (window.innerWidth < 1280) setLeftOpen(false)
    setRightTab('device')
    setRightOpen(true)
    setSelectedItemId(id)
    setSelectedId(null)
    setSelectedRoomHash(null)
    if (keyboard) requestAnimationFrame(() => document.getElementById('active-item-title')?.focus())
  }

  function movingPosition(item: Item, type: ItemType, e: Konva.KonvaEventObject<Event>) {
    return placementAt(type, e.target.position(), viewport.scale, Boolean((e.evt as MouseEvent).altKey),
      planRef.current, items, typeByKey, item)
  }

  async function onItemDragEnd(item: Item, e: Konva.KonvaEventObject<Event>) {
    setPreview(null)
    const node = e.target
    const type = typeByKey.get(item.typeKey)
    if (!type || saving || readIssue) {
      node.position(item)
      return
    }
    const { x, y, rotation, wallId, wallOffset, blocked } = movingPosition(item, type, e)
    if (blocked) {
      node.position(item)
      toast.warning(blocked)
      return
    }
    node.position({ x, y })
    if (x === item.x && y === item.y && rotation === item.rotation && wallId === item.wallId) return
    const roomHash = inferNamedRoom(x, y)
    setSaving(true)
    try {
      await updateItemFields(item.id, {
        ...(wallId ? { wallId, wallOffset } : { x, y, rotation }),
        ...(x !== item.x || y !== item.y ? { roomHash: roomHash ?? '' } : {}),
      })
    } catch (err) {
      node.position(item)
      setError(err instanceof Error ? err.message : '保存物品位置失败')
    } finally {
      setSaving(false)
    }
  }

  const [placing, setPlacing] = useState<ItemType>()
  const [preview, setPreview] = useState<DragPreview | null>(null)
  const clearPreview = useCallback(() => setPreview(null), [])

  function dropPoint(pointer: PointerEvent) {
    const stage = stageRef.current?.container()
    const { clientX, clientY } = pointer
    // 捕获期间事件目标始终是素材按钮，需单独判断指针是否真正落在画布上。
    if (!stage || !stage.contains(document.elementFromPoint(clientX, clientY))) return null
    const rect = stage.getBoundingClientRect()
    return toWorld({ x: clientX - rect.left, y: clientY - rect.top })
  }

  function dropPosition(type: ItemType, pointer: PointerEvent) {
    const world = dropPoint(pointer)
    return world && placementAt(type, world, viewport.scale, pointer.altKey, planRef.current, items, typeByKey)
  }

  function discoverMijia(pointer?: PointerEvent, request?: Parameters<NonNullable<Workspace['openMijiaBinding']>>[0]) {
    if (!allowMijia || editBusy || bindingItem || mijiaDiscovery) {
      request?.onFinish()
      return
    }
    const point = pointer ? dropPoint(pointer) : undefined
    if (point === null) return
    setWorkspaceMode('edit')
    setViewMode('2d')
    setMijiaDiscovery({ point, scope: scopeOf(user), current: capturePlanGuard(), request })
  }

  async function onDropType(typ: ItemType, pointer: PointerEvent) {
    if (saving || loading || readIssue) return
    const placement = dropPosition(typ, pointer)
    if (placement) await placeItem(placement, typ.name)
  }

  async function placeItem(placement: Placement, name: string) {
    if (effectiveMode !== 'edit' || editBusy) return false
    const { type: typ, x, y, rotation, wallId, wallOffset, blocked } = placement
    if (isMijiaType(typ) && user.mijiaAvailable === false) {
      setPlacing(undefined)
      discoverMijia()
      return false
    }
    if (blocked) {
      toast.warning('无法放置：' + blocked)
      return false
    }
    setSaving(true)
    try {
      const created = await createItem({
        typeKey: typ.key, name, x, y, rotation, wallId, wallOffset,
        roomHash: inferNamedRoom(x, y),
      })
      setItems((current) => [...current, created])
      setSelectedItemId(created.id)
      setSelectedId(null)
      setSelectedRoomHash(null)
      if (isMijiaType(typ)) setBindingItem(created)
      else if (isHomekitType(typ)) setHomekitBindingItem(created)
      setError(null)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : '布放失败')
      return false
    } finally {
      setSaving(false)
    }
  }

  async function onLogout() {
    try {
      await logout()
      onSignedOut()
    } catch {
      setError('退出失败，请稍后重试')
    }
  }

  // 工作区快捷键：[ 折叠左栏、] 折叠右栏、? 打开快捷键速查
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[role="alertdialog"], [role="dialog"]')) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.key === '[') {
        e.preventDefault()
        setLeftOpen((v) => !v)
      } else if (e.key === ']') {
        e.preventDefault()
        setRightOpen((v) => !v)
      } else if (e.key === '?') {
        e.preventDefault()
        setShowShortcuts((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 窄屏/分屏自适应：当窗口从宽屏缩小到 < 1280px 时自动折叠两侧抽屉，防止挤压画布
  useEffect(() => {
    let wasWide = window.innerWidth >= 1280
    const onResize = () => {
      const isWide = window.innerWidth >= 1280
      if (wasWide && !isWide) {
        setLeftOpen(false)
        setRightOpen(false)
      }
      wasWide = isWide
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 点选设备自动切到「设备详情」，取消选中自动回到「场景模式」
  useEffect(() => {
    if (selectedItemId) {
      setRightTab('device')
      setRightOpen(true)
      if (window.innerWidth < 1280) setLeftOpen(false)
    } else if (effectiveMode === 'control') {
      setRightTab('modes')
    }
  }, [selectedItemId, effectiveMode])

  const zoomBy = useCallback(
    (factor: number) => {
      setViewport((vp) => {
        const nextScale = clamp(vp.scale * factor, ZOOM_MIN, ZOOM_MAX)
        const cx = size.width / 2
        const cy = size.height / 2
        const worldX = (cx - vp.x) / vp.scale
        const worldY = (cy - vp.y) / vp.scale
        return {
          scale: nextScale,
          x: cx - worldX * nextScale,
          y: cy - worldY * nextScale,
        }
      })
    },
    [size.width, size.height],
  )

  // 网格按视口算：只画看得见的那一段，缩小时把步长翻倍，避免几千条线。
  const gridLines = useMemo(() => {
    const step = viewport.scale < 0.6 ? GRID_CM * 5 : GRID_CM
    const x0 = -viewport.x / viewport.scale
    const y0 = -viewport.y / viewport.scale
    const x1 = x0 + size.width / viewport.scale
    const y1 = y0 + size.height / viewport.scale
    const lines = []
    const startX = Math.floor(x0 / step) * step
    const startY = Math.floor(y0 / step) * step
    for (let x = startX; x <= x1; x += step) {
      lines.push(
        <Line key={`v${x}`} points={[x, y0, x, y1]} stroke={canvasTheme.grid} strokeWidth={1 / viewport.scale} />,
      )
    }
    for (let y = startY; y <= y1; y += step) {
      lines.push(
        <Line key={`h${y}`} points={[x0, y, x1, y]} stroke={canvasTheme.grid} strokeWidth={1 / viewport.scale} />,
      )
    }
    return lines
  }, [size.height, size.width, viewport, canvasTheme.grid])

  // 拖动中的那面墙按编辑后的坐标画，其余原样——这份派生数据同时喂给渲染与手柄。
  const renderWalls = editing
    ? drawing.walls.map((w) =>
        w.id === editing.wallId ? { ...w, ax: editing.ax, ay: editing.ay, bx: editing.bx, by: editing.by } : w,
      )
    : drawing.walls

  const selected = plan.walls.find((w) => w.id === selectedId) ?? null

  useEffect(() => {
    if (!selected) {
      setWallForm(null)
      setWorkSeg(null)
      return
    }
    setWallForm(newWallForm(selected))
    setWorkSeg({ ax: selected.ax, ay: selected.ay, bx: selected.bx, by: selected.by })
    if (focusLengthRef.current) {
      focusLengthRef.current = false
      requestAnimationFrame(() => {
        lengthRef.current?.focus()
        lengthRef.current?.select()
      })
    }
    // 只在"选中了哪面墙"变化时重置；拖动同一面墙不该把用户正在输入的数字冲掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  const handles = editing
    ? [
        { x: editing.ax, y: editing.ay },
        { x: editing.bx, y: editing.by },
      ]
    : selected
      ? [
          { x: selected.ax, y: selected.ay },
          { x: selected.bx, y: selected.by },
        ]
      : []
  const labelSize = 12 / viewport.scale
  const wallOpenings = selected ? plan.openings.filter((o) => o.wallId === selected.id) : []
  const wallsById = useMemo(() => new Map(drawing.walls.map((w) => [w.id, w])), [drawing.walls])

  // 有墙但推不出房间时的提示文案：空户型和"画了墙但没围上"要说不同的话，
  // 否则用户画了三面墙回到刷新，会以为房间功能坏了。
  const hint =
    plan.walls.length === 0
      ? '空地。按住并拖动画下第一面墙；滚轮缩放，空格或中键拖动画布。'
      : plan.rooms.length === 0
        ? `还没围成闭合区域：${plan.openWalls} 面墙没有形成闭环`
        : plan.openWalls > 0
          ? `已识别 ${plan.rooms.length} 个房间；另有 ${plan.openWalls} 面墙没围上`
          : null

  /** 面板里的一个数字输入。 */
  const wallField = (label: string, value: string, onChange: (v: string) => void) => (
    <label className="flex flex-col gap-0.5">
      <span style={{ color: 'var(--color-muted)' }}>{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode="decimal"
        className="w-full rounded px-1 py-0.5 text-xs"
        style={{ border: '1px solid var(--color-border)', background: 'var(--color-bg)' }}
      />
    </label>
  )

  const deviceCount = useMemo(() => visibleItems.filter((it) => it.kind === 'device').length, [visibleItems])
  const wallpaperUrl = useThemeStore((s) => s.wallpaperUrl)
  const wallpaperOpacity = useThemeStore((s) => s.overrides.wallpaperOpacity ?? 0.25)

  return (
    <AgentProvider
      enabled={agentEnabled}
      selectedWall={selectedId}
      selectedRoom={selectedRoomHash}
      selectedWalls={cad.selected.wallIds}
      selectedItems={cad.selected.itemIds}
      items={items}
      selected={selectedItem}
      canEdit={!editBusy && user.role === 'admin'}
      openMijiaBinding={allowMijia ? (request) => discoverMijia(undefined, request) : undefined}
      inspect={(id) => { setWorkspaceMode('edit'); selectFromList(id) }}
      openSchedules={() => {
        setRightTab('modes')
        setRightOpen(true)
        if (window.innerWidth < 1280) setLeftOpen(false)
      }}
      canUndo={!!history.agentUndo}
      undoAgent={async () => !!(await restore('undo', true))}
      user={user}
      plan={plan}
      types={types}
      version={plan.version}
      canDraw={!saving && !loading && !underlayBusy && !readIssue && !plan.walls.length && !plan.staleRooms.length && !items.length}
      captureCanvas={viewMode==='2d'?()=>{
        const stage=stageRef.current
        if (!stage || !stage.width() || !stage.height())return undefined
        // Remove empty editor margins on tall screens without revealing any
        // off-screen parts of a zoomed floor plan or cropping the visible underlay.
        let x=0,y=0,width=stage.width(),height=stage.height()
        if (drawing.corners.length && !plan.underlay?.visible) {
          const points=drawing.corners.map(({x,y})=>({x,y}))
          for(const w of drawing.walls) if(Math.abs(w.arcExtent)>=0.5) {
            points.push(...arcPoints({x:w.ax,y:w.ay},{x:w.bx,y:w.by},w.arcExtent))
          }
          for (const item of items) {
            const type = typeByKey.get(item.typeKey)
            const r=Math.hypot(type?.defaultWidth??60,type?.defaultDepth??60)/2
            points.push({x:item.x-r,y:item.y-r},{x:item.x+r,y:item.y+r})
          }
          const b=bounds(points)
          const left=Math.max(0,Math.floor(viewport.x+b.left*viewport.scale-24))
          const top=Math.max(0,Math.floor(viewport.y+b.top*viewport.scale-24))
          const right=Math.min(width,Math.ceil(viewport.x+b.right*viewport.scale+24))
          const bottom=Math.min(height,Math.ceil(viewport.y+b.bottom*viewport.scale+24))
          if(right-left>32&&bottom-top>32){x=left;y=top;width=right-left;height=bottom-top}
        }
        return stage.toCanvas({x,y,width,height,pixelRatio:Math.min(3,960/Math.max(width,height))})
      }:undefined}
      onApplied={async (_uncertain = false, moved=false, focusId) => {
        setWorkspaceMode('edit')
        setViewMode('2d')
        cad.clear()
        setSelectedId(null)
        setSelectedRoomHash(null)
        if(focusId) setSelectedItemId(focusId)
        else if (!moved) setSelectedItemId(null)
        if (!focusId && !moved) fittedRef.current = false
        if (!(await load())) throw Error('请刷新页面核对户型，勿重复提交。')
        if (focusId) setRevealId(focusId)
      }}
    >
    <div className="relative flex h-dvh flex-col overflow-hidden bg-bg-app text-text-primary">
      {wallpaperUrl ? (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-0 bg-cover bg-center"
          style={{
            backgroundImage: `url(${wallpaperUrl})`,
            opacity: wallpaperOpacity,
          }}
        />
      ) : null}
      <AppHeader
        user={user}
        familyTools={<FamilyCenter user={user} items={items} types={types} onCreated={() => setModeRevision((v) => v + 1)} />}
        mode={effectiveMode}
        onModeChange={(next) => {
          setWorkspaceMode(next)
          if (next === 'edit') {
            setViewMode('2d')
          } else {
            setSelectedId(null)
            setSelectedRoomHash(null)
            setArcMode(false)
            setShowUnderlay(false)
          }
        }}
        liveConnected={liveConnected && !readIssue}
        loading={loading}
        roomCount={drawing.rooms.length}
        deviceCount={deviceCount}
        leftOpen={leftOpen}
        rightOpen={rightOpen}
        onToggleLeft={() => {
          if (window.innerWidth < 1280) setRightOpen(false)
          setLeftOpen(v => !v)
        }}
        onToggleRight={() => {
          if (window.innerWidth < 1280) setLeftOpen(false)
          setRightOpen(v => !v)
        }}
        onOpenMembers={() => setShowMembers(true)}
        onOpenTypes={() => setShowTypes(true)}
        onOpenLogs={() => setShowLogs(true)}
        onOpenImportExport={() => setShowImportExport(true)}
        onOpenShortcuts={() => setShowShortcuts(true)}
        onLogout={() => void onLogout()}
        onUserUpdated={onUserUpdated}
      />

      <AlertDialog open={cad.confirmDelete} onOpenChange={cad.setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{selectedItem ? '删除「' + selectedItem.name + '」？' : '删除选中的 ' + cad.count + ' 个对象？'}</AlertDialogTitle>
            <AlertDialogDescription>{cad.confirmDelete && selectionDeleteMessage()}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void cad.apply('delete', { x: 0, y: 0 })}>确认删除选区</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复到打开本页时的户型？</AlertDialogTitle>
            <AlertDialogDescription>
              恢复墙体、门窗、房间、底图及物品布置。不会向设备下发指令。重置后可撤销这次操作。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void restore('reset')}>确认重置</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {(readIssue || error || textureError) && (
        <div
          className="flex items-center justify-between gap-2 border-b border-status-danger/25 bg-status-danger-soft px-4 py-1.5 text-xs text-status-danger"
          role="alert"
        >
          <span className="flex-1">{readIssue || error || '部分贴图未加载，已用基础色显示。'}</span>
          <button type="button" className="cursor-pointer underline" disabled={saving} onClick={() => {
            setImageRetry((v) => v + 1)
            void load()
          }}>重新读取</button>
          <button type="button" hidden={!!readIssue || textureError} onClick={() => setError(null)} className="cursor-pointer underline">
            忽略
          </button>
        </div>
      )}

      {effectiveMode === 'edit' && plan.staleRooms.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-status-warning/25 bg-status-warning-soft px-4 py-1.5 text-xs text-status-warning"
          role="status"
        >
          <span>
            户型改过之后，这些房间名已经对不上原来的房间：
            {plan.staleRooms.map((stale) => `「${stale.name}」`).join('、')}
          </span>
          <button
            type="button"
            className="cursor-pointer rounded border border-status-warning/40 px-2 py-0.5 font-medium hover:bg-status-warning/10"
            onClick={() => void forgetAllStaleRooms()}
          >
            全部清理
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {leftOpen ? (
          <aside className="absolute inset-y-0 left-0 z-30 w-[min(21rem,100%)] shrink-0 xl:w-60 border-r border-border-default bg-bg-surface shadow-[var(--shadow-lg)] xl:static xl:shadow-none">
            {effectiveMode === 'control' ? (
              <RoomDeviceList
                user={user}
                items={items}
                types={types}
                rooms={plan.rooms}
                loading={loading}
                isAdmin={user.role === 'admin'}
                selectedItemId={selectedItemId}
                onSelectItem={selectFromList}
                onSwitchToEdit={user.role === 'admin' ? () => setWorkspaceMode('edit') : undefined}
              />
            ) : (
              <ItemSidebar
                theme={canvasTheme}
                onPreview={(type, pointer) => {
                  const position = dropPosition(type, pointer)
                  setPreview(position)
                  return position !== null
                }}
                onCancelDrag={clearPreview}
                onDropType={onDropType}
                onPlace={(type) => {
                  if (editBusy) return
                  if (isMijiaType(type) && user.mijiaAvailable === false) discoverMijia()
                  else setPlacing(type)
                }}
                onDiscoverMijia={allowMijia && !editBusy ? discoverMijia : undefined}
                types={types}
                items={items}
                rooms={plan.rooms}
                filters={filters}
                selectedItemId={selectedItemId}
                onFiltersChange={(patch) => setFilters((current) => ({ ...current, ...patch }))}
                onSelectItem={selectFromList}
              />
            )}
          </aside>
        ) : null}

        <main
          ref={hostRef}
          data-agent-canvas="editor"
          className={`relative min-w-0 flex-1 overflow-hidden ${wallpaperUrl ? 'bg-transparent' : 'bg-bg-canvas'}`}
        >
        {effectiveMode === 'edit' && selectedRoom && (
          <RoomPanel
            room={selectedRoom}
            onClose={() => setSelectedRoomHash(null)}
            onSave={(name, kind) => void saveRoomName(selectedRoom.hash, name, kind)}
            onClear={() => void forgetRoomName(selectedRoom.hash)}
          />
        )}
        {effectiveMode === 'edit' && selected && wallForm && (
          <div
            className="absolute right-3 top-14 z-10 max-h-[calc(100%-170px)] w-56 overflow-y-auto rounded p-3 text-xs"
            style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              boxShadow: '0 6px 20px rgba(0, 0, 0, 0.08)',
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-semibold">墙属性（{formatLength(selected)}）</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void removeWall(selected.id)}
                  disabled={saving}
                  className="cursor-pointer text-status-danger hover:underline"
                >
                  删除
                </button>
                <button type="button" onClick={() => setSelectedId(null)} className="cursor-pointer text-text-muted hover:text-text-primary">
                  关闭
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-0.5">
                <span style={{ color: 'var(--color-muted)' }}>长度（米）</span>
                <input
                  ref={lengthRef}
                  value={wallForm.length}
                  onChange={(e) => updateWallField('length', e.target.value)}
                  inputMode="decimal"
                  className="w-full rounded px-1 py-0.5 text-xs"
                  style={{ border: '1px solid var(--color-border)', background: 'var(--color-bg)' }}
                />
              </label>
              {wallField('角度（°）', wallForm.angle, (v) => updateWallField('angle', v))}
              {wallField('厚度（厘米）', wallForm.thickness, (v) => updateWallField('thickness', v))}
              {wallField('弧度（度）', wallForm.arc, (v) => updateWallField('arc', v))}
              {wallField('起点 X', wallForm.ax, (v) => updateWallField('ax', v))}
              {wallField('起点 Y', wallForm.ay, (v) => updateWallField('ay', v))}
              {wallField('终点 X', wallForm.bx, (v) => updateWallField('bx', v))}
              {wallField('终点 Y', wallForm.by, (v) => updateWallField('by', v))}
            </div>
            <p className="mt-2 leading-4" style={{ color: 'var(--color-muted)' }}>
              改长度保持方向，改角度保持长度；坐标单位厘米。按 Esc 关闭画布操作。
            </p>
            <button
              onClick={() => void applyWallForm()}
              disabled={saving}
              className="mt-2 w-full rounded py-1 text-xs"
              style={{
                background: 'var(--color-primary)',
                color: '#fff',
                opacity: saving ? 0.6 : 1,
              }}
            >
              {saving ? '保存中…' : '应用'}
            </button>

            <div className="mt-3 pt-2" style={{ borderTop: '1px solid var(--color-border)' }}>
              <div className="mb-1 flex items-center justify-between">
                <span className="font-semibold">门窗</span>
                <span className="flex gap-1">
                  <button
                    onClick={() => void addOpening('door')}
                    disabled={saving}
                    className="rounded px-1.5 py-0.5"
                    style={{ border: '1px solid var(--color-border)' }}
                  >
                    + 门
                  </button>
                  <button
                    onClick={() => void addOpening('window')}
                    disabled={saving}
                    className="rounded px-1.5 py-0.5"
                    style={{ border: '1px solid var(--color-border)' }}
                  >
                    + 窗
                  </button>
                </span>
              </div>
              {wallOpenings.length === 0 ? (
                <p style={{ color: 'var(--color-muted)' }}>这面墙还没有开口。门宽 90、窗宽 150 厘米。</p>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {wallOpenings.map((opening) => (
                    <li key={opening.id} className="flex items-center justify-between gap-2">
                      <span>
                        {opening.kind === 'door' ? '门' : '窗'} · 偏移 {Math.round(opening.offset)} · 宽{' '}
                        {Math.round(opening.width)}
                      </span>
                      <button
                        onClick={() => void removeOpening(opening.id)}
                        disabled={saving}
                        style={{ color: 'var(--color-danger)' }}
                      >
                        删
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {/* 提示放左上角：仅在 2D 视图显示，避免与 3D 顶部视角控制浮条重叠 */}
        {viewMode === '2d' && effectiveMode === 'edit' && !showUnderlay && (
          <PlanToolBar cad={cad} width={size.width} busy={editBusy} />
        )}
        {viewMode === '2d' && effectiveMode === 'control' ? (
          <div
            className="surface-glass pointer-events-none absolute left-3 top-2.5 rounded-full border px-3 py-1 text-[11px] text-text-muted transition-opacity duration-300"
            style={{ opacity: hintDimmed ? 0.35 : 0.92 }}
          >
            点击设备操控 · 空格/中键平移 · 滚轮缩放 · 按 ? 查看快捷键
          </div>
        ) : null}
        {effectiveMode === 'edit' && showUnderlay ? (
          <UnderlayPanel
            underlay={plan.underlay}
            isAdmin={user.role === 'admin'}
            busy={underlayBusy}
            onUpload={(file) => void saveUnderlay(file)}
            onClear={() => void dropUnderlay()}
            onClose={() => setShowUnderlay(false)}
            calibrating={calibrating}
            calibCount={calibPoints.length}
            calibMeasureCm={calibMeasureCm}
            onStartCalibration={startCalibration}
            onCancelCalibration={cancelCalibration}
            onCalibrate={(lengthCm) => void applyCalibration(lengthCm)}
            onPatch={(patch) => void patchUnderlay(patch)}
            onSample={(sample) => void loadSample(sample)}
          />
        ) : null}
        {viewMode === '3d' ? (
          <Suspense
            fallback={
              <div className="flex h-full w-full items-center justify-center gap-2 text-xs text-text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                <span>正在加载 3D 立体场景与开源模型…</span>
              </div>
            }
          >
            <Canvas3D
              images={floorTextures}
              plan={plan}
              items={items}
              types={types}
              selectedItemId={selectedItemId}
              nowMs={nowMs}
              onSelectItem={(id) => {
                setSelectedItemId(id)
                setSelectedId(null)
                setSelectedRoomHash(null)
                if (id) {
                  setRightOpen(true)
                  setRightTab('device')
                }
              }}
              onFallbackTo2D={() => setViewMode('2d')}
            />
          </Suspense>
        ) : (
        <Stage
          ref={stageRef}
          width={size.width}
          height={size.height}
          x={viewport.x}
          y={viewport.y}
          scaleX={viewport.scale}
          scaleY={viewport.scale}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={(e) => void onMouseUp(e)}
          onWheel={onWheel}
          onContextMenu={(e) => {
            e.evt.preventDefault()
            setDraft(null)
            setGuide({ kind: 'none' })
          }}
          style={{
            cursor: panRef.current
              ? 'grabbing'
              : spaceDown || effectiveMode !== 'edit'
                ? 'grab'
                : 'crosshair',
          }}
        >
          <Layer listening={false}>
            {gridLines}

            {/* 房间画在墙下面：支持 CC0 无缝贴图或简洁蓝图填充，墙压在上面边界才清楚 */}
            <Group>
            {drawing.rooms.map((room) => {
              const texSpec = resolveRoomTextureSpec(room.kind)
              return (
                <RoomShape
                  key={room.hash}
                  room={room}
                  selected={room.hash === selectedRoomHash}
                  theme={canvasTheme}
                  textureImage={showTextures ? floorTextures[texSpec.key] : undefined}
                  textureScale={texSpec.patternScale2D}
                />
              )
            })}

            {/* 房间填充在底图下面、底图在墙下面：底图不压色，墙压在最上面才看得清边界 */}
            </Group>
            {underlayTransform && underlayImage && plan.underlay?.visible ? (
              <KonvaImage
                image={underlayImage}
                x={imageCenter(underlayTransform).x}
                y={imageCenter(underlayTransform).y}
                offsetX={imageRect(underlayTransform).w / 2}
                offsetY={imageRect(underlayTransform).h / 2}
                width={imageRect(underlayTransform).w}
                height={imageRect(underlayTransform).h}
                rotation={plan.underlay.rotationDeg}
                opacity={plan.underlay.opacity}
              />
            ) : null}
          </Layer>

          {showDims ? (
            <Layer listening={!cad.tool}>
              {dimRuns.map((run) => (
                <RunDimension
                  key={`dim-${run.wallIds.join('-')}`}
                  run={run}
                  center={center}
                  scale={viewport.scale}
                  thickness={Math.max(...run.wallIds.map((id) => wallsById.get(id)?.thickness ?? 10))}
                  extra={protrusionOf(run)}
                  onPick={
                    run.wallIds.length === 1
                      ? () => {
                          setSelectedId(run.wallIds[0])
                          setSelectedItemId(null)
                          setSelectedRoomHash(null)
                        }
                      : undefined
                  }
                />
              ))}
              {/* 第二排：轴线尺寸。它读的是开间/进深，所以内隔墙也参与。 */}
              {dimRuns.map((run, i) => {
                const min = run.horizontal
                  ? Math.min(run.a.x, run.b.x)
                  : Math.min(run.a.y, run.b.y)
                const max = run.horizontal
                  ? Math.max(run.a.x, run.b.x)
                  : Math.max(run.a.y, run.b.y)
                const segments = axisSegments(
                  plan.walls.map((w) => ({ id: w.id, ax: w.ax, ay: w.ay, bx: w.bx, by: w.by })),
                  run.horizontal,
                  min,
                  max,
                )
                if (segments.length < 2) return null
                return (
                  <AxisChain
                    key={`axis-${i}`}
                    run={run}
                    center={center}
                    scale={viewport.scale}
                    thickness={Math.max(
                      ...run.wallIds.map((id) => wallsById.get(id)?.thickness ?? 10),
                    )}
                    extra={protrusionOf(run)}
                    segments={segments}
                  />
                )
              })}
              {/* 弧墙标半径：半圆阳台这种轮廓看半径最直观（GB/T 50001—2017 §11.4.1）。 */}
              {plan.walls
                .filter((w) => Math.abs(w.arcExtent) >= 0.5)
                .map((w) => (
                  <RadiusDim key={`radius-${w.id}`} wall={w} scale={viewport.scale} bounds={planBounds} />
                ))}
            </Layer>
          ) : null}

          <Layer listening={!cad.tool}>
            {renderWalls.map((w) => (
              <WallLine
                key={`line-${w.id}`}
                wall={w}
                quad={wallQuads.get(w.id)}
                selected={cad.selected.wallIds.includes(w.id)}
                hovered={w.id === hoverId}
                scale={viewport.scale}
                theme={canvasTheme}
              />
            ))}
            {renderWalls
              .filter((w) => !showDims || w.id === selectedId || w.id === hoverId)
              .map((w) => (
              <WallLabel
                key={`label-${w.id}`}
                wall={w}
                selected={cad.selected.wallIds.includes(w.id)}
                hovered={w.id === hoverId}
                scale={viewport.scale}
                labelSize={labelSize}
                centerX={center.x}
                centerY={center.y}
                onPick={(id) => {
                  setSelectedId(id)
                  setSelectedItemId(null)
                  setSelectedRoomHash(null)
                }}
                onHover={setHoverId}
              />
            ))}
            {handles.map((h, i) => (
              <Circle
                key={`handle-${i}`}
                x={h.x}
                y={h.y}
                radius={6 / viewport.scale}
                fill="#ffffff"
                stroke="#4f6bed"
                strokeWidth={2 / viewport.scale}
              />
            ))}
            {bend && (
              <>
                {/* 拉弧预览：跟手改弧度，点一下才落库 */}
                <Line
                  points={arcPoints(
                    { x: bend.ax, y: bend.ay },
                    { x: bend.bx, y: bend.by },
                    bend.arcExtent ?? 0,
                  ).flatMap((p) => [p.x, p.y])}
                  stroke="#4f6bed"
                  strokeWidth={Math.max(10, 4)}
                  lineCap="butt"
                  lineJoin="round"
                  opacity={0.5}
                  listening={false}
                />
                <Text
                  x={(bend.ax + bend.bx) / 2 + 8 / viewport.scale}
                  y={(bend.ay + bend.by) / 2 - 16 / viewport.scale}
                  text={
                    Math.abs(bend.arcExtent ?? 0) < 1
                      ? '移动鼠标定弧度 · 单击落定（Esc 取消）'
                      : `弧度 ${Math.round(bend.arcExtent ?? 0)}° · 单击落定（Esc 取消）`
                  }
                  fontSize={11 / viewport.scale}
                  fill="#3a3a4d"
                  listening={false}
                />
              </>
            )}

            {draft && (
              <>
                {/* 吸附参考线：贴到哪面墙上就把它整条描出来 */}
                {guide.kind === 'segment' && (
                  <Line
                    points={[
                      guide.wall.ax,
                      guide.wall.ay,
                      guide.wall.bx,
                      guide.wall.by,
                    ]}
                    stroke="#4f6bed"
                    strokeWidth={3 / viewport.scale}
                    dash={[6 / viewport.scale, 4 / viewport.scale]}
                    opacity={0.5}
                    listening={false}
                  />
                )}
                <Line
                  points={[draft.ax, draft.ay, draft.bx, draft.by]}
                  stroke="#4f6bed"
                  strokeWidth={arcMode ? 6 : 10}
                  opacity={arcMode ? 0.55 : 0.4}
                  // 画弧模式下这条只是"弦"，画成虚线，免得看起来像在画直墙。
                  dash={arcMode ? [10 / viewport.scale, 6 / viewport.scale] : undefined}
                  lineCap="round"
                  listening={false}
                />
                <Text
                  x={(draft.ax + draft.bx) / 2 + 8 / viewport.scale}
                  y={(draft.ay + draft.by) / 2 - 8 / viewport.scale}
                  text={
                    arcMode
                      ? `${formatCm(Math.hypot(draft.bx - draft.ax, draft.by - draft.ay))} · 松手后移动鼠标定弧度`
                      : formatCm(Math.hypot(draft.bx - draft.ax, draft.by - draft.ay))
                  }
                  fontSize={labelSize}
                  fill="#4f6bed"
                  listening={false}
                />
              </>
            )}

            {/* 门窗画在墙上方：白色块盖住墙线，看起来才像"洞"。
                位置由「墙 + 沿墙偏移」算出来，和物品的挂墙逻辑共用 clampWallOffset。 */}
            <Group listening={!bend}>
              {drawing.openings.map((opening) => {
                const wall = wallsById.get(opening.wallId)
                if (!wall) return null
                return (
                  <OpeningShape
                    key={opening.id}
                    opening={opening}
                    wall={wall}
                    scale={viewport.scale}
                    swing={swingSide(opening, wall, (x, y) => drawing.rooms.some(r=>pointInPolygon({x,y},r.ring)))}
                    theme={canvasTheme}
                    onPick={() => {
                      setSelectedId(wall.id)
                      setSelectedItemId(null)
                      setSelectedRoomHash(null)
                    }}
                  />
                )
              })}
            </Group>

            {/* 房间标注位于物品下方，防止面积文字盖住设备操作目标 */}
            {drawing.rooms.map((room) => (
              <RoomLabel
                key={`room-label-${room.hash}`}
                obstacles={labelObstacles}
                room={room}
                scale={viewport.scale}
                selected={room.hash === selectedRoomHash}
              />
            ))}
          </Layer>

          {/* 物品层在墙之上：家具要压在墙线上，但顺序反过来就点不到被盖住的墙了。
              选中用几何命中（wallAt/handleAt），不依赖 Konva 的 hit graph。 */}
          <Layer listening={!bend && !cad.tool && !spaceDown && !calibrating}>
            {renderedItems.map((item) => {
              const typ = typeByKey.get(item.typeKey)
              const vals =
                item.kind === 'device' && deviceReady(item, typ)
                  ? liveValuesFor(liveStates, item.id, typ, nowMs)
                  : {}
              const isOn = vals.power === true || vals.on === true
              const summary = stampedSummary(typ, vals, (key) => liveStates[item.id + ':' + key]?.ts, nowMs)
              const opacity =
                item.id === selectedItemId || (effectiveMode === 'edit' && item.kind === 'furniture')
                  ? 1
                  : overlapsAny(item, items, typeByKey)
                    ? item.id === topNonSelectedId
                      ? 0.92
                      : 0.55
                    : 1
              return (
                <ItemShape
                  key={item.id}
                  item={item}
                  type={typ}
                  selected={cad.selected.itemIds.includes(item.id)}
                  draggable={effectiveMode === 'edit' && !editBusy}
                  isOn={isOn}
                  liveValues={vals}
                  theme={canvasTheme}
                  scale={viewport.scale}
                  label={labels.get(item.id)}
                  summary={item.kind !== 'device' ? '' : isMijiaSensor(item.typeKey) ? '米家 · 未接入实时读数' : !deviceReady(item, typ) ? '未接入' :
                    (liveConnected ? '' : '缓存 · ') + summary.label}
                  updated={item.kind === 'device' ? summary.time : ''}
                  opacity={opacity}
                  onSelect={(shift) => {
                    if (shift && effectiveMode === 'edit') { cad.toggle(item.id, true); return }
                    cad.clear()
                    setSelectedItemId(item.id)
                    setSelectedId(null)
                    setSelectedRoomHash(null)
                  }}
                  moving={preview?.moving?.id === item.id}
                  onDragMove={e => {
                    if (typ) setPreview({ ...movingPosition(item, typ, e), moving: item })
                  }}
                  onDragEnd={(e) => void onItemDragEnd(item, e)}
                />
              )
            })}
          </Layer>

          <Layer listening={false}>
            {/* 端点小圆点只在「正在画墙」或「悬停/选中某面墙」时出现：
                墙现在是实心的，常显的圆点会变成一个个关节疙瘩，糊住转角。 */}
            {liveCorners
              .filter((c) => {
                if (draft) return true
                const w = wallsById.get(selectedId ?? hoverId ?? '')
                return w ? w.aId === c.id || w.bId === c.id : false
              })
              .map((c) => (
                <Circle key={c.id} x={c.x} y={c.y} radius={3 / viewport.scale} fill="#8b8b9e" />
              ))}
            {guide.kind === 'point' && (
              <Circle
                x={guide.x}
                y={guide.y}
                radius={6 / viewport.scale}
                stroke="#4f6bed"
                strokeWidth={2 / viewport.scale}
              />
            )}
          </Layer>
          {(cad.tool || cad.flashing) && <Layer listening={false}>
            {cad.tool && <SelectionOverlay cad={cad} scale={viewport.scale} types={typeByKey} theme={canvasTheme} />}
            {cad.flashing && <WallBeacon walls={plan.walls} open={cad.problems} scale={viewport.scale} />}
          </Layer>}
        </Stage>
        )}

        {cad.flashing && effectiveMode === 'edit' && viewMode === '2d' && (
          <WallMarkers walls={plan.walls} open={cad.problems} viewport={viewport} size={size}
            onPick={id => {
              cad.clear()
              setSelectedItemId(null)
              setSelectedRoomHash(null)
              setSelectedId(id)
            }} />
        )}

        {preview && effectiveMode === 'edit' && (
          <PlacementPreview placement={preview} theme={canvasTheme} viewport={viewport} size={size} />
        )}

        {!loading && !cad.tool && viewMode === '2d' && (arcMode || arcKeyHeld || bend) && (
          <div
            className="pointer-events-none absolute left-1/2 top-24 -translate-x-1/2 rounded px-3 py-1.5 text-xs"
            style={{ color: '#1f4fa8', background: 'rgba(255,255,255,0.92)', border: '1px solid #cfd8ea', borderRadius: 8 }}
          >
            {bend
              ? '移动鼠标定弧度 → 单击落定（Esc 取消）'
              : arcMode
                ? '画弧模式：拖出一段弦 → 松手 → 移动鼠标定弧度 → 单击落定（再点「画弧」退出）'
                : `${arcModifier} 已按住：拖出一段弦 → 松手 → 移动鼠标定弧度 → 单击落定`}
          </div>
        )}

        {!loading && hint && viewMode === '2d' && !cad.tool && !showUnderlay && (
          <button type="button" disabled={!cad.problems.size} onClick={locateOpenWalls}
            aria-pressed={cad.flashing} title={cad.problems.size ? '点击闪烁标红未围合墙，红圈提示断点' : undefined}
            className="absolute left-3 top-[52px] max-w-[calc(100%-24px)] rounded-lg border border-amber-300 bg-amber-50/95 px-2.5 py-1.5 text-left text-xs text-amber-900 shadow-sm enabled:cursor-pointer enabled:hover:bg-amber-100 aria-pressed:border-red-400 aria-pressed:text-red-700">
            {hint}{cad.problems.size > 0 && <span className="ml-2 font-medium underline underline-offset-2">{cad.flashing ? '停止闪烁' : '定位'}</span>}
          </button>
        )}

        {saving && (
          <div className="surface-glass absolute right-4 top-3 rounded-full border px-3 py-1 text-xs text-text-secondary shadow-sm">
            保存中…
          </div>
        )}

        {<CanvasFloatingBar
          mode={effectiveMode}
          viewMode={viewMode}
          showTextures={showTextures}
          scale={viewport.scale}
          gridSnap={gridSnap}
          gridCm={GRID_CM}
          showDims={showDims}
          arcMode={arcMode}
          showUnderlay={showUnderlay}
          undoCount={history.undo}
          canRedo={history.redo > 0}
          canReset={history.dirty}
          onReset={() => setResetOpen(true)}
          saving={saving || underlayBusy || loading || Boolean(readIssue)}
          onViewModeChange={(next) => {
            if (next === '3d' && effectiveMode === 'edit') {
              setWorkspaceMode('control')
              setSelectedId(null)
              setSelectedRoomHash(null)
              setArcMode(false)
              setShowUnderlay(false)
            }
            setViewMode(next)
          }}
          onToggleTextures={() => setShowTextures((v) => !v)}
          onZoomIn={() => zoomBy(1.2)}
          onZoomOut={() => zoomBy(1 / 1.2)}
          onFit={fitToContent}
          onToggleGrid={() => setGridSnap((v) => !v)}
          onToggleDims={() => setShowDims((v) => !v)}
          onToggleArc={() => { cad.clear(); setArcMode((v) => !v) }}
          onToggleUnderlay={() => { cad.clear(); setShowUnderlay((v) => !v) }}
          onUndo={() => void restore('undo')}
          onRedo={() => void restore('redo')}
          onExportPng={() => {
            const stage = stageRef.current
            if (!stage) return
            const url = stage.toDataURL({ pixelRatio: 2 })
            const a = document.createElement('a')
            a.href = url
            a.download = `户型-${new Date().toISOString().slice(0, 10)}.png`
            a.click()
            toast.success('已导出平面图 PNG')
          }}
        />}
        </main>

        {rightOpen ? (
          <aside className="absolute inset-y-0 right-0 z-30 flex w-80 max-w-full shrink-0 flex-col border-l border-border-default bg-bg-surface shadow-[var(--shadow-lg)] xl:static xl:shadow-none">
            <Tabs
              value={rightTab}
              onValueChange={(v) => setRightTab(v as 'modes' | 'device')}
              className="flex h-full min-h-0 flex-col"
            >
              <div className="border-b border-border-default px-3 py-2">
                <TabsList className="w-full">
                  <TabsTrigger value="modes">
                    <Sparkles className="h-3.5 w-3.5" />
                    场景模式
                  </TabsTrigger>
                  <TabsTrigger value="device">
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    设备详情
                  </TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="modes" className="min-h-0 flex-1 overflow-hidden">
                <ModesPanel key={modeRevision} scope={scopeOf(user)} user={user} items={items} itemTypes={types} />
              </TabsContent>
              <TabsContent value="device" className="min-h-0 flex-1 overflow-hidden">
                <ItemInspector
                  key={selectedItem?.id ?? 'no-selection'}
                  user={user}
                  item={selectedItem}
                  type={selectedItemType}
                  rooms={plan.rooms}
                  mode={effectiveMode}
                  isAdmin={user.role === 'admin'}
                  onUpdate={editItemProperties}
                  onBound={syncBinding}
                  onDelete={removeItem}
                />
              </TabsContent>
            </Tabs>
          </aside>
        ) : null}
      </div>

      {placing && effectiveMode === 'edit' && <Suspense fallback={null}>
        <PlacementDialog type={placing} scale={viewport.scale} plan={plan} items={items} types={typeByKey}
          saving={saving} onPlace={placeItem} onClose={() => setPlacing(undefined)} />
      </Suspense>}
      {showMembers && <Suspense fallback={null}>
        <AccessDialog user={user} items={items} types={types} onClose={() => setShowMembers(false)} onSignedOut={onSignedOut} />
      </Suspense>}
      <Suspense fallback={<p role="status" className="fixed top-16 right-4 z-50 rounded-md bg-bg-surface p-2 text-sm shadow-md">正在打开…</p>}>
        {showTypes && user.role === 'admin' && <TypeManager onClose={() => setShowTypes(false)} />}
        {showShortcuts && <ShortcutHelpDialog open onOpenChange={setShowShortcuts} />}
        {showLogs && <CommandLogSheet open onOpenChange={setShowLogs} items={items} types={types} />}
        {showImportExport && user.role === 'admin' && <ImportExportDialog open onOpenChange={setShowImportExport}
          onImported={async () => { setItems(await listItems()) }} />}
      </Suspense>
      <MascotLayer userId={user?.id} storageScope={scopeOf(user)} reserveRight={rightOpen} onInspect={(id) => {
        if (!items.some((item) => item.id === id)) {
          toast.error('设备已变更，请重新读取设备列表。')
          return
        }
        cad.clear()
        setWorkspaceMode('control')
        setSelectedId(null)
        setSelectedRoomHash(null)
        setSelectedItemId(id)
        setRightOpen(true)
        setRightTab('device')
        if (window.innerWidth < 1280) setLeftOpen(false)
      }} />

      <MijiaBindingDialog
        key={scopeOf(user)}
        mijiaAvailable={user.mijiaAvailable}
        onBound={syncBinding}
        item={bindingItem}
        type={bindingItem ? typeByKey.get(bindingItem.typeKey) : undefined}
        discovery={mijiaDiscovery && allowMijia && mijiaDiscovery.scope === scopeOf(user) ? {
          items, types: typeByKey, plan, scale: viewport.scale, busy: editBusy,
          point: mijiaDiscovery.point, current: mijiaDiscovery.current,
          reportInChat: !!mijiaDiscovery.request,
          itemId: mijiaDiscovery.request?.itemId, typeKey: mijiaDiscovery.request?.typeKey,
          onComplete: async (item, online) => {
            const refreshed = await load()
            const saved = refreshed?.find(i => i.id === item.id)
            setMijiaDiscovery(undefined)
            if (saved) {
              cad.clear()
              selectFromList(saved.id)
              if (mijiaDiscovery.request && window.innerWidth < 1280) setRightOpen(false)
              setRevealId(saved.id)
            } else {
              toast.warning('已收到绑定回执，画布尚未同步。请重新读取后核对。')
            }
            mijiaDiscovery.request?.onFinish(saved ?? item, !!saved && online)
          },
        } : undefined}
        onClose={() => {
          setBindingItem(null)
          setMijiaDiscovery(undefined)
          mijiaDiscovery?.request?.onFinish()
        }}
        onSave={async (binding) => {
          if (!bindingItem) return
          const saved = await updateItem(bindingItem.id, {
            attrs: { ...(bindingItem.attrs ?? {}), binding },
          })
          setItems((current) => current.map((row) => (row.id === saved.id ? saved : row)))
          setBindingItem(null)
          toast.success('设备绑定已保存')
        }}
      />

      <HomekitBindingDialog
        item={homekitBindingItem}
        onClose={() => setHomekitBindingItem(null)}
        onSave={async (binding) => {
          if (!homekitBindingItem) return
          const saved = await updateItem(homekitBindingItem.id, {
            attrs: { ...(homekitBindingItem.attrs ?? {}), binding },
          })
          setItems((current) => current.map((row) => (row.id === saved.id ? saved : row)))
          setHomekitBindingItem(null)
          toast.success('HomeKit 绑定已保存')
        }}
      />

      <AlertDialog
        open={Boolean(pendingWallDelete)}
        onOpenChange={(open) => {
          if (!open) setPendingWallDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认级联删除墙体？</AlertDialogTitle>
            <AlertDialogDescription>{pendingWallDelete?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = pendingWallDelete
                setPendingWallDelete(null)
                if (target) void executeRemoveWall(target.id)
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
    </AgentProvider>
  )
}

type WallShapeProps = {
  wall: Wall
  selected: boolean
  hovered: boolean
  scale: number
}

function WallLine({
  wall,
  quad,
  selected,
  hovered,
  scale,
  theme,
}: WallShapeProps & { quad?: Pt[]; theme: CanvasTheme }) {
  const fill = selected ? theme.wallSelected : hovered ? theme.wallHover : theme.wall
  // 没有四角数据（例如刚画完还没重算）时退回中心线描边，至少不会消失。
  const points = quad
    ? quad.flatMap((p) => [p.x, p.y])
    : [wall.ax, wall.ay, wall.bx, wall.by]
  return (
    <Line
      points={points}
      closed={Boolean(quad)}
      // 同色描边 1px：相邻两面墙共用一条斜接线，两块多边形各自抗锯齿会在公共边上
      // 混进一点背景色，放大后能看到一条发丝缝；描一圈同色就把它盖住了。
      stroke={quad ? (selected ? theme.labelHalo : fill) : fill}
      strokeWidth={quad ? (selected ? 1.5 / scale : 2 / scale) : Math.max(wall.thickness, 4)}
      // 同色描边是为了盖住两块多边形公共边的发丝缝；但默认的 miter join 会在
      // 方角外侧顶出一个小尖，放大看就是「角上多出来一个小点」。圆角连接不会外凸。
      lineJoin="round"
      lineCap="round"
      fill={quad ? fill : undefined}
      listening={false}
    />
  )
}

type WallLabelProps = WallShapeProps & {
  labelSize: number
  centerX: number
  centerY: number
  onPick: (id: string) => void
  onHover: (id: string | null) => void
}

function WallLabel({
  wall,
  selected,
  hovered,
  scale,
  labelSize,
  centerX,
  centerY,
  onPick,
  onHover,
}: WallLabelProps) {
  const midX = (wall.ax + wall.bx) / 2
  const midY = (wall.ay + wall.by) / 2
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const len = Math.hypot(dx, dy) || 1
  // 标签放到墙体朝外的一侧，避免压在房间填充上、也避免被画布边缘裁掉。
  //
  // 间距不是拍出来的：文字框紧贴墙面 6px，再沿法线让开自己在法线方向上的半个尺寸——
  // 横墙的法线是竖直的，让开半高；竖墙的法线是水平的，而数字是横排的，得让开半个字宽。
  // 所以两种朝向看起来一样「贴」，只是让开的量不同。
  const vertical = Math.abs(dy) > Math.abs(dx)
  const text = formatMm(len)
  // 外法线的单位向量，从户型中心指向墙外侧
  let nx = -dy / len
  let ny = dx / len
  if ((midX - centerX) * nx + (midY - centerY) * ny < 0) {
    nx = -nx
    ny = -ny
  }
  const tint = selected ? '#4f6bed' : hovered ? '#3f3f57' : '#5a5a70'
  // 文字宽度得等 Konva 排完版才量得准：先用 0 占位（只差半帧），
  // 量到真实宽度后再把标签推到「墙的外表面 + 6px」的位置。
  // 从外表面而不是墙中线量：墙厚随缩放一起变粗，按中线算放大后数字会被墙盖住。
  const labelRef = useRef<Konva.Text | null>(null)
  useLayoutEffect(() => {
    const node = labelRef.current
    if (!node) return
    const w = node.getTextWidth()
    // 法线方向上的半尺寸：竖墙的法线是水平的，避开半个字宽；横墙避开半个字高
    const halfExtent = vertical ? w / 2 : node.fontSize() / 2
    const dist = (wall.thickness ?? 10) / 2 + halfExtent + 6 / scale
    node.position({ x: midX + nx * dist, y: midY + ny * dist })
    node.offsetX(w / 2)
  })
  return (
    <Text
      ref={labelRef}
      x={midX}
      y={midY}
      text={text}
      fontSize={labelSize}
      fill={tint}
      // 描一圈背景色，标签压在墙上时也能读清。白边按屏幕像素给，且别太肥：
      // 3px 的白边在 11px 的字上会把字缝糊住（放大后尤其明显）。
      stroke="#fafafd"
      strokeWidth={Math.min(2.4, Math.max(1.2, labelSize * scale * 0.18)) / scale}
      fillAfterStrokeEnabled
      offsetY={labelSize / 2}
      // 标签离墙 17–52 px，超出几何命中区，只能自己接事件；
      // cancelBubble 阻止冒泡到 Stage，否则 Stage 的 onMouseDown 会立刻把选中清掉。
      onMouseDown={(e) => {
        e.cancelBubble = true
        onPick(wall.id)
      }}
      onMouseEnter={() => onHover(wall.id)}
      onMouseLeave={() => onHover(null)}
    />
  )
}

/**
 * 图上的尺寸数字：毫米、不注单位（GB/T 50001—2017 §11.2.1）。
 *
 * 面板、按钮这些「操作界面」里仍用米/厘米并带单位——那是给人输入的数据，
 * 不是图纸上的标注，两者不同口径是有意的。
 */
function formatMm(cm: number): string {
  return String(Math.round(cm * 10))
}

/** 长度显示：小于 1 m 用厘米，否则用米（两位小数），都带单位。 */
function formatCm(cm: number): string {
  if (cm < 100) return `${Math.round(cm)} cm`
  return `${(cm / 100).toFixed(2)} m`
}

function formatLength(w: Wall): string {
  return formatCm(Math.hypot(w.bx - w.ax, w.by - w.ay))
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max)
}

/**
 * 「过 anchor 的水平/竖直线」与这面墙的交点；平行或交点落在段外返回 null。
 *
 * 正交约束与墙线吸附同时开时用它：既吸到墙上，又保持 0°/90°。
 */

/** 点到线段的最短距离（世界单位）。 */

/** 点在线段上的垂足；垂足落在线段外就返回 null。 */

/**
 * 一个房间：半透明多边形 + 面积标签。
 *
 * 面积与顶点都来自后端，这里只画——前端若自己也推导一遍，两套实现迟早分叉，
 * 就会出现「画布上是一间、列表里是两间」。
 */
function RoomShape({
  room,
  selected,
  theme,
  textureImage,
  textureScale = 0.34,
}: {
  room: Room
  selected: boolean
  theme: CanvasTheme
  textureImage?: HTMLImageElement
  textureScale?: number
}) {
  const points = room.ring.flatMap((p) => [p.x, p.y])
  return (
    <>
      <Line
        points={points}
        closed
        fill={textureImage ? undefined : selected ? theme.roomFillSelected : theme.roomFill}
        fillPatternImage={textureImage}
        fillPatternScaleX={textureScale}
        fillPatternScaleY={textureScale}
        fillPatternRepeat="repeat"
        opacity={textureImage ? (selected ? 0.92 : 0.78) : 1}
        stroke={selected ? theme.roomStrokeSelected : theme.roomStroke}
        strokeWidth={selected ? 2 : 1}
      />
      {textureImage && selected ? (
        <Line points={points} closed fill={theme.roomFillSelected} opacity={0.35} listening={false} />
      ) : null}
    </>
  )
}

// 标签先尝试原位置，放不下时沿房间内侧寻找不压住物品的空位。
function RoomLabel({
  obstacles,
  room,
  scale,
  selected,
}: {
  obstacles: OBB2D[]
  room: Room
  scale: number
  selected: boolean
}) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of room.ring) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const wPx = (maxX - minX) * scale
  const hPx = (maxY - minY) * scale
  // 房间小到放不下字时才不画；阳台、凸窗本来就是细长的一条，按包围盒一刀切
  // 会让它们永远没有标签——宁可让字溢出到隔壁，也比整块区域没有说明强。
  if (Math.min(wPx, hPx) < 14) return null
  // 字号以**世界单位**为主（34cm，跟打印图纸一个量级），再夹到 7–15px 的屏幕区间：
  // 太小读不了，太大又会溢出到隔壁房间。
  const size = Math.min(Math.max(34, 7 / scale), 15 / scale)
  const area = `${room.areaM2.toFixed(1)} ㎡`
  const center = polygonCentroid(room.ring)
  const lines = room.name ? [room.name, area] : [area]
  const width = Math.max(3.6, room.name?.length ?? 0) * size
  const height = size * 1.25 * lines.length
  const edge = 12 + size * 0.25
  const x0 = minX + edge, x1 = maxX - edge - width
  const y0 = minY + edge, y1 = maxY - edge - height
  const mid = { x: center.x - width / 2, y: center.y - height / 2 }
  const candidates = [
    { x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 },
    { x: mid.x, y: y0 }, { x: mid.x, y: y1 }, { x: x0, y: mid.y }, { x: x1, y: mid.y },
  ]
  if (room.name) candidates.push(mid)
  else candidates.unshift(mid)
  const anchor = candidates.find(({ x, y }) => {
    const box = makeOBB2D(x + width / 2, y + height / 2, width, height, 0)
    return [x, x + width].every(px => [y, y + height].every(py => pointInPolygon({ x: px, y: py }, room.ring)))
      && !obstacles.some(other => obbsIntersect(box, other, -2))
  })
  if (!anchor) return null
  return (
    <Text
      x={anchor.x}
      y={anchor.y}
      text={lines.join('\n')}
      fontSize={size}
      lineHeight={1.25}
      fill={selected ? '#3b5bdb' : 'rgba(58,74,143,0.9)'}
      stroke="#ffffff"
      // 描边必须是**屏幕像素**而不是世界单位：字号随缩放缩小，而世界的 3cm 描边会跟着放大，
      // 到 300% 以上白边能有几十像素，字就被自己的描边糊成一坨了。
      strokeWidth={Math.min(2.4, Math.max(1.2, size * scale * 0.18)) / scale}
      fillAfterStrokeEnabled
      listening={false}
    />
  )
}

function AxisChain({
  run,
  center,
  scale,
  thickness,
  segments,
  extra = 0,
}: {
  run: { a: Pt; b: Pt; horizontal: boolean }
  center: Pt
  scale: number
  thickness: number
  segments: AxisSegment[]
  /** 这一侧伸出去的几何（阳台、凸窗）有多远：尺寸线要绕开它，不能压在轮廓上 */
  extra?: number
}) {
  const midX = (run.a.x + run.b.x) / 2
  const midY = (run.a.y + run.b.y) / 2
  const outward = run.horizontal
    ? midY < center.y
      ? -1
      : 1
    : midX < center.x
      ? -1
      : 1
  // 比总尺寸链往里一档，两条线才不会叠在一起。
  const offset = thickness / 2 + extra + (run.horizontal ? 40 : 56) / scale
  const x1 = run.a.x + (run.horizontal ? 0 : outward * offset)
  const y1 = run.a.y + (run.horizontal ? outward * offset : 0)
  const x2 = run.b.x + (run.horizontal ? 0 : outward * offset)
  const y2 = run.b.y + (run.horizontal ? outward * offset : 0)
  const ticks = [segments[0].a, ...segments.map((s) => s.b)]
  return (
    <>
      <Line
        points={[x1, y1, x2, y2]}
        stroke="rgba(90, 100, 120, 0.5)"
        strokeWidth={1 / scale}
        listening={false}
      />
      {ticks.map((t, i) => {
        const tx = run.horizontal ? t : x1
        const ty = run.horizontal ? y1 : t
        return (
          <Line
            key={`axis-tick-${i}`}
            points={[tx - 3 / scale, ty + 3 / scale, tx + 3 / scale, ty - 3 / scale]}
            stroke="rgba(90, 100, 120, 0.75)"
            strokeWidth={2 / scale}
            listening={false}
          />
        )
      })}
      {segments.map((seg, i) => (
        <AxisLabel
          key={`axis-label-${i}`}
          x={run.horizontal ? (seg.a + seg.b) / 2 : x1}
          y={run.horizontal ? y1 : (seg.a + seg.b) / 2}
          horizontal={run.horizontal}
          scale={scale}
          text={formatMm(seg.length)}
        />
      ))}
    </>
  )
}

/** 轴线链上的一个数字。排版规则与总尺寸相同：横排在线之上，竖排逆时针 90° 在线之左。 */
function AxisLabel({
  x,
  y,
  horizontal,
  scale,
  text,
}: {
  x: number
  y: number
  horizontal: boolean
  scale: number
  text: string
}) {
  const ref = useRef<Konva.Text | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const w = node.getTextWidth()
    const h = node.fontSize()
    if (horizontal) {
      node.offsetX(w / 2)
      node.offsetY(h)
      node.position({ x, y: y - 4 / scale })
    } else {
      node.offsetX(w / 2)
      node.offsetY(h / 2)
      node.position({ x: x - 5 / scale - h / 2, y })
    }
  })
  return (
    <Text
      ref={ref}
      x={x}
      y={y}
      rotation={horizontal ? 0 : -90}
      text={text}
      fontSize={11 / scale}
      fill="#5a6478"
      stroke="#fafafd"
      strokeWidth={Math.min(2.4, Math.max(1.2, 11 * 0.18)) / scale}
      fillAfterStrokeEnabled
      listening={false}
    />
  )
}

type RadiusDimProps = {
  wall: Wall
  scale: number
  /** 户型包围盒：圆心跑到图纸外时用来判断改用折线引出。 */
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}

/**
 * 半径标注（GB/T 50001—2017 §11.4.1）：尺寸线一端从**圆心**开始，
 * 另一端用箭头指到圆弧，数字前加注 `R`；数字记毫米。
 * §11.4.3：圆心太远（比如接近直线的浅弧）时折线引出，只画靠近圆弧的那一小段。
 */
function RadiusDim({ wall, scale, bounds }: RadiusDimProps) {
  const ref = useRef<Konva.Text>(null)
  const a = { x: wall.ax, y: wall.ay }
  const b = { x: wall.bx, y: wall.by }
  const circle = arcCircle(a, b, wall.arcExtent)
  const text = `R${formatMm(circle ? circle.r : 0)}`
  const [labelW, setLabelW] = useState(0)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const w = node.getTextWidth()
    if (Math.abs(w - labelW) > 0.01) setLabelW(w)
  })
  if (!circle) return null
  // 箭头落在弧上，但避开弧中点：那里常常是房间标签（面积）的位置。
  const ang = circle.start + circle.delta * 0.3
  const tip = arcPointAt({ cx: circle.cx, cy: circle.cy, r: circle.r }, ang)
  const ux = Math.cos(ang)
  const uy = Math.sin(ang)
  const chord = Math.hypot(b.x - a.x, b.y - a.y)
  const insideBounds = (x: number, y: number) =>
    x > bounds.minX && x < bounds.maxX && y > bounds.minY && y < bounds.maxY
  // 圆心跑到户型外面很远时，整条半径线会横穿图纸——按 §11.4.3 只画靠弧的一小段。
  const far = circle.r > chord * 2 || !insideBounds(circle.cx, circle.cy)
  const arrowLen = 9 / scale
  const halfW = 2.6 / scale
  const arrow = [
    tip.x,
    tip.y,
    tip.x - ux * arrowLen + -uy * halfW,
    tip.y - uy * arrowLen + ux * halfW,
    tip.x - ux * arrowLen - -uy * halfW,
    tip.y - uy * arrowLen - ux * halfW,
  ]
  // 尺寸线：正常从圆心画到箭头；圆心太远就从弧往回折一小段。
  const tail = far
    ? { x: tip.x - ux * Math.min(circle.r * 0.6, 60 / scale), y: tip.y - uy * Math.min(circle.r * 0.6, 60 / scale) }
    : { x: circle.cx, y: circle.cy }
  const mid = { x: (tip.x + tail.x) / 2, y: (tip.y + tail.y) / 2 }
  // 数字沿尺寸线方向排，且字头朝上（角度归到 (-90°, 90°]）。
  let deg = (Math.atan2(tip.y - tail.y, tip.x - tail.x) * 180) / Math.PI
  if (deg > 90) deg -= 180
  if (deg <= -90) deg += 180
  return (
    <>
      <Line
        points={[tail.x, tail.y, tip.x, tip.y]}
        stroke="#7a7a8c"
        strokeWidth={1 / scale}
        listening={false}
      />
      <Line points={arrow} closed fill="#4a4a5a" listening={false} />
      <Group x={mid.x} y={mid.y} rotation={deg} listening={false}>
        <Text
          ref={ref}
          x={-labelW / 2}
          y={-6 / scale - 11 / scale}
          text={text}
          fontSize={11 / scale}
          fill="#4a4a5a"
        />
      </Group>
    </>
  )
}


function RunDimension({
  run,
  center,
  scale,
  thickness,
  onPick,
  extra = 0,
}: {
  run: { a: { x: number; y: number }; b: { x: number; y: number }; total: number; horizontal: boolean }
  center: { x: number; y: number }
  scale: number
  /** 这条链上最厚的一面墙：尺寸线要从墙的外表面往外量，否则放大后会被墙压住 */
  thickness: number
  /** 只有一面墙的链：数字就是这面墙的长度，把它做成点选墙的入口。 */
  onPick?: () => void
  /** 这一侧伸出去的几何（阳台、凸窗）有多远：尺寸线要绕开它 */
  extra?: number
}) {
  const midX = (run.a.x + run.b.x) / 2
  const midY = (run.a.y + run.b.y) / 2
  const outward = run.horizontal
    ? midY < center.y
      ? -1
      : 1
    : midX < center.x
      ? -1
      : 1
  // 分段标签贴着墙（17 / 52 px），一级标注必须再往外一档，否则两个数字叠在一起。
  // 单墙链没有内圈的分段数字，就贴着墙标——否则一面 4 米的墙会白留出两道空隙。
  // 三排标注由内到外：墙上分段（默认隐藏）→ 轴线（第二排）→ 总尺寸（最外）
  const offset = thickness / 2 + extra + (run.horizontal ? 64 : 82) / scale

  const x1 = run.a.x + (run.horizontal ? 0 : outward * offset)
  const y1 = run.a.y + (run.horizontal ? outward * offset : 0)
  const x2 = run.b.x + (run.horizontal ? 0 : outward * offset)
  const y2 = run.b.y + (run.horizontal ? outward * offset : 0)

  const text = formatMm(run.total)
  const fontPx = 11 / scale
  const lineMidX = (x1 + x2) / 2
  const lineMidY = (y1 + y2) / 2

  // 尺寸数字的位置和朝向按《房屋建筑制图统一标准》GB/T 50001—2017 §11.2 来：
  //  - 水平尺寸线：数字在尺寸线的**上方中部**，字头朝上、横排；
  //  - 竖直尺寸线：数字在尺寸线的**左侧中部**，字头朝左、由下往上读，所以要逆时针转 90°。
  // 宽度得等 Konva 排完版才量得准，先在 layout effect 里量再定位。
  const textRef = useRef<Konva.Text | null>(null)
  useLayoutEffect(() => {
    const node = textRef.current
    if (!node) return
    const w = node.getTextWidth()
    const h = node.fontSize()
    if (run.horizontal) {
      node.offsetX(w / 2)
      node.offsetY(h)
      node.position({ x: lineMidX, y: lineMidY - 4 / scale })
    } else {
      node.offsetX(w / 2)
      node.offsetY(h / 2)
      node.position({ x: lineMidX - 5 / scale - h / 2, y: lineMidY })
    }
  })

  // 尺寸界线：从墙外表面留 4px 起，拉到尺寸线外 4px——图纸上不能只有一根孤零零的尺寸线。
  const face = thickness / 2 + 4 / scale
  const tail = 4 / scale
  const witness = run.horizontal
    ? [
        [run.a.x, run.a.y + outward * face, run.a.x, y1 + outward * tail],
        [run.b.x, run.b.y + outward * face, run.b.x, y2 + outward * tail],
      ]
    : [
        [run.a.x + outward * face, run.a.y, x1 + outward * tail, run.a.y],
        [run.b.x + outward * face, run.b.y, x2 + outward * tail, run.b.y],
      ]

  return (
    <>
      {witness.map((points, i) => (
        <Line
          key={`witness-${i}`}
          points={points}
          stroke="rgba(90, 100, 120, 0.45)"
          strokeWidth={1 / scale}
          listening={false}
        />
      ))}
      <Line
        points={[x1, y1, x2, y2]}
        stroke="rgba(90, 100, 120, 0.55)"
        strokeWidth={1 / scale}
        dash={[6 / scale, 4 / scale]}
      />
      {/* 起止符号：45° 中粗斜短线（GB/T 50001—2017 §11.3），比垂直小钩更像建筑图纸 */}
      {[
        [x1, y1],
        [x2, y2],
      ].map(([x, y], i) => (
        <Line
          key={`tick-${i}`}
          points={[x - 3 / scale, y + 3 / scale, x + 3 / scale, y - 3 / scale]}
          stroke="rgba(90, 100, 120, 0.8)"
          strokeWidth={2 / scale}
          listening={false}
        />
      ))}
      <Text
        ref={textRef}
        x={lineMidX}
        y={lineMidY}
        rotation={run.horizontal ? 0 : -90}
        text={text}
        fontSize={fontPx}
        fill="#5a6478"
        stroke="#fafafd"
        strokeWidth={Math.min(2.4, Math.max(1.2, fontPx * scale * 0.18)) / scale}
        fillAfterStrokeEnabled
        listening={Boolean(onPick)}
        onMouseDown={
          onPick
            ? (e) => {
                // 数字在墙外 17–52 px，超出几何命中区，得自己接事件
                e.cancelBubble = true
                onPick()
              }
            : undefined
        }
      />
    </>
  )
}

/**
 * 平面图上的家具/设备。
 *
 * `item.x` / `item.y` 是物品**中心**（厘米）。Group 的原点放在中心，再用 offset
 * 把绘制原点挪回左上角——这样 `rotation` 绕自身中心转，而不是绕左上角把沙发甩出房间。
 * 标签放在中心、水平居中，旋转后也不会和图形分家。
 */
/**
 * 门/窗：画成盖在墙线上的白色块。开着窗就是「洞」，关着窗是玻璃——
 * 这里只表达几何，不表达开关状态（那是 capability）。
 */
/** 门往哪边开：优先开向房间里侧（探测点落在某个房间内），两侧都不是房间就默认 +y。 */
function swingSide(
  opening: Opening,
  wall: Wall,
  inside: (x: number, y: number) => boolean,
): 1 | -1 {
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) || 1
  const ux = (wall.bx - wall.ax) / length
  const uy = (wall.by - wall.ay) / length
  const midX = wall.ax + ux * (opening.offset + opening.width / 2)
  const midY = wall.ay + uy * (opening.offset + opening.width / 2)
  const probe = (wall.thickness || 10) / 2 + 25
  // 门的局部 +y 在世界坐标里是墙法线 n = (-uy, ux)
  if (inside(midX - uy * probe, midY + ux * probe)) return 1
  if (inside(midX + uy * probe, midY - ux * probe)) return -1
  return 1
}

function OpeningShape({
  opening,
  wall,
  scale,
  swing,
  theme,
  onPick,
}: {
  opening: Opening
  wall: Wall
  scale: number
  swing: 1 | -1
  theme: CanvasTheme
  onPick: () => void
}) {
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay)
  const offset = clampWallOffset(opening.offset, opening.width, length)
  const ux = length === 0 ? 1 : (wall.bx - wall.ax) / length
  const uy = length === 0 ? 0 : (wall.by - wall.ay) / length
  const rotation = (Math.atan2(wall.by - wall.ay, wall.bx - wall.ax) * 180) / Math.PI
  const thickness = wall.thickness || 10
  return (
    <Group
      x={wall.ax + ux * offset}
      y={wall.ay + uy * offset}
      rotation={rotation}
      onMouseDown={(e) => {
        e.cancelBubble = true
        onPick()
      }}
      onClick={(e) => {
        e.cancelBubble = true
        onPick()
      }}
    >
      <Rect
        x={0}
        y={-thickness / 2}
        width={opening.width}
        height={thickness + 2}
        fill={theme.openingFill}
        stroke={theme.openingStroke}
        strokeWidth={1 / scale}
      />
      {opening.kind === 'window' ? (
        <Line
          points={[0, 0, opening.width, 0]}
          stroke={theme.openingWindow}
          strokeWidth={1.5 / scale}
          listening={false}
        />
      ) : (
        <>
          {/* 门扇：从合页（门洞起点）沿墙法线立起来，90° 全开。
              门弧以合页为圆心、门宽为半径，从门洞另一侧扫到门扇端头——和制图规范一致。 */}
          <Line
            points={[0, 0, 0, swing * opening.width]}
            stroke={theme.openingDoor}
            strokeWidth={2 / scale}
            lineCap="round"
            listening={false}
          />
          <Path
            data={`M ${opening.width} 0 A ${opening.width} ${opening.width} 0 0 ${
              swing > 0 ? 1 : 0
            } 0 ${swing * opening.width}`}
            stroke={theme.openingStroke}
            strokeWidth={1 / scale}
            listening={false}
          />
        </>
      )}
    </Group>
  )
}

/** 设备重叠判断：两个可能旋转的矩形做 SAT，避免 AABB 对斜放设备的误判。 */
type OBB = {
  cx: number
  cy: number
  hw: number
  hd: number
  ux: number
  uy: number
  vx: number
  vy: number
}

function itemOBB(item: Item, typeByKey: Map<string, ItemType>): OBB {
  const type = typeByKey.get(item.typeKey)
  const hw = (type?.defaultWidth ?? 60) / 2
  const hd = (type?.defaultDepth ?? 60) / 2
  const rad = ((item.rotation ?? 0) * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  return { cx: item.x, cy: item.y, hw, hd, ux: cos, uy: sin, vx: -sin, vy: cos }
}

function obbsOverlap(a: OBB, b: OBB) {
  const dx = b.cx - a.cx
  const dy = b.cy - a.cy
  const axes = [
    [a.ux, a.uy],
    [a.vx, a.vy],
    [b.ux, b.uy],
    [b.vx, b.vy],
  ]
  for (const [ax, ay] of axes) {
    const distance = Math.abs(dx * ax + dy * ay)
    const ra =
      a.hw * Math.abs(a.ux * ax + a.uy * ay) + a.hd * Math.abs(a.vx * ax + a.vy * ay)
    const rb =
      b.hw * Math.abs(b.ux * ax + b.uy * ay) + b.hd * Math.abs(b.vx * ax + b.vy * ay)
    if (distance > ra + rb) return false
  }
  return true
}

function overlapsAny(item: Item, candidates: Item[], typeByKey: Map<string, ItemType>) {
  // 只对设备做透明度/轮换；灯在天花板上压着沙发、椅子塞在桌下都不是“设备重叠”。
  if (item.kind !== 'device') return false
  const a = itemOBB(item, typeByKey)
  for (const other of candidates) {
    if (other.id === item.id || other.kind !== 'device') continue
    if (obbsOverlap(a, itemOBB(other, typeByKey))) return true
  }
  return false
}

function ItemShape({
  item,
  type,
  selected,
  draggable,
  isOn,
  liveValues,
  theme,
  scale,
  summary,
  updated,
  label,
  opacity,
  onSelect,
  moving,
  onDragMove,
  onDragEnd,
}: {
  item: Item
  type?: ItemType
  selected: boolean
  draggable: boolean
  isOn: boolean
  liveValues: Record<string, unknown>
  theme: CanvasTheme
  scale: number
  summary: string
  updated: string
  label?: DeviceLabel
  opacity: number
  onSelect: (shift?: boolean) => void
  moving: boolean
  onDragMove: (e: Konva.KonvaEventObject<Event>) => void
  onDragEnd: (e: Konva.KonvaEventObject<Event>) => void
}) {
  const width = type?.defaultWidth ?? 60
  const depth = type?.defaultDepth ?? 60
  const groupRef = useRef<Konva.Group | null>(null)
  // 家具名只在悬停/选中时出现：常显的话，一屋子标签会把房间名和尺寸压得没法读。
  const [hovered, setHovered] = useState(false)

  // 重叠轮换/选中切换时做一次短渐变，避免层级一跳一跳地闪。
  useEffect(() => {
    if (moving) return
    groupRef.current?.to({ opacity, duration: 0.35 })
  }, [opacity, moving])
  const labelWidth = label?.width ?? Math.max(width, 156 / scale)
  const halfHeight = Math.abs(Math.cos(item.rotation * Math.PI / 180)) * depth / 2
    + Math.abs(Math.sin(item.rotation * Math.PI / 180)) * width / 2
  const labelY = Math.max(halfHeight, isMijiaSensor(item.typeKey) ? 12 / scale : 0) + 16 / scale
  return (
    <>
      <Group
        ref={groupRef}
        visible={!moving}
        x={item.x}
        y={item.y}
        offsetX={width / 2}
        offsetY={depth / 2}
        rotation={item.rotation}
        draggable={draggable}
        onMouseDown={(e) => {
          // 不让 Stage 把它当成"开始画墙"
          e.cancelBubble = true
        }}
        onClick={(e) => {
          e.cancelBubble = true
          onSelect(e.evt.shiftKey)
        }}
        onTap={(e) => {
          e.cancelBubble = true
          onSelect()
        }}
        onDragStart={() => onSelect()}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
      >
        {item.kind === 'furniture' && (
          <Rect width={width} height={depth} cornerRadius={5} fill="#f1ede7" listening={false}
            shadowColor="#172033" shadowBlur={6 / scale} shadowOffsetY={2 / scale} shadowOpacity={0.28} />
        )}
        <ItemArtwork2D
          typeKey={item.typeKey}
          viewportScale={scale}
          kind={item.kind}
          width={width}
          depth={depth}
          isOn={isOn}
          liveValues={liveValues}
          selected={selected}
          hovered={hovered}
          theme={theme}
        />
      </Group>
      {!moving && (selected || hovered || (!draggable && summary && label)) ? (
        <Text
          x={label?.x ?? item.x - labelWidth / 2}
          y={label ? label.y + 3 / scale : item.y - labelY - (updated ? 14 / scale : 0)}
          width={labelWidth}
          ellipsis
          align="center"
          text={draggable ? `${item.name} · ${width}×${depth} cm` :
            (selected || hovered) && summary ? item.name + '\n' + summary + (updated ? ' · ' + updated : '') :
            summary ? `${item.name} · ${summary}` : item.name}
          lineHeight={1.15}
          fontSize={11 / scale}
          fill={theme.label}
          opacity={opacity}
          stroke={theme.labelHalo}
          strokeWidth={1.6 / scale}
          fillAfterStrokeEnabled
          wrap="none"
          listening={false}
        />
      ) : null}
    </>
  )
}

/** 房间用途的中文名。顺序与后端 `room_name.kind` 的检查约束一致。 */
const ROOM_KINDS: { value: RoomKind; label: string }[] = [
  { value: 'living', label: '客厅' },
  { value: 'bedroom', label: '卧室' },
  { value: 'kitchen', label: '厨房' },
  { value: 'bathroom', label: '卫生间' },
  { value: 'study', label: '书房' },
  { value: 'hallway', label: '走廊' },
  { value: 'balcony', label: '阳台' },
]

/**
 * 房间属性面板：只编辑名字与用途。
 *
 * 几何不可编辑是刻意的——房间由墙推导，改形状请去改墙；
 * 面板里显示哈希前缀，是为了让「名字失配」这件事看得见（哈希变了名字就挂不上了）。
 */
function RoomPanel({
  room,
  onClose,
  onSave,
  onClear,
}: {
  room: Room
  onClose: () => void
  onSave: (name: string, kind: RoomKind) => void
  onClear: () => void
}) {
  const [name, setName] = useState(room.name ?? '')
  const [kind, setKind] = useState<RoomKind>((room.kind as RoomKind | undefined) ?? 'living')

  // 选中另一间房时表单要跟着换，否则会把 A 的名字存到 B 上。
  useEffect(() => {
    setName(room.name ?? '')
    setKind((room.kind as RoomKind | undefined) ?? 'living')
  }, [room.hash, room.name, room.kind])

  const trimmed = name.trim()
  const fieldStyle = { border: '1px solid var(--color-border)', background: 'var(--color-bg)' }

  return (
    <div
      className="absolute right-3 top-14 z-10 max-h-[calc(100%-170px)] w-56 overflow-y-auto rounded p-3 text-xs"
      style={{
        background: 'var(--color-surface)',
        border: '1px solid var(--color-border)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.08)',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="font-semibold">房间属性</span>
        <button onClick={onClose} style={{ color: 'var(--color-muted)' }}>
          关闭
        </button>
      </div>
      <p className="mb-2" style={{ color: 'var(--color-muted)' }}>
        {room.areaM2.toFixed(1)} ㎡ · 哈希 {room.hash.slice(0, 8)}
      </p>
      <label className="mb-2 flex flex-col gap-0.5">
        <span style={{ color: 'var(--color-muted)' }}>名字</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="如：主卧"
          maxLength={24}
          className="w-full rounded px-1 py-0.5 text-xs"
          style={fieldStyle}
        />
      </label>
      <label className="mb-2 flex flex-col gap-0.5">
        <span style={{ color: 'var(--color-muted)' }}>用途</span>
        <select
          aria-label="用途"
          value={kind}
          onChange={(e) => setKind(e.target.value as RoomKind)}
          className="w-full rounded px-1 py-0.5 text-xs"
          style={fieldStyle}
        >
          {ROOM_KINDS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex gap-2">
        <button
          onClick={() => onSave(trimmed, kind)}
          disabled={!trimmed}
          className="rounded px-2 py-1"
          style={{
            background: 'var(--color-accent, #4f6bed)',
            color: '#fff',
            opacity: trimmed ? 1 : 0.45,
          }}
        >
          保存
        </button>
        <button
          onClick={onClear}
          className="rounded px-2 py-1"
          style={{ border: '1px solid var(--color-border)' }}
        >
          清除名字
        </button>
      </div>
    </div>
  )
}

/** 拖动时只给图案本身加透明度，不遮挡轮廓外的墙、门窗和设备。 */
function PlacementPreview({ placement, theme, viewport, size }: {
  placement: DragPreview
  theme: CanvasTheme
  viewport: Viewport
  size: { width: number; height: number }
}) {
  const { type, x, y, rotation, blocked, snapped, moving } = placement
  const { defaultWidth: w, defaultDepth: d } = type
  const width = w * viewport.scale
  const height = d * viewport.scale
  const centerX = viewport.x + x * viewport.scale
  const centerY = viewport.y + y * viewport.scale
  const angle = rotation * Math.PI / 180
  const offset = (Math.abs(width * Math.cos(angle)) + Math.abs(height * Math.sin(angle))) / 2 + 10
  const name = moving?.name ?? type.name
  const flip = centerX + offset + (blocked ? 160 : name.length * 14 + 14) > size.width && centerX > size.width / 2
  const gap = clamp((flip ? size.width - centerX : centerX) + offset, 6, size.width - (blocked ? 130 : 64))
  const color = blocked ? '#ba2434' : '#04765c'
  return (
    <div className="pointer-events-none absolute inset-0 z-30" role="status">
      <div className="absolute" style={{
        left: centerX - width / 2, top: centerY - height / 2, width, height,
        transform: `rotate(${rotation}deg)`, opacity: blocked ? 0.48 : 0.7,
        filter: `drop-shadow(0 1px 2px ${color}88)`,
      }}>
        <ItemGraphic type={type} theme={theme} />
      </div>
      <div className="absolute -translate-y-1/2 text-[13px] font-semibold leading-tight" style={{
        [flip ? 'right' : 'left']: gap, top: clamp(centerY, 36, size.height - 36),
        textAlign: flip ? 'right' : 'left', maxWidth: Math.min(212, size.width - gap - 6),
        color, WebkitTextStroke: '3px white', paintOrder: 'stroke fill',
      }}>
        <div className="break-words">{name}</div>
        <span className="sr-only">{w} × {d} cm</span>
        <span className={blocked || snapped ? 'block text-[11px]' : 'sr-only'}>
          {blocked ?? (snapped ? '已吸附墙面' : '松开放置')}
        </span>
      </div>
    </div>
  )
}
