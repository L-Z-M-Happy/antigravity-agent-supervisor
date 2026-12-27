// Only canonical SemVer strings go into a release URL or a package-manager
// argument. Build labels, ranges, channels and tags are not install targets.
const format = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
export function validVersion(version: string): boolean {
  if (typeof version !== 'string' || version.length > 96) return false;
  const match = format.exec(version);
  return !!match && match[0] === version && !match[4]?.split('.').some(id => /^0\d+$/.test(id));
}

export function compareVersions(a: string, b: string): number {
  if (!validVersion(a) || !validVersion(b)) throw new Error('版本号格式不正确。');
  const left = format.exec(a)!;
  const right = format.exec(b)!;
  const compare = (x: string, y: string) => {
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx && x.length !== y.length) return x.length - y.length;
    return x === y ? 0 : x < y ? -1 : 1;
  };
  for (let i = 1; i <= 3; i++) {
    const difference = compare(left[i], right[i]);
    if (difference) return difference;
  }
  if (!left[4] || !right[4]) return Number(!left[4]) - Number(!right[4]);
  const x = left[4].split('.'), y = right[4].split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const difference = compare(x[i], y[i]);
    if (difference) return difference;
  }
  return x.length - y.length;
}
