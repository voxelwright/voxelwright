// render.mjs LANGS and THEMES, imported one by one so the bundle holds no others (test/live.test.mjs keeps them the same).
import lang_ts from "shiki/langs/ts.mjs";
import lang_tsx from "shiki/langs/tsx.mjs";
import lang_js from "shiki/langs/js.mjs";
import lang_jsx from "shiki/langs/jsx.mjs";
import lang_json from "shiki/langs/json.mjs";
import lang_bash from "shiki/langs/bash.mjs";
import lang_shell from "shiki/langs/shell.mjs";
import lang_html from "shiki/langs/html.mjs";
import lang_css from "shiki/langs/css.mjs";
import lang_md from "shiki/langs/md.mjs";
import lang_yaml from "shiki/langs/yaml.mjs";
import lang_toml from "shiki/langs/toml.mjs";
import lang_rust from "shiki/langs/rust.mjs";
import lang_python from "shiki/langs/python.mjs";
import lang_glsl from "shiki/langs/glsl.mjs";
import lang_wgsl from "shiki/langs/wgsl.mjs";
import lang_diff from "shiki/langs/diff.mjs";
import lang_sql from "shiki/langs/sql.mjs";
import theme_github_light from "shiki/themes/github-light.mjs";
import theme_github_dark from "shiki/themes/github-dark.mjs";
import theme_everforest_dark from "shiki/themes/everforest-dark.mjs";

export const LANG_MODULES = { ts: lang_ts, tsx: lang_tsx, js: lang_js, jsx: lang_jsx, json: lang_json, bash: lang_bash, shell: lang_shell, html: lang_html, css: lang_css, md: lang_md, yaml: lang_yaml, toml: lang_toml, rust: lang_rust, python: lang_python, glsl: lang_glsl, wgsl: lang_wgsl, diff: lang_diff, sql: lang_sql };
export const THEME_MODULES = { "github-light": theme_github_light, "github-dark": theme_github_dark, "everforest-dark": theme_everforest_dark };
