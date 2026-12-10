import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, it } from "vitest";
import uiZen from "../../docs/UI_ZEN.md?raw";
import usageCss from "../src/usage/UsageDashboard.css?raw";
import usageOverviewCss from "../src/usage/UsageOverview.css?raw";

// Constructable stylesheets ignore @import, so expand the two CSS entry points
// in cascade order before inspecting their rules.
function stylesheet(path: string): string {
  const file = resolve(import.meta.dirname, path);
  return readFileSync(file, "utf8").replaceAll(/@import "\.\/([^"]+)";/g, (_, relative: string) =>
    stylesheet(resolve(dirname(file), relative)),
  );
}

function parseSheet(source: string) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(source);
  return Array.from(sheet.cssRules);
}

function* styleRules(rules: Iterable<CSSRule>): Iterable<CSSStyleRule> {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) yield rule;
    if ("cssRules" in rule) yield* styleRules(rule.cssRules as CSSRuleList);
  }
}

const rules = parseSheet(stylesheet("../src/styles.css"));
const boardParsed = parseSheet(stylesheet("../src/project/BoardPage.css"));
const usageParsed = [...parseSheet(usageCss), ...parseSheet(usageOverviewCss)];
const componentRules = [...styleRules(rules)].filter((r) => !r.selectorText.startsWith(":root"));
const boardRules = [...styleRules(boardParsed)];
const usageRules = [...styleRules(usageParsed)];

it("defines an ordered type scale that components consume and phones enlarge", () => {
  const root = (rules: Iterable<CSSRule>) =>
    [...styleRules(rules)].find((rule) => rule.selectorText === ":root")!.style;
  const desktop = root(rules);
  const mobile = rules.find(
    (rule): rule is CSSMediaRule =>
      rule instanceof CSSMediaRule &&
      rule.conditionText === "(max-width: 768px), (max-height: 500px)",
  );
  expect(mobile).toBeDefined();
  const phone = root(mobile!.cssRules);
  let previous = [Infinity, Infinity];
  for (const name of ["--fs-name", "--fs-text", "--fs-meta", "--fs-tag"]) {
    const [base, step] = [desktop, phone].map((style) => {
      const value = style.getPropertyValue(name);
      expect(value, name).toMatch(/^\d+px$/);
      return parseFloat(value);
    });
    expect(base, name).toBeGreaterThan(0);
    expect(step, name).toBeGreaterThan(base);
    expect(base, name).toBeLessThan(previous[0]);
    expect(step, name).toBeLessThan(previous[1]);
    expect(
      componentRules.some(({ style }) => style.cssText.includes(`var(${name})`)),
      name,
    ).toBe(true);
    previous = [base, step];
  }
});

it("keeps documented control and surface selectors present in the stylesheet", () => {
  const documented = [...uiZen.matchAll(/`(\.[\w-]+(?:\s+\.[\w-]+)*)`/g)].flatMap((match) =>
    match[1].split(/\s+/),
  );
  expect(documented).toEqual(
    expect.arrayContaining([".btn-inline", ".side-panel", ".dialog", ".bp-chip"]),
  );
  const classes = new Set(
    [...componentRules, ...boardRules, ...usageRules].flatMap(
      ({ selectorText }) => selectorText.match(/\.[\w-]+/g) ?? [],
    ),
  );
  for (const name of new Set(documented)) expect(classes.has(name), name).toBe(true);
});

it("keeps Board and Usage fallback shells and their shared controls eager", () => {
  const selectors = (rules: CSSStyleRule[]) =>
    new Set(rules.flatMap(({ selectorText }) => selectorText.split(/,\s*/)));
  const eager = selectors(componentRules);
  const board = selectors(boardRules);
  const usage = selectors(usageRules);
  for (const selector of [
    ".board-overlay",
    ".board-page",
    ".bp-head",
    ".bp-name",
    ".bp-empty",
    ".bp-views",
    ".bp-chip",
    ".issue-ref",
    ".bn-caret",
  ]) {
    expect(eager.has(selector), selector).toBe(true);
    expect(board.has(selector) || usage.has(selector), selector).toBe(false);
  }
  for (const selector of [".bp-cards", ".bp-graph", ".bp-detail", ".bn-tree"]) {
    expect(board.has(selector), selector).toBe(true);
    expect(eager.has(selector), selector).toBe(false);
  }
  for (const selector of [".usage-kpis", ".usage-chart", ".usage-rank-split", ".usage-scroll"]) {
    expect(usage.has(selector), selector).toBe(true);
    expect(eager.has(selector), selector).toBe(false);
  }
});

it("uses semantic size tokens for Usage text except the responsive KPI figure", () => {
  const usage = [...componentRules, ...usageRules].filter(({ selectorText }) =>
    selectorText.includes(".usage-"),
  );
  const hero = ".usage-kpis .usage-kpi-val";
  expect(usage.some(({ selectorText }) => selectorText === hero)).toBe(true);
  const sized = usage.filter(({ style }) => style.getPropertyValue("font-size"));
  expect(sized.length).toBeGreaterThan(1);
  for (const { selectorText, style } of sized) {
    const size = style.getPropertyValue("font-size");
    if (selectorText === hero) {
      expect(size).toBe("clamp(16px, 3vw, 21px)");
      expect(style.getPropertyValue("font-variant-numeric")).toBe("tabular-nums");
    } else expect(size, selectorText).toMatch(/^(?:inherit|var\(--fs-(?:name|text|meta|tag)\))$/);
  }
});

it("removes the inner tint only inside already-tinted subagent containers", () => {
  const styleFor = (selector: string) =>
    componentRules.find((rule) =>
      rule.selectorText
        .split(",")
        .map((s) => s.trim())
        .includes(selector),
    )?.style;
  // The shorthand can serialize a transparent background as `none`.
  for (const selector of [".subagent-item .subagent-item", ".subagent-details .subagent-prompt"]) {
    const style = styleFor(selector);
    expect(style?.getPropertyValue("background-color"), selector).toBe("transparent");
    expect(style?.getPropertyValue("background-image"), selector).toBe("none");
  }
  expect(styleFor(".ap-session")?.getPropertyValue("background")).toBe("var(--bg-primary)");
  expect(styleFor(".ap-work")?.getPropertyValue("background")).toBe("var(--bg-secondary)");
});

it("keeps shared UI styles independent of product surfaces", () => {
  const dir = resolve(import.meta.dirname, "../src/ui");
  const privateSelector =
    /\.(?:ap-|bi-|bn-|bp-|composer-|dialog-|event-|message-|sidebar-|subagent-|ws-)/;
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".css"))) {
    for (const { selectorText } of styleRules(parseSheet(stylesheet(resolve(dir, file))))) {
      expect(selectorText, file).not.toMatch(privateSelector);
    }
  }
});

it("enforces z-layer tokens, landscape phone media parity, and clean :is() nesting", () => {
  function* allRules(list: Iterable<CSSRule>): Iterable<CSSRule> {
    for (const rule of list) {
      yield rule;
      if ("cssRules" in rule) yield* allRules(rule.cssRules as CSSRuleList);
    }
  }
  for (const rule of allRules([...rules, ...boardParsed, ...usageParsed])) {
    if (rule instanceof CSSMediaRule && rule.conditionText.includes("(max-width: 768px)")) {
      expect(rule.conditionText).toContain("(max-height: 500px)");
    }
    if (!(rule instanceof CSSStyleRule)) continue;
    for (const [, pre, args] of rule.selectorText.matchAll(
      /([^,{]+?)(?:\s*>\s*|\s+)?:is\(([^()]+)\)/g,
    )) {
      const classes = new Set(pre.match(/\.[\w-]+/g));
      for (const c of args.match(/\.[\w-]+/g) ?? [])
        expect(classes.has(c), rule.selectorText).toBe(false);
    }
    const z = rule.style.getPropertyValue("z-index").trim();
    if (z && !rule.selectorText.startsWith(":root")) {
      const n = Number(z);
      if (!Number.isNaN(n)) expect(Math.abs(n), rule.selectorText).toBeLessThanOrEqual(3);
      else
        expect(z, rule.selectorText).toMatch(
          /^(?:auto|var\(--z-[\w-]+\)|calc\(var\(--z-[\w-]+\)[^)]*\))$/,
        );
    }
  }
});
