/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/**
 * Keeps the styles in one layer: a rule wins because of where it belongs, not because its file
 * happens to load last. ARCHITECTURE.md (6b, "Styles") says which file owns what.
 */
const STYLES = join(process.cwd(), "src/styles");
const read = (file: string) => readFileSync(join(STYLES, file), "utf8");
const loaded = [...readFileSync(join(STYLES, "../main.tsx"), "utf8").matchAll(/import "\.\/styles\/([\w-]+\.css)"/g)].map((m) => m[1]);
const files = loaded.flatMap((file) => [file, ...[...read(file).matchAll(/@import\s+(?:url\()?["']\.\/([^"']+)["']/g)].map((m) => join(dirname(file), m[1]).replace(/\\/g, "/"))]);

/** Every declaration, with the file it is in and the @media around it. */
const declarations = files.flatMap((file) => {
  const out: { file: string; line: number; selectors: string[]; context: string; prop: string; value: string }[] = [];
  postcss.parse(read(file)).walkDecls((d) => {
    const rule = d.parent as Rule;
    if (rule.type !== "rule") return;
    const around: string[] = [];
    for (let p = rule.parent; p && p.type === "atrule"; p = p.parent as typeof p) around.unshift(`@${(p as postcss.AtRule).name} ${(p as postcss.AtRule).params}`);
    if (around.some((a) => a.includes("keyframes"))) return;
    out.push({ file, line: d.source!.start!.line, selectors: rule.selectors.map((s) => s.replace(/\s+/g, " ")), context: around.join(" "), prop: d.prop, value: d.value });
  });
  return out;
});

describe("styles", () => {
  it("load the foundations first and the viewing modes last, with nothing in between that overrides", () => {
    expect(loaded.slice(0, 2)).toEqual(["base.css", "surfaces.css"]);
    expect(loaded.at(-1)).toBe("modes.css");
    for (const file of files) expect(existsSync(join(STYLES, file)), file).toBe(true);
  });

  it("keep the new look's shared sheets to the new look", () => {
    const own = /\.new-look|^\.over-picture|^\.(screen-mark|launch-screen|auth-|nt-sheet)|^:is\(\.nt-sheet, \.nd\)/;
    const stray = declarations.filter((d) => /^look-(base|pages|popups)\.css$/.test(d.file)).flatMap((d) => d.selectors.filter((s) => !own.test(s)).map((s) => `${d.file}:${d.line} ${s}`));
    expect([...new Set(stray)]).toEqual([]);
  });

  it("set each property of a selector in one file only", () => {
    // A shorthand clashes with its parts too: `background` in one file, `background-color` in another.
    const overlap = (a: string, b: string) => a === b || (/^(background|border|font|padding|margin|inset|transition|animation|flex|grid|overflow)$/.test(a) && b.startsWith(`${a}-`) && b !== "border-radius");
    const seen = new Map<string, { file: string; prop: string }[]>();
    const clashes: string[] = [];
    for (const d of declarations) {
      if (d.file === "modes.css") continue;
      for (const s of d.selectors) {
        const key = `${d.context} ${s}`.trim();
        const set = seen.get(key) ?? seen.set(key, []).get(key)!;
        const other = set.find((o) => o.file !== d.file && (overlap(o.prop, d.prop) || overlap(d.prop, o.prop)));
        if (other) clashes.push(`${key}: ${other.prop} in ${other.file}, ${d.prop} in ${d.file}:${d.line}`);
        set.push({ file: d.file, prop: d.prop });
      }
    }
    expect(clashes).toEqual([]);
  });

  it("take the stacking order from the --z-* ladder", () => {
    const names = new Set([...read("base.css").matchAll(/^\s*(--z-[\w-]+):/gm)].map((m) => m[1]));
    const wrong = declarations
      .filter((d) => d.prop === "z-index" && !d.selectors[0].startsWith("::view-transition"))
      .filter((d) => {
        const token = d.value.match(/^var\((--z-[\w-]+)\)$/);
        return token ? !names.has(token[1]) : !(Math.abs(Number(d.value)) <= 10 || d.value === "auto");
      })
      .map((d) => `${d.file}:${d.line} ${d.selectors[0]} { z-index: ${d.value} }`);
    expect(wrong).toEqual([]);
  });
});
