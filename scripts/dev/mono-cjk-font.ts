// Generates the square-cornered Mainland Simplified Chinese 2:1 monospace font
// stack into webview/src/fonts/{jetbrains-mono,noto-sans-sc-mono}/:
//   - jetbrains-mono: unmodified latin + latin-ext WOFF2 slices from
//     @fontsource/jetbrains-mono@6.0.2 (SIL OFL 1.1, UPM=1000, advance=600)
//   - noto-sans-sc-mono: deterministic 2:1 monospace derivative of CJK slices
//     from @fontsource/noto-sans-sc@6.0.2 (Source Han Sans SC, SIL OFL 1.1)
//
// Requires uv (fetches fonttools + brotli automatically).
//
//   node scripts/dev/mono-cjk-font.ts
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const JB_PKG = "@fontsource/jetbrains-mono";
const JB_VERSION = "6.0.2";
const JB_FAMILY = "JetBrains Mono";

const NSC_PKG = "@fontsource/noto-sans-sc";
const NSC_VERSION = "6.0.2";
const NSC_FAMILY = "Noto Sans SC";
const NSC_MONO_FAMILY = "Noto Sans SC Mono";

const FONTS_ROOT = path.resolve(import.meta.dirname, "../..", "webview", "src", "fonts");

const JB_FACES = [
  {
    dir: "regular",
    cssFile: "400.css",
    weight: 400,
    style: "normal",
    full: "JetBrains Mono Regular",
    ps: "JetBrainsMono-Regular",
  },
  {
    dir: "medium",
    cssFile: "500.css",
    weight: 500,
    style: "normal",
    full: "JetBrains Mono Medium",
    ps: "JetBrainsMono-Medium",
  },
  {
    dir: "semibold",
    cssFile: "600.css",
    weight: 600,
    style: "normal",
    full: "JetBrains Mono SemiBold",
    ps: "JetBrainsMono-SemiBold",
  },
  {
    dir: "bold",
    cssFile: "700.css",
    weight: 700,
    style: "normal",
    full: "JetBrains Mono Bold",
    ps: "JetBrainsMono-Bold",
  },
  {
    dir: "italic",
    cssFile: "400-italic.css",
    weight: 400,
    style: "italic",
    full: "JetBrains Mono Italic",
    ps: "JetBrainsMono-Italic",
  },
  {
    dir: "medium-italic",
    cssFile: "500-italic.css",
    weight: 500,
    style: "italic",
    full: "JetBrains Mono Medium Italic",
    ps: "JetBrainsMono-MediumItalic",
  },
  {
    dir: "semibold-italic",
    cssFile: "600-italic.css",
    weight: 600,
    style: "italic",
    full: "JetBrains Mono SemiBold Italic",
    ps: "JetBrainsMono-SemiBoldItalic",
  },
  {
    dir: "bold-italic",
    cssFile: "700-italic.css",
    weight: 700,
    style: "italic",
    full: "JetBrains Mono Bold Italic",
    ps: "JetBrainsMono-BoldItalic",
  },
] as const;

const NSC_FACES = [
  {
    dir: "regular",
    cssFile: "400.css",
    sourceWeight: 400,
    weightDescriptor: "400",
    style: "normal",
    italic: false,
    subfamily: "Regular",
  },
  {
    dir: "medium",
    cssFile: "500.css",
    sourceWeight: 500,
    weightDescriptor: "500",
    style: "normal",
    italic: false,
    subfamily: "Medium",
  },
  {
    dir: "semibold",
    cssFile: "600.css",
    sourceWeight: 600,
    weightDescriptor: "600",
    style: "normal",
    italic: false,
    subfamily: "SemiBold",
  },
  {
    dir: "bold",
    cssFile: "700.css",
    sourceWeight: 700,
    weightDescriptor: "700",
    style: "normal",
    italic: false,
    subfamily: "Bold",
  },
  {
    dir: "italic",
    cssFile: "500.css",
    sourceWeight: 500,
    // Covers 400–600 italic in one 5 MB sheared Medium face so oblique CJK
    // never triggers synthetic double-slant or doubles the bundled font size.
    weightDescriptor: "400 600",
    style: "italic",
    italic: true,
    subfamily: "Medium Italic",
  },
] as const;

// Transforms Noto Sans SC WOFF2 slices into exact 2:1 monospace glyphs:
//   - adv == 0: keep 0 (combining marks)
//   - 0 < adv <= 650: advance 600, scale 1.0, horizontally centered
//   - adv > 650: advance 1200, scale 1.06 centered around (adv/2, 380) -> x=600
//   - italic: forward 9° shear around y=380
const PYTHON_TRANSFORM = `
import json
import math
import sys
from concurrent.futures import ProcessPoolExecutor
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

FAMILY = "Noto Sans SC Mono"
CENTER_Y = 380.0
SCALE_WIDE = 1.06
SHEAR = math.tan(math.radians(9.0))
RENAMED_IDS = {1, 2, 4, 6, 16, 17}


def transform_slice(job):
    src_path, dst_path, is_italic, weight, subfamily = job
    font = TTFont(src_path)
    upm = font["head"].unitsPerEm
    if upm != 1000:
        raise ValueError(f"{src_path}: expected unitsPerEm=1000, got {upm}")
    if "glyf" not in font:
        raise ValueError(f"{src_path}: missing glyf table")

    glyf = font["glyf"]
    hmtx = font["hmtx"]
    glyph_order = font.getGlyphOrder()

    new_glyphs = {}
    new_metrics = {}

    for gname in glyph_order:
        adv, _lsb = hmtx.metrics[gname]
        glyph = glyf[gname]

        if adv == 0:
            new_adv = 0
            scale = 1.0
            base_dx = 0.0
            base_dy = 0.0
        elif adv <= 650:
            new_adv = 600
            scale = 1.0
            base_dx = float(round((600 - adv) / 2))
            base_dy = 0.0
        else:
            new_adv = 1200
            scale = SCALE_WIDE
            base_dx = 600.0 - (adv / 2.0) * scale
            base_dy = CENTER_Y * (1.0 - scale)

        if is_italic:
            yx = scale * SHEAR
            tx = base_dx - CENTER_Y * scale * SHEAR
        else:
            yx = 0.0
            tx = base_dx
        ty = base_dy

        has_outline = glyph.numberOfContours != 0
        if has_outline:
            pen = TTGlyphPen(None)
            tpen = TransformPen(pen, (scale, 0.0, yx, scale, tx, ty))
            if glyph.isComposite():
                rec = DecomposingRecordingPen(glyf)
                glyph.draw(rec, glyf)
                rec.replay(tpen)
            else:
                glyph.draw(tpen, glyf)
            transformed = pen.glyph()
            new_glyphs[gname] = transformed
        else:
            new_glyphs[gname] = glyph
            new_metrics[gname] = (new_adv, 0)

        if has_outline:
            # Delay recalcBounds until new_glyphs are installed below.
            new_metrics[gname] = (new_adv, None)

    for gname, new_glyph in new_glyphs.items():
        glyf[gname] = new_glyph
        new_adv, lsb = new_metrics[gname]
        if lsb is None:
            new_glyph.recalcBounds(glyf)
            lsb = new_glyph.xMin
        hmtx.metrics[gname] = (new_adv, lsb)

    name_table = font["name"]
    name_table.names = [r for r in name_table.names if r.nameID not in RENAMED_IDS]
    style_name = "Italic" if is_italic else ("Bold" if weight == 700 else "Regular")
    ps_name = f"NotoSansSCMono-{subfamily.replace(' ', '')}"
    for name_id, value in (
        (1, FAMILY),
        (2, style_name),
        (4, f"{FAMILY} {subfamily}"),
        (6, ps_name),
        (16, FAMILY),
        (17, subfamily),
    ):
        name_table.setName(value, name_id, 3, 1, 0x0409)

    font["OS/2"].usWeightClass = weight
    if is_italic:
        font["post"].italicAngle = -9.0
        font["head"].macStyle |= 0x02
        font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~0x40) | 0x01

    font.flavor = "woff2"
    font.save(dst_path)
    return dst_path


def main():
    jobs = json.loads(sys.stdin.read())
    with ProcessPoolExecutor() as pool:
        for _ in pool.map(transform_slice, jobs):
            pass


if __name__ == "__main__":
    main()
`;

interface TransformJob {
  srcPath: string;
  dstPath: string;
  italic: boolean;
  weight: number;
  subfamily: string;
}

function readProp(block: string, prop: string, context: string): string {
  const match = new RegExp(`\\b${prop}:\\s*([^;]+);`).exec(block);
  if (!match) throw new Error(`${context}: missing ${prop}`);
  return match[1].trim();
}

function readFaceProperties(block: string, context: string) {
  return {
    family: readProp(block, "font-family", context).replace(/^['"]|['"]$/g, ""),
    style: readProp(block, "font-style", context),
    weight: readProp(block, "font-weight", context),
    src: readProp(block, "src", context),
    unicodeRange: readProp(block, "unicode-range", context),
  };
}

function normalize(text: string): string {
  return `${text.replaceAll("\r\n", "\n").trimEnd()}\n`;
}

function maxCodePointInRange(unicodeRange: string, context: string): number {
  let max = -1;
  for (const part of unicodeRange.split(",")) {
    const match = /^\s*U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?\s*$/.exec(part);
    if (!match) throw new Error(`${context}: invalid unicode-range token "${part.trim()}"`);
    const end = Number.parseInt(match[2] ?? match[1], 16);
    if (end > max) max = end;
  }
  if (max < 0) throw new Error(`${context}: empty unicode-range`);
  return max;
}

function readPackage(tempRoot: string, pkg: string, expectedVersion: string): string {
  const pkgDir = path.join(tempRoot, "node_modules", ...pkg.split("/"));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
  };
  if (pkgJson.name !== pkg || pkgJson.version !== expectedVersion) {
    throw new Error(
      `expected ${pkg}@${expectedVersion}, got ${String(pkgJson.name)}@${String(pkgJson.version)}`,
    );
  }
  return pkgDir;
}

if (process.argv.length > 2) {
  throw new Error("usage: node scripts/dev/mono-cjk-font.ts");
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cjk-font-"));
try {
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      tempRoot,
      "--no-save",
      `${JB_PKG}@${JB_VERSION}`,
      `${NSC_PKG}@${NSC_VERSION}`,
    ],
    { stdio: "inherit" },
  );

  // Part A: pure unmodified JetBrains Mono (latin + latin-ext only).
  const jbPkgDir = readPackage(tempRoot, JB_PKG, JB_VERSION);
  const jbOut = path.join(FONTS_ROOT, "jetbrains-mono");
  fs.rmSync(jbOut, { recursive: true, force: true });

  for (const face of JB_FACES) {
    const srcCssPath = path.join(jbPkgDir, face.cssFile);
    const srcCss = fs.readFileSync(srcCssPath, "utf8");
    const faceOut = path.join(jbOut, face.dir);
    fs.mkdirSync(faceOut, { recursive: true });

    const blocks = [...srcCss.matchAll(/@font-face\s*\{([^}]+)\}/g)];
    if (!blocks.length) throw new Error(`${srcCssPath}: no @font-face rules found`);

    const local = [face.full, face.ps].map((name) => `local("${name}")`).join(",");
    const rules = [
      `/* Generated by scripts/dev/mono-cjk-font.ts from ${JB_PKG}@${JB_VERSION} */`,
      "",
    ];
    const copied = new Set<string>();
    const keepPattern = new RegExp(
      `^jetbrains-mono-(latin|latin-ext)-${face.weight}-${face.style}\\.woff2$`,
    );

    for (const [index, [, block]] of blocks.entries()) {
      const ctx = `${JB_PKG}/${face.cssFile}#${index + 1}`;
      const { family, style, weight, src, unicodeRange } = readFaceProperties(block, ctx);

      if (family !== JB_FAMILY) throw new Error(`${ctx}: unexpected font-family ${family}`);
      if (style !== face.style) throw new Error(`${ctx}: unexpected font-style ${style}`);
      if (weight !== String(face.weight)) {
        throw new Error(`${ctx}: unexpected font-weight ${weight}`);
      }

      const urlMatch = /url\(\s*['"]?([^'")]+?\.woff2)['"]?\s*\)/i.exec(src);
      if (!urlMatch) throw new Error(`${ctx}: missing .woff2 url in src: ${src}`);

      const relSlice = urlMatch[1];
      const fileName = path.basename(relSlice);
      if (!keepPattern.test(fileName)) continue;

      if (!copied.has(fileName)) {
        fs.copyFileSync(path.join(jbPkgDir, relSlice), path.join(faceOut, fileName));
        copied.add(fileName);
      }

      rules.push(
        `@font-face{font-family:"${JB_FAMILY}";src:${local},url("./${fileName}") format("woff2");font-style:${face.style};font-display:swap;font-weight:${face.weight};unicode-range:${unicodeRange};}`,
      );
    }

    if (copied.size !== 2) {
      throw new Error(`${JB_PKG}/${face.cssFile}: expected 2 slices, extracted ${copied.size}`);
    }

    fs.writeFileSync(path.join(faceOut, "result.css"), `${rules.join("\n")}\n`);
    console.log(`jetbrains-mono/${face.dir}: ${copied.size} slices`);
  }

  fs.writeFileSync(
    path.join(jbOut, "LICENSE"),
    normalize(fs.readFileSync(path.join(jbPkgDir, "LICENSE"), "utf8")),
  );

  // Part B: sharp, square-cornered Noto Sans SC Mono (CJK slices only).
  const nscPkgDir = readPackage(tempRoot, NSC_PKG, NSC_VERSION);
  const nscOut = path.join(FONTS_ROOT, "noto-sans-sc-mono");
  fs.rmSync(nscOut, { recursive: true, force: true });

  const jobs: TransformJob[] = [];
  const skipLatinFile = /^noto-sans-sc-(latin|latin-ext)-/;

  for (const face of NSC_FACES) {
    const srcCssPath = path.join(nscPkgDir, face.cssFile);
    const srcCss = fs.readFileSync(srcCssPath, "utf8");
    const faceOut = path.join(nscOut, face.dir);
    fs.mkdirSync(faceOut, { recursive: true });

    const blocks = [...srcCss.matchAll(/@font-face\s*\{([^}]+)\}/g)];
    if (!blocks.length) throw new Error(`${srcCssPath}: no @font-face rules found`);

    const rules = [
      `/* Generated by scripts/dev/mono-cjk-font.ts from ${NSC_PKG}@${NSC_VERSION} */`,
      "",
    ];
    const scheduled = new Set<string>();

    for (const [index, [, block]] of blocks.entries()) {
      const ctx = `${NSC_PKG}/${face.cssFile}#${index + 1}`;
      const { family, style, weight, src, unicodeRange } = readFaceProperties(block, ctx);

      if (family !== NSC_FAMILY) throw new Error(`${ctx}: unexpected font-family ${family}`);
      if (style !== "normal") throw new Error(`${ctx}: unexpected font-style ${style}`);
      if (weight !== String(face.sourceWeight)) {
        throw new Error(`${ctx}: unexpected font-weight ${weight}`);
      }

      const urlMatch = /url\(\s*['"]?([^'")]+?\.woff2)['"]?\s*\)/i.exec(src);
      if (!urlMatch) throw new Error(`${ctx}: missing .woff2 url in src: ${src}`);

      const relSlice = urlMatch[1];
      const fileName = path.basename(relSlice);
      if (skipLatinFile.test(fileName)) continue;
      if (maxCodePointInRange(unicodeRange, ctx) < 0x2000) continue;

      if (!scheduled.has(fileName)) {
        jobs.push({
          srcPath: path.join(nscPkgDir, relSlice),
          dstPath: path.join(faceOut, fileName),
          italic: face.italic,
          weight: face.sourceWeight,
          subfamily: face.subfamily,
        });
        scheduled.add(fileName);
      }

      // Omit local(...) so browsers always load the 2:1 transformed slices
      // instead of falling back to a proportional local Noto Sans SC install.
      rules.push(
        `@font-face{font-family:"${NSC_MONO_FAMILY}";src:url("./${fileName}") format("woff2");font-style:${face.style};font-display:swap;font-weight:${face.weightDescriptor};unicode-range:${unicodeRange};}`,
      );
    }

    if (!scheduled.size) {
      throw new Error(`${NSC_PKG}/${face.cssFile}: no matching CJK .woff2 slices extracted`);
    }

    fs.writeFileSync(path.join(faceOut, "result.css"), `${rules.join("\n")}\n`);
    console.log(`noto-sans-sc-mono/${face.dir}: ${scheduled.size} slices`);
  }

  console.log(`Transforming ${jobs.length} Noto Sans SC Mono slices via fonttools...`);
  const scriptPath = path.join(tempRoot, "transform.py");
  fs.writeFileSync(scriptPath, PYTHON_TRANSFORM);
  const payload = JSON.stringify(
    jobs.map((job) => [job.srcPath, job.dstPath, job.italic, job.weight, job.subfamily]),
  );
  execFileSync("uv", ["run", "--with", "fonttools", "--with", "brotli", "python3", scriptPath], {
    input: payload,
    stdio: ["pipe", "inherit", "inherit"],
    maxBuffer: 10 * 1024 * 1024,
  });

  fs.writeFileSync(
    path.join(nscOut, "LICENSE"),
    normalize(fs.readFileSync(path.join(nscPkgDir, "LICENSE"), "utf8")),
  );
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
