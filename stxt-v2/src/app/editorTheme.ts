// 编辑器语法主题：浅色手写 HighlightStyle + EditorView.theme（零新依赖，
// @lezer/highlight 已在依赖树中，与 oneDark 同源），深色沿用 oneDark 并
// 叠加中性黑 chrome 覆盖（bg #1E1E1E / 边框 #3C3C3C / 强调 #4DA3FF）。
// 浅色配色对齐极简专业色板（GitHub 式沉稳蓝），正文相关色对白底 ≥4.5:1。
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

/** 浅色语法高亮：标题/链接/代码/引用/列表标记等与深色 oneDark 语义对应。 */
export const lightHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "#0550ae", fontWeight: "600" },
  { tag: [tags.heading1, tags.heading2], color: "#0550ae", fontWeight: "700" },
  { tag: tags.link, color: "#0969da", textDecoration: "underline", textUnderlineOffset: "2px" },
  { tag: tags.url, color: "#0969da" },
  { tag: tags.monospace, color: "#116329" },
  { tag: tags.quote, color: "#656d76", fontStyle: "italic" },
  { tag: tags.keyword, color: "#cf222e" },
  { tag: [tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword], color: "#cf222e" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#0a3069" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#0550ae" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "#953800" },
  { tag: [tags.propertyName, tags.attributeName], color: "#116329" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#8250df" },
  { tag: tags.variableName, color: "#1f2328" },
  { tag: [tags.definition(tags.variableName), tags.local(tags.variableName)], color: "#953800" },
  { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator], color: "#656d76" },
  { tag: [tags.comment, tags.meta, tags.documentMeta], color: "#656d76", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "#656d76" },
  { tag: tags.strong, fontWeight: "700", color: "#1f2328" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.contentSeparator, color: "#656d76" },
  { tag: tags.inserted, color: "#116329" },
  { tag: tags.deleted, color: "#cf222e" },
  { tag: tags.changed, color: "#953800" },
  { tag: tags.invalid, color: "#cf222e", textDecoration: "underline wavy" },
]);

/** 浅色编辑器 chrome：白底、克制选区/当前行、窄 gutter。 */
export const lightEditorTheme = EditorView.theme(
  {
    "&": { backgroundColor: "#ffffff", color: "#1f2328" },
    ".cm-content": { caretColor: "#0969da" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#0969da" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "rgba(9, 105, 218, 0.16)",
    },
    ".cm-activeLine": { backgroundColor: "rgba(31, 35, 40, 0.04)" },
    ".cm-gutters": {
      backgroundColor: "#fbfcfd",
      color: "#656d76",
      borderRight: "1px solid #e4e7ec",
    },
    ".cm-activeLineGutter": { backgroundColor: "rgba(31, 35, 40, 0.04)", color: "#1f2328" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "28px" },
    ".cm-foldPlaceholder": {
      backgroundColor: "rgba(9, 105, 218, 0.08)",
      border: "none",
      color: "#656d76",
    },
  },
  { dark: false }
);

/** 深色 chrome 覆盖：把 oneDark 的蓝灰底收敛为 VS Code 式中性黑。 */
export const darkChromeTheme = EditorView.theme(
  {
    "&": { backgroundColor: "#1e1e1e", color: "#d4d4d4" },
    ".cm-content": { caretColor: "#4da3ff" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#4da3ff" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "rgba(77, 163, 255, 0.28)",
    },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.04)" },
    ".cm-gutters": {
      backgroundColor: "#1e1e1e",
      color: "#9d9d9d",
      borderRight: "1px solid #3c3c3c",
    },
    ".cm-activeLineGutter": { backgroundColor: "rgba(255, 255, 255, 0.04)", color: "#d4d4d4" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "28px" },
  },
  { dark: true }
);

/** 按明暗返回编辑器主题扩展（4 处挂载点共用，替代 isDark ? oneDark : []）。 */
export function editorThemeExtension(isDark: boolean): Extension {
  return isDark
    ? [oneDark, darkChromeTheme]
    : [lightEditorTheme, syntaxHighlighting(lightHighlightStyle)];
}
