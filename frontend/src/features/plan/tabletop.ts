// A vendor integration changes device control, never where a lamp can sit.
export const tableLamps = new Set(['desk_lamp', 'lamp', 'mijia_desk_lamp', 'homekit_desk_lamp'])
export const tableSurfaces = new Set(['desk', 'table'])
export const isTableLamp = (key: string) => tableLamps.has(key)
export const isTableObject = (key: string) =>
  isTableLamp(key) || key === 'mijia_sensor_th' || key === 'mijia_sensor_lux'
export const isTable = (key: string) => tableSurfaces.has(key)
