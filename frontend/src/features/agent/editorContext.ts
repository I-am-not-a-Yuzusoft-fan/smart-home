import type { Workspace } from './AgentProvider.tsx'

// Only the editable geometry. Never serialize a full Plan, Item, underlay, or device state.
export function editorContext(
  { plan, items, types, selected }: Pick<Workspace, 'plan' | 'items' | 'types' | 'selected'>,
  includeItems: boolean,
) {
  const catalog = new Map(types.map((t) => [t.key, t]))
  const rooms = new Map(plan.rooms.map((r) => [r.hash, r.name]))
  return {
    walls: plan.walls.map(({ id, ax, ay, bx, by, thickness, arcExtent }) => ({
      ax,
      ay,
      bx,
      by,
      thickness,
      arcExtent,
      openings: plan.openings
        .filter((o) => o.wallId === id)
        .map(({ kind, offset, width }) => ({ kind, offset, width })),
    })),
    rooms: plan.rooms.map(({ name, kind, areaM2, ring }) => ({
      name,
      kind,
      areaM2,
      ring: ring.map(({ x, y }) => ({ x, y })),
    })),
    items: includeItems
      ? items.map((i) => {
          const t = catalog.get(i.typeKey)
          return {
            name: i.name,
            type: t?.name ?? i.typeKey,
            room: i.roomName || rooms.get(i.roomHash ?? ''),
            x: i.x,
            y: i.y,
            rotation: i.rotation,
            width: t?.defaultWidth,
            depth: t?.defaultDepth,
            selected: i.id === selected?.id || undefined,
          }
        })
      : undefined,
  }
}
export type EditorContext = ReturnType<typeof editorContext>
