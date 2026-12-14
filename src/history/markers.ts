// 128 ticks span 1280 CSS pixels, more than a full rail. Overscan a
// group in each direction and preserve native focus and pointer capture.
export const markerGroupSize = 128;
export const markerHeight = 10;
export const markerLimit = 8 * markerGroupSize;

export function markerGroups(length: number, top: number, retained: number[]) {
  if (length <= markerLimit) {
    return Array.from({ length: Math.ceil(length / markerGroupSize) }, (_, i) => i * markerGroupSize);
  }
  const group = (i: number) => Math.floor(i / markerGroupSize) * markerGroupSize;
  const start = group(top);
  const visible = [0, group(length - 1), start - markerGroupSize, start, start + markerGroupSize, ...retained.map(group)];
  return [...new Set(visible.filter(i => i >= 0 && i < length))].sort((a, b) => a - b);
}
