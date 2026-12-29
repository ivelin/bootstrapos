/** In-memory archived board slugs for tests and the memory admin store. Hosted SQL is source of truth. */

const archivedSlugMemory = new Set<string>();

export function rememberArchivedSlug(slug: string, archived: boolean): void {
  const key = slug.trim().toLowerCase();
  if (!key) return;
  if (archived) archivedSlugMemory.add(key);
  else archivedSlugMemory.delete(key);
}

export function isRememberedArchivedSlug(slug: string): boolean {
  return archivedSlugMemory.has(slug.trim().toLowerCase());
}

export function rememberedArchivedSlugs(): Set<string> {
  return archivedSlugMemory;
}

export function clearRememberedArchivedSlugs(): void {
  archivedSlugMemory.clear();
}

export function filterArchivedLabels(labels: readonly string[], includeArchived = false): string[] {
  if (includeArchived) return [...labels];
  return labels.filter((slug) => !isRememberedArchivedSlug(slug));
}
