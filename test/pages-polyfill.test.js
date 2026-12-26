// `browser` is defined by lib/chrome-browser-polyfill.js, and by recent versions of Chrome only when
// it is missing: a page of the extension calling it without loading the polyfill works on the machine
// of a developer and stops with "browser is not defined" in an older Chromium. The viewer shipped that
// way from 1.23.3 to 1.49.0 and displayed a blank tab. Every page whose modules use `browser`, directly
// or through what they import, has to load the polyfill, before them.

/* global URL */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_PATH = fileURLToPath(new URL("..", import.meta.url));
const PAGES_PATH = join(ROOT_PATH, "src", "ui", "pages");
const POLYFILL_PATH = join(ROOT_PATH, "lib", "chrome-browser-polyfill.js");
const SOURCES_PATH = join(ROOT_PATH, "src");
const pages = readdirSync(PAGES_PATH).filter(name => name.endsWith(".html"));

for (const page of pages) {
	const scripts = getScripts(page);
	const scriptIndex = scripts.findIndex(path => usesBrowser(path));
	if (scriptIndex != -1) {
		test(page + " loads the polyfill before the scripts using `browser`", () => {
			const polyfillIndex = scripts.indexOf(POLYFILL_PATH);
			assert.ok(polyfillIndex != -1, "the polyfill is not loaded");
			assert.ok(polyfillIndex < scriptIndex, "the polyfill is loaded too late");
		});
	}
}

test("the scripts of the pages are found", () => {
	assert.ok(getScripts("viewer.html").some(path => usesBrowser(path)));
	assert.ok(getScripts("options.html").some(path => usesBrowser(path)));
});

function getScripts(page) {
	const content = readFileSync(join(PAGES_PATH, page), "utf8");
	return Array.from(content.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g), ([, src]) => src.startsWith("/") ? join(ROOT_PATH, src) : resolve(PAGES_PATH, src));
}

function usesBrowser(path, visited = new Set()) {
	if (visited.has(path) || !path.startsWith(SOURCES_PATH) || !existsSync(path)) {
		return false;
	}
	visited.add(path);
	const content = readFileSync(path, "utf8");
	return /(?<![\w.$"'/-])browser\.\w/.test(content) ||
		Array.from(content.matchAll(/^(?:import|export)\b[^"']*["'](\.[^"']+)["']/gm)).some(([, specifier]) => usesBrowser(resolve(dirname(path), specifier), visited));
}
