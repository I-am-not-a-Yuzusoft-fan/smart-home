import type { Workspace } from './AgentProvider.tsx'
import { isMijiaType, mijiaReady } from '../device/binding'
import { isDirectMaterial } from '../plan/materials'
import { isMijiaSensor, MIJIA_LAMP } from '../device/mijiaIdentity'

// Only the editable geometry. Never serialize a full Plan, Item, underlay, or device state.
export function editorContext(
  {
    plan,
    items,
    types,
    selected,
    selectedWall,
    selectedRoom,
    selectedWalls,
    selectedItems,
  }: Pick<
    Workspace,
    'plan' | 'items' | 'types' | 'selected' | 'selectedWall' | 'selectedRoom' | 'selectedWalls' | 'selectedItems'
  >,
  includeItems: boolean,
) {
  const typeByKey = new Map(types.map((t) => [t.key, t]))
  const rooms = new Map(plan.rooms.map((r) => [r.hash, r.name]))
  return {
    catalog: includeItems
      ? types.filter(isDirectMaterial).map((t) => ({
          key: t.key,
          name: t.name,
          mount: t.mount,
          width: t.defaultWidth,
          depth: t.defaultDepth,
          writable: t.capabilities
            .filter((c) => c.writable)
            .map(
              (c) =>
                c.key +
                ':' +
                c.type +
                (c.unit ?? '') +
                (c.min != null || c.max != null ? '[' + (c.min ?? '') + ',' + (c.max ?? '') + ']' : '') +
                (c.options?.length ? '(' + c.options.map((o) => o.value).join('|') + ')' : ''),
            ),
        }))
      : undefined,
    walls: plan.walls.map(({ id, ax, ay, bx, by, thickness, arcExtent }) => ({
      selected: id === selectedWall || selectedWalls?.includes(id) || undefined,
      ax,
      ay,
      bx,
      by,
      thickness,
      arcExtent,
      openings: plan.openings
        .filter((o) => o.wallId === id)
        .map(({ kind, offset, width, height, sill }) => ({ kind, offset, width, height, sill })),
    })),
    rooms: plan.rooms.map(({ hash, name, kind, areaM2, ring }) => ({
      selected: hash === selectedRoom || undefined,
      name,
      kind,
      areaM2,
      ring: ring.map(({ x, y }) => ({ x, y })),
    })),
    items: includeItems
      ? items.map((i) => {
          const t = typeByKey.get(i.typeKey)
          return {
            name: i.name,
            key: i.typeKey,
            link: isMijiaSensor(i.typeKey)
              ? 'identity'
              : i.typeKey === MIJIA_LAMP || isMijiaType(t)
                ? mijiaReady(i)
                  ? 'paired'
                  : 'unpaired'
                : undefined,
            wall: i.wallId ? plan.walls.findIndex((w) => w.id === i.wallId) + 1 : undefined,
            wallOffset: i.wallOffset,
            type: t?.name ?? i.typeKey,
            room: i.roomName || rooms.get(i.roomHash ?? ''),
            x: i.x,
            y: i.y,
            rotation: i.rotation,
            width: t?.defaultWidth,
            depth: t?.defaultDepth,
            selected: i.id === selected?.id || selectedItems?.includes(i.id) || undefined,
          }
        })
      : undefined,
  }
}
export type EditorContext = ReturnType<typeof editorContext>
