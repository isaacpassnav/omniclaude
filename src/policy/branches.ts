/** ¿La rama es la base o coincide con una protegida? Los patrones admiten "*". */
export function isProtectedBranch(branch: string | null, base: string, patterns: readonly string[] = []): boolean {
  if (branch === null) return false;
  const name = branch.replace(/^refs\/heads\//, '');
  if (name === base) return true;
  return patterns.some((p) => {
    const re = p
      .split('*')
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${re}$`).test(name);
  });
}
