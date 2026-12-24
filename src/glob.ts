/** `**`, `*`, `?` and `{a,b}`. Brackets are plain text, because route files use them: `[slug].tsx`. */
function toRegExp(glob: string): RegExp {
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|\{[^{}]*\}|[.+^$()|[\]\\{}]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    if (token.length > 1) return `(?:${token.slice(1, -1).split(",").map((part) => toRegExp(part).source.slice(1, -1)).join("|")})`;
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`);
}

/** True for a path that matches some glob and no glob that starts with "!". */
export function matcher(globs: string[]): (path: string) => boolean {
  const include = globs.filter((g) => !g.startsWith("!")).map(toRegExp);
  const exclude = globs.filter((g) => g.startsWith("!")).map((g) => toRegExp(g.slice(1)));
  return (path) => (!include.length || include.some((r) => r.test(path))) && !exclude.some((r) => r.test(path));
}
