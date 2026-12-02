import type { MijiaCloudDevice, MijiaCloudRegion } from '../../api/client.ts'

export const MIJIA_REGIONS: ReadonlyArray<{ value: MijiaCloudRegion; label: string }> = [
  { value: 'cn', label: '中国大陆 (cn)' },
  { value: 'sg', label: '新加坡 (sg)' },
  { value: 'us', label: '美国 (us)' },
  { value: 'de', label: '德国 (de)' },
  { value: 'ru', label: '俄罗斯 (ru)' },
]

/**
 * 过滤米家扫码返回的候选设备列表。
 *
 * 默认优先展示带局域网 IP 的灯具设备；当 showAll 为 true 或没有符合条件的灯具时，
 * 允许展示全部设备，避免新/冷门型号台灯被误过滤。
 */
export function filterMijiaDevices(
  devices: ReadonlyArray<MijiaCloudDevice>,
  showAll: boolean,
): { visible: MijiaCloudDevice[]; hiddenCount: number; fallbackAll: boolean } {
  if (showAll) {
    return { visible: [...devices], hiddenCount: 0, fallbackAll: false }
  }
  const lanLights = devices.filter((d) => d.isLight && d.ip.trim() !== '')
  if (lanLights.length === 0) {
    return { visible: [...devices], hiddenCount: 0, fallbackAll: devices.length > 0 }
  }
  return {
    visible: lanLights,
    hiddenCount: devices.length - lanLights.length,
    fallbackAll: false,
  }
}
