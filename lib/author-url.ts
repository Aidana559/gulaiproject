const letters: Record<string, string> = {
  а:"a", б:"b", в:"v", г:"g", д:"d", е:"e", ё:"yo", ж:"zh", з:"z", и:"i", й:"y", к:"k", л:"l", м:"m", н:"n", о:"o", п:"p", р:"r", с:"s", т:"t", у:"u", ф:"f", х:"kh", ц:"ts", ч:"ch", ш:"sh", щ:"shch", ъ:"", ы:"y", ь:"", э:"e", ю:"yu", я:"ya", ә:"a", ғ:"gh", қ:"q", ң:"ng", ө:"o", ұ:"u", ү:"u", һ:"h", і:"i"
};

export function authorSlug(name: string): string {
  return Array.from(name.trim().toLowerCase(), c => letters[c] ?? c)
    .join("").normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "author";
}

export function authorHref(name: string): string {
  const original = name.trim();
  const slug = authorSlug(original);
  const bytes = new TextEncoder().encode(original);
  const token = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `/author/${slug}~${token}`;
}

export function authorFromSegment(segment: string): string | null {
  const match = /^([a-z0-9-]+)~([0-9a-f]+)$/.exec(segment);
  if (!match || match[2].length % 2) return null;
  try {
    const bytes = Uint8Array.from(match[2].match(/../g) ?? [], x => parseInt(x, 16));
    const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return name && authorHref(name) === `/author/${segment}` ? name : null;
  } catch {
    return null;
  }
}
