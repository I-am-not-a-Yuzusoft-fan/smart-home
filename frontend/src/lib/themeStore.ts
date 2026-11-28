import { create } from 'zustand'

export type ThemeId = 'studio' | 'sakura-glass' | 'ark-hud'
export type MascotRendererKind = 'sprite' | 'spine' | 'live2d'

export type CustomThemeOverrides = {
  accent?: string
  glassBlur?: number
  radiusMd?: number
  wallpaperOpacity?: number
}

const STORAGE_KEY = 'smarthome:theme-v1'
const IDB_NAME = 'smarthome_assets'
const IDB_STORE = 'blobs'
const WALLPAPER_KEY = 'custom_wallpaper'

function openAssetDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function saveAssetBlob(key: string, blob: Blob): Promise<void> {
  const db = await openAssetDB()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(blob, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function loadAssetBlob(key: string): Promise<Blob | null> {
  const db = await openAssetDB()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(key)
      req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

export async function deleteAssetBlob(key: string): Promise<void> {
  const db = await openAssetDB()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

type PersistedPrefs = {
  theme: ThemeId
  overrides: CustomThemeOverrides
  mascotVisible: boolean
  mascotRenderer: MascotRendererKind
  live2dModelUrl: string
}

const DEFAULT_PREFS: PersistedPrefs = {
  theme: 'studio',
  overrides: {},
  mascotVisible: true,
  mascotRenderer: 'sprite',
  live2dModelUrl: '',
}

function loadPrefs(): PersistedPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>
    return {
      theme: parsed.theme === 'sakura-glass' || parsed.theme === 'ark-hud' ? parsed.theme : 'studio',
      overrides: parsed.overrides ?? {},
      mascotVisible: parsed.mascotVisible ?? true,
      mascotRenderer:
        parsed.mascotRenderer === 'spine' || parsed.mascotRenderer === 'live2d'
          ? parsed.mascotRenderer
          : 'sprite',
      live2dModelUrl: typeof parsed.live2dModelUrl === 'string' ? parsed.live2dModelUrl : '',
    }
  } catch {
    return DEFAULT_PREFS
  }
}

function savePrefs(prefs: PersistedPrefs) {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage quota errors
  }
}

export function applyThemeToDocument(theme: ThemeId, overrides: CustomThemeOverrides) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-theme', theme)

  if (overrides.accent) {
    root.style.setProperty('--accent', overrides.accent)
    root.style.setProperty('--canvas-selection', overrides.accent)
    root.style.setProperty('--canvas-wall-selected', overrides.accent)
  } else {
    root.style.removeProperty('--accent')
    root.style.removeProperty('--canvas-selection')
    root.style.removeProperty('--canvas-wall-selected')
  }

  if (overrides.glassBlur !== undefined) {
    root.style.setProperty('--glass-blur', `${overrides.glassBlur}px`)
  } else {
    root.style.removeProperty('--glass-blur')
  }

  if (overrides.radiusMd !== undefined) {
    root.style.setProperty('--radius-md', `${overrides.radiusMd}px`)
    root.style.setProperty('--radius-sm', `${Math.max(4, overrides.radiusMd - 4)}px`)
  } else {
    root.style.removeProperty('--radius-md')
    root.style.removeProperty('--radius-sm')
  }
}

type ThemeState = PersistedPrefs & {
  wallpaperUrl: string | null
  setTheme: (theme: ThemeId) => void
  setOverrides: (patch: Partial<CustomThemeOverrides>) => void
  setMascotVisible: (visible: boolean) => void
  setMascotRenderer: (kind: MascotRendererKind) => void
  setLive2dModelUrl: (url: string) => void
  uploadWallpaper: (file: File) => Promise<void>
  clearWallpaper: () => Promise<void>
  hydrateWallpaper: () => Promise<void>
  resetAll: () => Promise<void>
}

const initial = loadPrefs()

export const useThemeStore = create<ThemeState>((set, get) => ({
  ...initial,
  wallpaperUrl: null,

  setTheme: (theme) => {
    const next: PersistedPrefs = {
      theme,
      overrides: get().overrides,
      mascotVisible: get().mascotVisible,
      mascotRenderer: get().mascotRenderer,
      live2dModelUrl: get().live2dModelUrl,
    }
    savePrefs(next)
    applyThemeToDocument(theme, next.overrides)
    set({ theme })
  },

  setOverrides: (patch) => {
    const overrides = { ...get().overrides, ...patch }
    const next: PersistedPrefs = {
      theme: get().theme,
      overrides,
      mascotVisible: get().mascotVisible,
      mascotRenderer: get().mascotRenderer,
      live2dModelUrl: get().live2dModelUrl,
    }
    savePrefs(next)
    applyThemeToDocument(next.theme, overrides)
    set({ overrides })
  },

  setMascotVisible: (mascotVisible) => {
    const state = get()
    savePrefs({
      theme: state.theme,
      overrides: state.overrides,
      mascotVisible,
      mascotRenderer: state.mascotRenderer,
      live2dModelUrl: state.live2dModelUrl,
    })
    set({ mascotVisible })
  },

  setMascotRenderer: (mascotRenderer) => {
    const state = get()
    savePrefs({
      theme: state.theme,
      overrides: state.overrides,
      mascotVisible: state.mascotVisible,
      mascotRenderer,
      live2dModelUrl: state.live2dModelUrl,
    })
    set({ mascotRenderer })
  },

  setLive2dModelUrl: (live2dModelUrl) => {
    const state = get()
    savePrefs({
      theme: state.theme,
      overrides: state.overrides,
      mascotVisible: state.mascotVisible,
      mascotRenderer: state.mascotRenderer,
      live2dModelUrl,
    })
    set({ live2dModelUrl })
  },

  uploadWallpaper: async (file) => {
    await saveAssetBlob(WALLPAPER_KEY, file)
    const prev = get().wallpaperUrl
    if (prev) URL.revokeObjectURL(prev)
    const url = URL.createObjectURL(file)
    set({ wallpaperUrl: url })
  },

  clearWallpaper: async () => {
    await deleteAssetBlob(WALLPAPER_KEY).catch(() => {})
    const prev = get().wallpaperUrl
    if (prev) URL.revokeObjectURL(prev)
    set({ wallpaperUrl: null })
  },

  hydrateWallpaper: async () => {
    if (typeof indexedDB === 'undefined') return
    try {
      const blob = await loadAssetBlob(WALLPAPER_KEY)
      if (blob) {
        const prev = get().wallpaperUrl
        if (prev) URL.revokeObjectURL(prev)
        const url = URL.createObjectURL(blob)
        set({ wallpaperUrl: url })
      }
    } catch {
      // ignore
    }
  },

  resetAll: async () => {
    await get().clearWallpaper()
    savePrefs(DEFAULT_PREFS)
    applyThemeToDocument('studio', {})
    set({ ...DEFAULT_PREFS, wallpaperUrl: null })
  },
}))
