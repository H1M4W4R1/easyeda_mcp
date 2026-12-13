/** PCB primitive API values are always mil, regardless of the editor display unit. */
export const MM_PER_MIL = 0.0254;
export const mmToMil = (value: number): number => value / MM_PER_MIL;
export const milToMm = (value: number): number => value * MM_PER_MIL;
export const optionalMilToMm = (value: number | undefined): number | undefined =>
  value === undefined ? undefined : milToMm(value);
export const optionalMmToMil = (value: number | undefined): number | undefined =>
  value === undefined ? undefined : mmToMil(value);

export function pointsToMil(points: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  return points.map(({ x, y }) => ({ x: mmToMil(x), y: mmToMil(y) }));
}

/** Convert only known length fields, preserving names, layers, flags and impedance. */
export function lengthPropertiesToMil<T extends object>(properties: T, keys: readonly string[]): T {
  return Object.fromEntries(
    Object.entries(properties).map(([key, value]) => [
      key,
      keys.includes(key) && typeof value === "number" ? mmToMil(value) : value
    ])
  ) as T;
}
