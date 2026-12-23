// The highlighter the build has (generator/markdown.mjs), for a browser: the same grammars and themes,
// matched by the browser's own regular expressions, since the editor's CSP allows no WebAssembly.
// test/live.test.mjs checks both colour code alike.
import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { LANG_MODULES, THEME_MODULES } from "./publish-langs.mjs";

export const load = () => createHighlighterCore({ langs: Object.values(LANG_MODULES), themes: Object.values(THEME_MODULES), engine: createJavaScriptRegexEngine() });
