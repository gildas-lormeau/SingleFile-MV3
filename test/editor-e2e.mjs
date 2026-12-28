/* eslint-disable no-console */
/* global process, URL, setTimeout, TextDecoder, Buffer */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { cdp, getTargets, options } from "simple-cdp";

const EXTENSION_PATH = process.env.SF_EXTENSION_PATH || resolve(new URL("..", import.meta.url).pathname);
const SERVICE_WORKER_PATH = "/" + JSON.parse(readFileSync(join(EXTENSION_PATH, "manifest.json"), "utf8")).background.service_worker;
const FIXTURES_PATH = new URL("../node_modules/single-file-core/test/fixtures/", import.meta.url).pathname;
const FIXTURE_PATH = process.env.SF_FIXTURE_PATH || join(FIXTURES_PATH, "multi-page.zip.html");
const SINGLE_PAGE_FIXTURE_PATH = process.env.SF_SINGLE_PAGE_FIXTURE_PATH || join(FIXTURES_PATH, "single-page.zip.html");
const DEDUP_FIXTURE_PATH = process.env.SF_DEDUP_FIXTURE_PATH || join(FIXTURES_PATH, "multi-page-dedup.zip.html");
const DIGEST_FIXTURE_PATH = process.env.SF_DIGEST_FIXTURE_PATH || join(FIXTURES_PATH, "classic-digest.html");
const NESTING_FIXTURE_PATH = new URL("fixtures/nesting.zip.html", import.meta.url).pathname;
const ZIP_MODULE_URL = new URL("../node_modules/single-file-core/vendor/zip/zip.js", import.meta.url).href;
const FILENAME_CAPTURE_SCRIPT = "(() => {" +
	"if (!window.__sendMessagePatched) {" +
	"window.__sendMessagePatched = true;" +
	"const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);" +
	"chrome.runtime.sendMessage = (...args) => {" +
	"const message = args[0];" +
	"if (message && message.method == \"downloads.download\" && message.filename) {" +
	"window.__savedFilename = message.filename;" +
	"}" +
	"return sendMessage(...args);" +
	"};" +
	"}" +
	"window.__savedFilename = undefined;" +
	"})()";
// Records the hash the editor sends for the proof of existence, with the file or when the save ends,
// and takes it out of the message: the background would post it to the proof service, which a test
// must not call.
const PROOF_CAPTURE_SCRIPT = "(() => {" +
	"const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);" +
	"window.__proofHash = undefined;" +
	"chrome.runtime.sendMessage = (...args) => {" +
	"const message = args[0];" +
	"if (message && (message.method == \"downloads.download\" || message.method == \"downloads.end\")) {" +
	"window.__proofHash = window.__proofHash || message.hash || \"\";" +
	"args[0] = { ...message, hash: null };" +
	"}" +
	"return sendMessage(...args);" +
	"};" +
	"})()";
const PLAIN_PAGE_CONTENT = "<!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/plain\n saved date: Thu Aug 27 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Plain page</title></head><body><h1>Gamma</h1></body></html>";
const NESTING_PAGE_CONTENT = "<!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/nesting\n saved date: Thu Sep 24 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Nesting page</title></head><body>" +
	"<form id=bouter>" + getNestingMarkers("1.1.1", "binner", "body inner") + "</form>" +
	"<div id=host><template shadowrootmode=open><form id=souter>" + getNestingMarkers("s0.1.1", "sinner", "shadow inner") + "</form><p id=clean>clean <b>bold</b></p></template></div></body></html>";
const VIEWER_PAGE_CONTENT = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Viewer page</title></head><body><h1>Delta</h1>" +
	"<script>document.documentElement.dataset.scriptRan = \"inline\"</script><img src=\"data:,\" onerror=\"document.documentElement.dataset.scriptRan = 'handler'\"></body></html>";
const CHROME_PATH = findChrome();
const DEBUG_PORT = Number(process.env.SF_E2E_PORT) || 19000 + (process.pid % 2000);
const EDITOR_PAGE_PATH = "/src/ui/pages/editor.html";
const VIEWER_PAGE_PATH = "/src/ui/pages/viewer.html";
const SENDER_PAGE_PATH = "/src/ui/pages/pendings.html";

options.apiUrl = "http://127.0.0.1:" + DEBUG_PORT;
options.commandMaxTime = 15000;

function getNestingMarkers(trackId, id, content) {
	const data = encodeURIComponent(JSON.stringify({ tag: "form", attributes: [["id", id], ["data-sf-nesting-track-id", trackId]] }));
	return "<!--data-sf-nesting-track-id-start " + trackId + " " + data + "-->" + content + "<!--data-sf-nesting-track-id-end " + trackId + "-->";
}

function findChrome() {
	if (process.env.SF_CHROME_PATH) {
		return process.env.SF_CHROME_PATH;
	}
	const roots = [new URL(".browser", import.meta.url).pathname, join(homedir(), ".cache", "puppeteer", "chrome")];
	for (const root of roots) {
		const executablePath = findChromeExecutable(root, 0);
		if (executablePath) {
			return executablePath;
		}
	}
	throw new Error("Chrome for Testing not found, run: npm run install-test-browser");
}

function findChromeExecutable(root, depth) {
	if (depth > 8) {
		return;
	}
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const entryPath = join(root, entry.name);
		if (entry.isFile() && (entry.name == "Google Chrome for Testing" || entry.name == "chrome" || entry.name == "chrome.exe")) {
			return entryPath;
		}
		if (entry.isDirectory()) {
			const executablePath = findChromeExecutable(entryPath, depth + 1);
			if (executablePath) {
				return executablePath;
			}
		}
	}
}

let failures = 0;
const userDataDir = mkdtempSync(join(tmpdir(), "sf-editor-e2e-"));
const downloadDir = mkdtempSync(join(tmpdir(), "sf-editor-dl-"));
mkdirSync(join(userDataDir, "Default"), { recursive: true });
writeFileSync(join(userDataDir, "Default", "Preferences"), JSON.stringify({
	download: { default_directory: downloadDir, prompt_for_download: false }
}));
const chromeArguments = [
	"--headless=new",
	// headless Chrome still draws its "download started" animation in real windows on macOS,
	// one per save of the editor: they follow the position of the browser window
	"--window-position=-10000,-10000",
	"--remote-debugging-port=" + DEBUG_PORT,
	"--user-data-dir=" + userDataDir,
	"--load-extension=" + EXTENSION_PATH,
	"--disable-extensions-except=" + EXTENSION_PATH,
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-background-timer-throttling",
	"--disable-renderer-backgrounding",
	"--disable-backgrounding-occluded-windows",
	// without it a desktop Chrome has no touch handler properties: `element.ontouchstart = ...` only
	// sets a property of the object and the touch events a check sends reach no handler. It cannot
	// be turned on later through the debugging protocol, the frame of the editor would need it
	// before its document exists.
	"--touch-events=enabled",
	"about:blank"
];
if (process.env.CI) {
	chromeArguments.unshift("--no-sandbox", "--disable-dev-shm-usage");
}
const chromeProcess = spawn(CHROME_PATH, chromeArguments, { stdio: ["ignore", "ignore", "pipe"] });
let chromeStderr = "";
chromeProcess.stderr.on("data", data => chromeStderr = (chromeStderr + data).slice(-4096));

let suiteCompleted = false;
process.on("beforeExit", () => {
	if (!suiteCompleted) {
		console.error("suite aborted early" + (chromeStderr ? ", chrome stderr: " + chromeStderr : ""));
		process.exitCode = 1;
	}
});

try {
	await run();
	suiteCompleted = true;
} catch (error) {
	suiteCompleted = true;
	failures++;
	console.error("FATAL", error);
	if (chromeStderr) {
		console.error("chrome stderr:", chromeStderr);
	}
} finally {
	chromeProcess.kill();
	await new Promise(resolve => chromeProcess.on("exit", resolve));
	rmSync(userDataDir, { recursive: true, force: true });
	rmSync(downloadDir, { recursive: true, force: true });
}
console.log(failures ? "FAILED (" + failures + ")" : "PASSED");
process.exit(failures ? 1 : 0);

// answers the WebDAV client's HEAD probe with "not found" so it PUTs, and keeps each
// uploaded body on disk for the archive checks
function startWebDAVStub() {
	const uploadDir = mkdtempSync(join(tmpdir(), "sf-e2e-webdav-"));
	const uploads = new Map();
	const server = createServer((request, response) => {
		if (request.method == "PUT") {
			const chunks = [];
			request.on("data", chunk => chunks.push(chunk));
			request.on("end", () => {
				const filename = decodeURIComponent(request.url.substring(1));
				const filePath = join(uploadDir, basename(filename));
				writeFileSync(filePath, Buffer.concat(chunks));
				uploads.set(filename, filePath);
				response.writeHead(201).end();
			});
		} else {
			response.writeHead(404).end();
		}
	});
	return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({
		url: "http://127.0.0.1:" + server.address().port + "/",
		uploads,
		close: () => {
			server.close();
			rmSync(uploadDir, { recursive: true, force: true });
		}
	})));
}

function clearDownloadDir() {
	rmSync(downloadDir, { recursive: true, force: true });
	mkdirSync(downloadDir, { recursive: true });
}

function waitForDownload(description) {
	return waitFor(() => {
		const filenames = readdirSync(downloadDir).filter(filename => !filename.endsWith(".crdownload") && !filename.startsWith("."));
		return filenames.length ? join(downloadDir, filenames[0]) : undefined;
	}, description);
}

async function run() {
	const extensionId = await waitFor(async () => {
		const targets = (await getTargets()).filter(target => target.type == "service_worker" && target.url.startsWith("chrome-extension://") && new URL(target.url).pathname == SERVICE_WORKER_PATH);
		if (process.env.SF_E2E_DEBUG) {
			console.log("targets:", (await getTargets()).map(target => target.type + " " + target.url.substring(0, 70)));
		}
		return targets.length ? targets[0].url.split("/")[2] : undefined;
	}, "extension loaded", 60000);
	console.log("extension id", extensionId);
	const baseURL = "chrome-extension://" + extensionId;
	const { targetId } = await cdp.Target.createTarget({ url: baseURL + SENDER_PAGE_PATH });
	const { sessionId } = await cdp.Target.attachToTarget({ targetId, flatten: true });
	await cdp.Runtime.enable(null, sessionId);
	await cdp.Page.enable(null, sessionId);
	// real input gives the page a user activation, and the editor then asks before it is left with
	// unsaved changes: the question is answered here, otherwise it is displayed on the screen of
	// the developer and holds the suite
	// a native prompt of the editor is dismissed for the same reason
	cdp.Page.addEventListener("javascriptDialogOpening", event => {
		if (event.params.type == "beforeunload") {
			cdp.Page.handleJavaScriptDialog({ accept: true }, sessionId).catch(() => { });
		}
		if (event.params.type == "prompt") {
			cdp.Page.handleJavaScriptDialog({ accept: false }, sessionId).catch(() => { });
		}
	});
	await waitFor(async () => {
		const { result } = await cdp.Runtime.evaluate({ expression: "typeof chrome != 'undefined' && chrome.runtime && document.readyState == 'complete' && location.href.startsWith('chrome-extension:') || undefined" }, sessionId);
		if (!result.value) {
			const navigateResult = await cdp.Page.navigate({ url: baseURL + SENDER_PAGE_PATH }, sessionId);
			if (process.env.SF_E2E_DEBUG) {
				const { result: hrefResult } = await cdp.Runtime.evaluate({ expression: "location.href" }, sessionId);
				console.log("navigate:", JSON.stringify(navigateResult), "href:", hrefResult && hrefResult.value);
			}
		}
		return result.value;
	}, "sender page ready");
	const fixtureBase64 = readFileSync(FIXTURE_PATH).toString("base64");
	// the viewer opens the saved page when "open saved pages in a new tab" is on. It called `browser`
	// without loading its polyfill, and the tab stayed blank in the versions of Chrome that do not
	// define `browser` themselves, such as the pinned one. The page is displayed at the origin of the
	// extension, so its scripts must not run
	await verifyViewer("archive", readFileSync(SINGLE_PAGE_FIXTURE_PATH).toString("base64"), true, "Alpha");
	await verifyViewer("page", Buffer.from(VIEWER_PAGE_CONTENT).toString("base64"), false, "Delta");

	async function openEditorArchive(base64Content, filename, compressContent = true) {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await cdp.Runtime.evaluate({ expression: "window.__fixtureBase64 = \"\"; window.__editorOpenPending = true" }, sessionId);
				for (let offset = 0; offset < base64Content.length; offset += 200000) {
					await cdp.Runtime.evaluate({ expression: "window.__fixtureBase64 += " + JSON.stringify(base64Content.substring(offset, offset + 200000)) }, sessionId);
				}
				await cdp.Runtime.evaluate({
					expression: "(() => {" +
						"const bytes = Uint8Array.from(atob(window.__fixtureBase64), character => character.charCodeAt(0));" +
						(compressContent
							? "chrome.runtime.sendMessage({ method: \"editor.open\", content: Array.from(bytes), compressContent: true, selfExtractingArchive: true, filename: " + JSON.stringify(filename) + " });"
							: "chrome.runtime.sendMessage({ method: \"editor.open\", content: new TextDecoder().decode(bytes), compressContent: false, filename: " + JSON.stringify(filename) + " });") +
						"})()"
				}, sessionId);
				// eslint-disable-next-line no-unused-vars
			} catch (error) {
				// evaluate raced a navigation, retry the injection
			}
			const navigated = await poll(async () => {
				const { result } = await cdp.Runtime.evaluate({ expression: "window.__editorOpenPending === undefined || undefined" }, sessionId).catch(() => ({ result: {} }));
				return result && result.value;
			}, 10000);
			if (navigated) {
				return;
			}
			console.log("editor.open injection not acknowledged, retrying (attempt " + (attempt + 1) + ")");
		}
		throw new Error("editor.open injection failed");
	}
	await openEditorArchive(fixtureBase64, "fixture.zip.html");

	const contexts = [];
	cdp.Runtime.addEventListener("executionContextCreated", event => {
		if (event.params.sessionId === undefined || event.params.sessionId == sessionId) {
			contexts.push(event.params.context);
		}
	});
	cdp.Runtime.addEventListener("executionContextDestroyed", event => {
		const { executionContextId, executionContextUniqueId } = event.params;
		const contextIndex = contexts.findIndex(context =>
			executionContextUniqueId !== undefined ? context.uniqueId == executionContextUniqueId : context.id == executionContextId);
		if (contextIndex != -1) {
			contexts.splice(contextIndex, 1);
		}
	});
	cdp.Runtime.addEventListener("executionContextsCleared", () => contexts.length = 0);
	if (process.env.SF_E2E_DEBUG) {
		cdp.Runtime.addEventListener("exceptionThrown", event => {
			const details = event.params.exceptionDetails;
			console.log("EXCEPTION:", details.text, details.exception && details.exception.description && details.exception.description.split("\n").slice(0, 4).join(" | "));
		});
	}
	await waitFor(async () => {
		const href = await evalInPage("location.href");
		return href && href.includes(EDITOR_PAGE_PATH) ? href : undefined;
	}, "editor page loaded");
	contexts.length = 0;
	await cdp.Runtime.disable(null, sessionId);
	await cdp.Runtime.enable(null, sessionId);
	const FRAME_PROBE = "window.parent != window && Boolean(globalThis.singlefile) || undefined";
	const frameSessions = [];
	cdp.Target.addEventListener("attachedToTarget", event => {
		if (event.params.targetInfo && event.params.targetInfo.type == "iframe") {
			frameSessions.push(event.params.sessionId);
		}
	});
	cdp.Target.addEventListener("detachedFromTarget", event => {
		const sessionIndex = frameSessions.indexOf(event.params.sessionId);
		if (sessionIndex != -1) {
			frameSessions.splice(sessionIndex, 1);
		}
	});
	await cdp.Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
	await waitFor(() => resolveFrameHandle().then(() => "resolved").catch(() => undefined), "editor iframe context");

	async function resolveFrameHandle() {
		const candidates = frameSessions.slice().reverse().map(frameSessionId => ({ sessionId: frameSessionId }))
			.concat(contexts.slice().reverse().map(context => ({ sessionId, contextId: context.id })));
		for (const candidate of candidates) {
			try {
				const evaluateParams = candidate.contextId ? { expression: FRAME_PROBE, contextId: candidate.contextId } : { expression: FRAME_PROBE };
				const { result } = await cdp.Runtime.evaluate(evaluateParams, candidate.sessionId);
				if (result && result.value) {
					return candidate;
				}
				// eslint-disable-next-line no-unused-vars
			} catch (error) {
				// stale candidate, try the next one
			}
		}
		contexts.length = 0;
		await cdp.Runtime.disable(null, sessionId).catch(() => { });
		await cdp.Runtime.enable(null, sessionId).catch(() => { });
		await cdp.Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => { });
		throw new Error("no editor iframe context");
	}

	await waitFor(() => evalInFrame("document.querySelectorAll(\"a[href$='index.html']\").length == 5 || undefined"), "TOC displayed with 5 page links");
	await assertEquals("initial route is the TOC", () => evalInPage("location.hash"), "#sfz/?toc");
	await assertEquals("archive cluster visible", () => evalInPage("document.querySelector('.archive-buttons').hidden"), false);
	await assertEquals("cluster label says TOC", () => evalInPage("document.querySelector('.archive-page-title').textContent"), "Table of contents");
	await assertEquals("save button stays visible", () => evalInPage("document.querySelector('.save-page-button').hidden"), false);
	await assertEquals("import button hidden", () => evalInPage("document.querySelector('.import-mht-button').hidden"), true);
	await assertEquals("edit tools hidden on the TOC", () => evalInPage("[...document.querySelectorAll('.edit-buttons')].every(element => element.hidden)"), true);
	await evalInPage("document.querySelector('.editor').contentWindow.postMessage(JSON.stringify({ method: 'addNote', color: 'note-yellow' }), '*')");
	await new Promise(resolve => setTimeout(resolve, 500));
	await assertEquals("addNote ignored on the TOC", () => evalInFrame("document.querySelectorAll('single-file-note').length"), 0);

	// the editor's profile switch reads its options through this message, which applies
	// the same background-save clamp as a regular save
	await assertEquals("profile options carry the profile name", () => evalInPage("chrome.runtime.sendMessage({ method: 'config.getProfileOptions', profileName: '__Default_Settings__' }).then(options => options.profileName + ':' + typeof options.backgroundSave)", true), "__Default_Settings__:boolean");

	await evalInFrame("document.querySelector(\"a[href='pages/2/index.html']\").click()");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/2/' || undefined"), "route follows TOC click");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Alpha' || undefined"), "alpha page displayed");
	// the cluster is updated when the frame reports the displayed page, after the page itself is visible
	await waitFor(() => evalInPage("document.querySelector('.archive-page-title').textContent == 'Alpha page' || undefined"), "cluster shows page title");
	await waitFor(() => evalInPage("[...document.querySelectorAll('.edit-buttons')].every(element => !element.hidden) || undefined"), "edit tools visible on a page");

	await evalInFrame("document.body.dataset.testMarker = 'stashed'");
	await evalInFrame("document.querySelector(\"a[href^='http'][href$='beta.html']\").click()");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/3/' || undefined"), "in-page archived link navigates");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Beta' || undefined"), "beta page displayed");

	await evalInPage("history.back()");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/2/' || undefined"), "history back returns to alpha");
	await waitFor(() => evalInFrame("document.body.dataset.testMarker == 'stashed' || undefined"), "stashed page state restored");

	await evalInPage("history.back()");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "history back returns to TOC");
	await waitFor(() => evalInFrame("document.querySelectorAll(\"a[href$='index.html']\").length == 5 || undefined"), "TOC displayed again");

	await evalInPage("history.forward()");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/2/' || undefined"), "history forward returns to alpha");

	await evalInPage("document.querySelector('.archive-toc-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "TOC button navigates to the TOC");

	await evalInFrame("document.querySelector(\"a[href='index.html']\").click()");
	await waitFor(() => evalInPage("location.hash == '#sfz/' || undefined"), "root page route");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Fixture home' || undefined"), "root page displayed");


	clearDownloadDir();
	await evalInPage("location.hash = '#sfz/pages/2/'");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Alpha' || undefined"), "alpha page displayed for editing");
	await evalInPage("document.querySelector('.add-note-yellow-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note added to alpha");
	await evalInPage("location.hash = '#sfz/?toc'");
	await waitFor(() => evalInFrame("document.querySelectorAll('.sfz-modified-page').length == 1 || undefined"), "TOC shows one modified page");
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedFilePath = await waitForDownload("archive downloaded");
	await assertEquals("archive saved under its filename", () => basename(savedFilePath), "fixture.zip.html");
	await waitFor(() => evalInFrame("document.querySelectorAll('.sfz-modified-page').length == 0 || undefined"), "modified markers cleared after save");
	await verifySavedArchive(savedFilePath);
	const savedBase64 = readFileSync(savedFilePath).toString("base64");
	// the re-saved archive goes to a WebDAV stub: the background used to read the
	// archive bytes as text before handing them to a destination
	const webDAV = await startWebDAVStub();
	await updateDefaultProfile({ saveWithWebDAV: true, webDAVURL: webDAV.url, webDAVUser: "user", webDAVPassword: "password" });
	await openEditorArchive(savedBase64, "fixture-resaved.zip.html");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "re-saved archive reopens on the TOC");
	await waitFor(() => evalInFrame("document.querySelectorAll(\"a[href$='index.html']\").length == 5 || undefined"), "re-saved archive TOC lists 5 pages");
	await evalInPage("location.hash = '#sfz/pages/2/'");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note persisted in re-saved archive");
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const uploadedFilePath = await waitFor(() => webDAV.uploads.get("fixture-resaved.zip.html"), "archive uploaded to WebDAV");
	try {
		await verifySavedArchive(uploadedFilePath);
	} catch (error) {
		failures++;
		console.log("FAIL uploaded archive is readable", error.message);
	}
	await updateDefaultProfile({ saveWithWebDAV: false });
	webDAV.close();

	// the proof of existence of a multi-page archive saved from the editor: the hash of the file
	// was sent for a single page only
	await updateDefaultProfile({ addProof: true });
	await evalInPage("location.hash = '#sfz/?toc'");
	await waitFor(() => evalInFrame("document.querySelectorAll(\"a[href$='index.html']\").length == 5 || undefined"), "route set before the reopen with the proof option");
	await openEditorArchive(savedBase64, "fixture-proof.zip.html");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "archive reopens with the proof option");
	await waitFor(() => evalInFrame("document.querySelectorAll(\"a[href$='index.html']\").length == 5 || undefined"), "archive with the proof option lists 5 pages");
	await evalInPage(PROOF_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const proofFilePath = await waitForDownload("archive with the proof option downloaded");
	await waitFor(() => evalInPage("window.__proofHash !== undefined || undefined"), "the end of the save is announced");
	await assertEquals("multi-page archive: the proof is the hash of the saved file", () => evalInPage("window.__proofHash"), createHash("sha256").update(readFileSync(proofFilePath)).digest("hex"));
	await updateDefaultProfile({ addProof: false });

	await evalInPage("location.hash = '#sfz/pages/3/'");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Beta' || undefined"), "route set before deep-link reopen");
	await openEditorArchive(fixtureBase64, "fixture.zip.html");
	await waitFor(async () => {
		const title = await evalInFrame("document.title").catch(() => undefined);
		return title == "Beta page" || undefined;
	}, "deep-linked session loads");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/3/' || undefined"), "deep link opens the routed page");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Beta' || undefined"), "deep-linked page displayed");

	const singlePageBase64 = readFileSync(SINGLE_PAGE_FIXTURE_PATH).toString("base64");
	// the options are read when the editor opens: the infobar is displayed in the editor for the
	// single page, to see it follow the edit of its message
	await updateDefaultProfile({ displayInfobarInEditor: true });
	await openEditorArchive(singlePageBase64, "single.zip.html");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Alpha' || undefined"), "single-page archive displayed");
	await assertEquals("single-page: no archive route", () => evalInPage("location.hash"), "");
	await assertEquals("single-page: cluster hidden", () => evalInPage("document.querySelector('.archive-buttons').hidden"), true);
	await assertEquals("single-page: save button visible", () => evalInPage("document.querySelector('.save-page-button').hidden"), false);
	await assertEquals("single-page: edit tools visible", () => evalInPage("[...document.querySelectorAll('.edit-buttons')].every(element => !element.hidden)"), true);

	// the toolbar is longer than a small screen and is dragged to reach its last buttons; the drag
	// is done with the mouse, which goes through the same handlers as the touch events, and it
	// starts on a button, which must not be triggered by the release
	const SAVE_BUTTON_TOP = "Math.round(document.querySelector('.save-page-button').getBoundingClientRect().top)";
	const TOOLBAR_TRANSFORM = "document.querySelector('.toolbar').style.transform";
	const smallScreen = { width: 320, height: 400 };
	await cdp.Emulation.setDeviceMetricsOverride({ ...smallScreen, deviceScaleFactor: 1, mobile: false }, sessionId);
	await waitFor(() => evalInPage("matchMedia('(orientation: portrait)').matches && innerHeight == " + smallScreen.height + " || undefined"), "toolbar drag: small portrait screen");
	// the editor reads the orientation in its "resize" listener, which runs with the next frame
	await evalInPage("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))", true);
	const saveButtonTop = await evalInPage(SAVE_BUTTON_TOP);
	await assertEquals("toolbar drag: the save button is beyond the screen", () => Promise.resolve(saveButtonTop > smallScreen.height), true);
	await dragToolbar(300, 20);
	await assertEquals("toolbar drag: the toolbar follows the pointer", () => evalInPage(SAVE_BUTTON_TOP), saveButtonTop - 280);
	await dragToolbar(300, -2000);
	await assertEquals("toolbar drag: the toolbar stops when the last button reaches the top", () => evalInPage(SAVE_BUTTON_TOP), 0);
	await dragToolbar(20, 2000);
	await assertEquals("toolbar drag: the toolbar goes back to its place", () => evalInPage(TOOLBAR_TRANSFORM), "translate(0px, 0px)");
	await assertEquals("toolbar drag: no button was triggered", () => evalInFrame("document.querySelectorAll('single-file-note').length"), 0);
	await cdp.Emulation.clearDeviceMetricsOverride(null, sessionId);
	await waitFor(() => evalInPage("innerHeight != " + smallScreen.height + " || undefined"), "toolbar drag: screen restored");

	// the message of the infobar is asked when the page is saved, and the editor lets the user
	// change it afterwards: the button asks for it in a dialog holding the current message in a
	// field of several lines (the native prompt it replaced had one line, and Enter validated it)
	const INFOBAR_MESSAGE = "(singlefile.helper.extractInfobarData(document) || {}).infobarContent || ''";
	const DISPLAYED_INFOBAR_MESSAGE = "(() => { const infobar = document.querySelector('.editor-container single-file-infobar'); return infobar && infobar.shadowRoot.querySelector('.infobar-content span').textContent; })()";
	const savedMessage = await evalInFrame(INFOBAR_MESSAGE);
	await assertEquals("infobar message: the button is displayed", () => evalInPage("document.querySelector('.edit-infobar-button').hidden"), false);
	await waitFor(() => evalInPage(DISPLAYED_INFOBAR_MESSAGE + " != null || undefined"), "infobar message: the infobar is displayed in the editor");
	await assertEquals("infobar message: the dialog holds the saved message", () => editInfobarMessage("edited message\nsecond line"), savedMessage);
	await waitFor(() => evalInFrame(INFOBAR_MESSAGE + " == 'edited message\\nsecond line' || undefined"), "infobar message: the message is written in the page, on two lines");
	await waitFor(() => evalInPage(DISPLAYED_INFOBAR_MESSAGE + " == 'edited message\\nsecond line' || undefined"), "infobar message: the infobar displays the new message");
	await assertEquals("infobar message: the dialog holds the edited message, on two lines", () => editInfobarMessage(undefined), "edited message\nsecond line");
	await assertEquals("infobar message: a dismissed dialog changes nothing", () => evalInFrame(INFOBAR_MESSAGE), "edited message\nsecond line");
	await editInfobarMessage(savedMessage);
	await waitFor(() => evalInFrame(INFOBAR_MESSAGE + " == " + JSON.stringify(savedMessage) + " || undefined"), "infobar message: the saved message is put back");
	await updateDefaultProfile({ displayInfobarInEditor: false });

	async function editInfobarMessage(answer) {
		await evalInPage("document.querySelector('.edit-infobar-button').dispatchEvent(new MouseEvent('mouseup'))");
		if (!await poll(() => evalInPage("document.querySelector('.infobar-dialog').open"), 10000)) {
			return "no dialog was displayed";
		}
		const message = await evalInPage("document.querySelector('.infobar-dialog-input').value");
		if (answer === undefined) {
			await evalInPage("document.querySelector('.infobar-dialog-cancel-button').click()");
		} else {
			await evalInPage("(() => { document.querySelector('.infobar-dialog-input').value = " + JSON.stringify(answer) + "; document.querySelector('.infobar-dialog-ok-button').click(); })()");
		}
		await assertEquals("infobar message: the dialog is closed", () => evalInPage("document.querySelector('.infobar-dialog').open"), false);
		return message;
	}

	async function dragToolbar(fromY, toY) {
		const x = 17;
		await cdp.Input.dispatchMouseEvent({ type: "mousePressed", x, y: fromY, button: "left", buttons: 1, clickCount: 1 }, sessionId);
		for (let step = 1; step <= 4; step++) {
			await cdp.Input.dispatchMouseEvent({ type: "mouseMoved", x, y: Math.round(fromY + (toY - fromY) * step / 4), button: "left", buttons: 1 }, sessionId);
		}
		await cdp.Input.dispatchMouseEvent({ type: "mouseReleased", x, y: toY, button: "left", buttons: 0, clickCount: 1 }, sessionId);
	}
	await evalInFrame("(() => { const link = document.createElement('a'); link.href = '#fragment-target'; link.className = 'fragment-link'; link.textContent = 'fragment link'; const target = document.createElement('p'); target.id = 'fragment-target'; target.textContent = 'fragment target'; const spacers = [0, 1].map(() => { const spacer = document.createElement('div'); spacer.style.height = '5000px'; return spacer; }); document.body.append(link, spacers[0], target, spacers[1]); })()");
	await evalInFrame("document.querySelector('.fragment-link').click()");
	await waitFor(() => evalInFrame("scrollY > 4000 && Math.abs(document.getElementById('fragment-target').getBoundingClientRect().top) < 100 || undefined"), "single-page: fragment link scrolls to its target");
	await assertEquals("single-page: fragment link does not navigate", () => evalInFrame("location.hash"), "");
	await evalInFrame("scrollTo(0, 0)");
	await evalInPage("document.querySelector('.edit-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("document.body.isContentEditable || undefined"), "single-page: edit mode enabled");
	await evalInFrame("document.querySelector('.fragment-link').click()");
	await new Promise(resolve => setTimeout(resolve, 500));
	await assertEquals("single-page: fragment link does not scroll in edit mode", () => evalInFrame("scrollY"), 0);
	await evalInPage("document.querySelector('.edit-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("!document.body.isContentEditable || undefined"), "single-page: edit mode disabled");

	const dedupBase64 = readFileSync(DEDUP_FIXTURE_PATH).toString("base64");
	await openEditorArchive(dedupBase64, "multi-page-dedup.zip.html");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "dedup archive opens on the TOC");
	await evalInPage("location.hash = '#sfz/pages/2/'");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'One' || undefined; })()"), "dedup page displayed");
	await waitFor(() => evalInFrame("(() => { const image = document.querySelector('img.logo'); return image && image.naturalWidth == 64 || undefined; })()"), "deduplicated image resolved");
	await waitFor(() => evalInFrame("getComputedStyle(document.querySelector('h1')).borderBottomWidth == '2px' || undefined"), "deduplicated stylesheet applied");
	await evalInPage("document.querySelector('.add-note-yellow-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note added to dedup page");
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedDedupPath = await waitForDownload("dedup archive downloaded");
	await assertEquals("dedup archive saved under its filename", () => basename(savedDedupPath), "multi-page-dedup.zip.html");
	await verifySavedDedupArchive(savedDedupPath);
	const savedDedupBase64 = readFileSync(savedDedupPath).toString("base64");
	await openEditorArchive(savedDedupBase64, "multi-page-dedup-resaved.zip.html");
	await waitFor(() => evalInPage("location.hash == '#sfz/pages/2/' || undefined"), "re-saved dedup archive reopens on the carried route");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'One' || undefined; })()"), "re-saved dedup page displayed");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note persisted in re-saved dedup archive");
	await waitFor(() => evalInFrame("(() => { const image = document.querySelector('img.logo'); return image && image.naturalWidth == 64 || undefined; })()"), "deduplicated image resolves on the edited page after round-trip");
	await evalInPage("location.hash = '#sfz/pages/3/'");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Two' || undefined; })()"), "re-saved dedup sibling page displayed");
	await waitFor(() => evalInFrame("(() => { const image = document.querySelector('img.logo'); return image && image.naturalWidth == 64 || undefined; })()"), "deduplicated image resolves after round-trip");

	const dropBase64 = readFileSync(SINGLE_PAGE_FIXTURE_PATH).toString("base64");
	await evalInFrame("window.__dropBase64 = \"\"");
	for (let offset = 0; offset < dropBase64.length; offset += 200000) {
		await evalInFrame("window.__dropBase64 += " + JSON.stringify(dropBase64.substring(offset, offset + 200000)));
	}
	await evalInFrame("(() => {" +
		"const bytes = Uint8Array.from(atob(window.__dropBase64), character => character.charCodeAt(0));" +
		"const file = new File([bytes], \"dropped-single.zip.html\", { type: \"text/html\" });" +
		"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
		"})()");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Alpha' || undefined; })()"), "dropped single-page archive displayed");
	await assertEquals("dropped single-page: cluster hidden", () => evalInPage("document.querySelector('.archive-buttons').hidden"), true);
	await assertEquals("dropped single-page: archive route cleared", () => evalInPage("location.hash"), "");
	await evalInPage(FILENAME_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedDropPath = await waitForDownload("dropped archive downloaded");
	await assertEquals("dropped archive saved under the dropped filename", () => evalInPage("window.__savedFilename"), "dropped-single.zip.html");
	await assertEquals("dropped archive on disk under the dropped filename", () => basename(savedDropPath), "dropped-single.zip.html");
	await verifySavedDroppedArchive(savedDropPath);

	await openEditorArchive(dedupBase64, "multi-page-dedup-2.zip.html");
	await waitFor(() => evalInPage("location.hash == '#sfz/?toc' || undefined"), "archive reopened before plain drop");
	await evalInFrame("(() => {" +
		"const file = new File([" + JSON.stringify(PLAIN_PAGE_CONTENT) + "], \"dropped-plain.html\", { type: \"text/html\" });" +
		"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
		"})()");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Gamma' || undefined; })()"), "dropped plain page displayed");
	await assertEquals("plain drop: cluster hidden", () => evalInPage("document.querySelector('.archive-buttons').hidden"), true);
	await assertEquals("plain drop: archive route cleared", () => evalInPage("location.hash"), "");
	await evalInPage("document.querySelector('.add-note-yellow-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note added to the dropped plain page");
	await evalInPage(FILENAME_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedPlainPath = await waitForDownload("dropped plain page downloaded");
	await assertEquals("plain drop saved under the dropped filename", () => evalInPage("window.__savedFilename"), "dropped-plain.html");
	await assertEquals("plain drop on disk under the dropped filename", () => basename(savedPlainPath), "dropped-plain.html");
	const savedPlainContent = readFileSync(savedPlainPath).toString();
	await assertEquals("plain drop save is a plain page with the dropped content", async () => savedPlainContent.includes("Gamma") && !savedPlainContent.includes("data-sfz") && !savedPlainContent.includes("sfz-pages.json"), true);

	// A saved page is recognized by the comment that starts its html element, and the address it
	// was saved from is read in the first comment of the whole document. The two differ when a
	// comment comes before the html element, and the comment of the page can also hold no address.
	// The editor must display such a page and save it, with the infobar asked for or not.
	const UNREAD_COMMENT_PAGES = [
		["leading-comment", "Zeta", "<!-- a comment before the page --><!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/leading\n saved date: Thu Aug 27 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Zeta</title></head><body><h1>Zeta</h1></body></html>"],
		["short-comment", "Eta", "<!DOCTYPE html><html><!-- Page saved with SingleFile --><head><meta charset=\"utf-8\"><title>Eta</title></head><body><h1>Eta</h1></body></html>"]
	];
	for (const [label, heading, pageContent] of UNREAD_COMMENT_PAGES) {
		await evalInFrame("(() => {" +
			"const file = new File([" + JSON.stringify(pageContent) + "], \"dropped-" + label + ".html\", { type: \"text/html\" });" +
			"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
			"})()");
		await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == '" + heading + "' || undefined; })()"), "dropped page with a " + label + " displayed");
		clearDownloadDir();
		// the save request of the editor page, with the option that adds the infobar: the default
		// profile leaves it out, and the infobar is built from the same comment
		await evalInPage("document.querySelector('.editor').contentWindow.postMessage(JSON.stringify({ method: 'getContent', includeInfobar: true, updatedResources: {} }), '*')");
		const savedCommentPagePath = await waitForDownload("dropped page with a " + label + " downloaded");
		await assertEquals("dropped page with a " + label + " saved with its content", async () => readFileSync(savedCommentPagePath).toString().includes("<h1>" + heading + "</h1>"), true);
	}

	// A note moved with the mouse, in a page whose target sits in a positioned box that is scrolled.
	// Three things went wrong there: the note landed away from the pointer by the scroll offset of
	// the box, a pointer within 4 px of the left edge of the target anchored the note to the page
	// instead of the target, and a note taken off its anchor stayed inside the box and scrolled
	// with it.
	const NOTES_PAGE_CONTENT = "<!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/notes\n saved date: Thu Aug 27 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Theta</title>" +
		"<style>body{margin:0}#box{position:relative;overflow:auto;height:300px;width:500px;margin:20px 0 0 60px}#inner{height:1500px}#target{margin:500px 0 0 40px;width:300px;height:100px}</style></head>" +
		"<body><h1>Theta</h1><div id=\"box\"><div id=\"inner\"><p id=\"target\">target</p></div></div></body></html>";
	await evalInFrame("(() => {" +
		"const file = new File([" + JSON.stringify(NOTES_PAGE_CONTENT) + "], \"dropped-notes.html\", { type: \"text/html\" });" +
		"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
		"})()");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Theta' || undefined; })()"), "page for the notes displayed");
	await evalInPage("document.querySelector('.add-note-yellow-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("Boolean(document.querySelector('single-file-note')) || undefined"), "note added to the page for the notes");
	const noteDrop = JSON.parse(await evalInFrame("(() => {" +
		"const mouse = (target, type, x, y) => target.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));" +
		"const box = document.querySelector('#box');" +
		"box.scrollTop = 400;" +
		"const containerElement = document.querySelector('single-file-note');" +
		"const noteElement = containerElement.shadowRoot.querySelector('.note');" +
		"const headerElement = containerElement.shadowRoot.querySelector('header');" +
		"const headerRect = headerElement.getBoundingClientRect(), noteRect = noteElement.getBoundingClientRect(), targetRect = document.querySelector('#target').getBoundingClientRect();" +
		"const startX = headerRect.left + 40, startY = headerRect.top + 5, x = targetRect.left + 100, y = targetRect.top + 50;" +
		"mouse(headerElement, 'mousedown', startX, startY);" +
		"mouse(document.documentElement, 'mousemove', x, y);" +
		"mouse(document.documentElement, 'mouseup', x, y);" +
		"const droppedRect = noteElement.getBoundingClientRect();" +
		"const anchorElement = document.querySelector('[data-single-file-note-refs]');" +
		"const result = { offsetX: Math.round(droppedRect.left - (x - (startX - noteRect.left))), offsetY: Math.round(droppedRect.top - (y - (startY - noteRect.top))), anchor: anchorElement && anchorElement.id, parent: containerElement.parentElement.id };" +
		"containerElement.shadowRoot.querySelector('.note-anchor').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));" +
		"const unanchoredRect = noteElement.getBoundingClientRect();" +
		"result.unanchoredParent = containerElement.parentElement.tagName;" +
		"result.unanchoredMove = Math.round(Math.abs(unanchoredRect.left - droppedRect.left) + Math.abs(unanchoredRect.top - droppedRect.top));" +
		"box.scrollTop = 450;" +
		"result.scrollMove = Math.round(Math.abs(noteElement.getBoundingClientRect().top - unanchoredRect.top));" +
		"return JSON.stringify(result);" +
		"})()"));
	await assertEquals("a note dropped on an element of a scrolled box is anchored to it", async () => noteDrop.anchor + " in " + noteDrop.parent, "target in box");
	// within a pixel: the page lays its boxes out on fractions of a pixel, the box was scrolled by 400
	await assertEquals("and lands under the pointer", async () => Math.abs(noteDrop.offsetX) <= 1 && Math.abs(noteDrop.offsetY) <= 1, true);
	await assertEquals("a note taken off its anchor is moved to the root element", async () => noteDrop.unanchoredParent, "HTML");
	await assertEquals("without moving on the screen", async () => noteDrop.unanchoredMove, 0);
	await assertEquals("and no longer scrolls with the box", async () => noteDrop.scrollMove, 0);
	await evalInPage("document.querySelector('.add-note-yellow-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInFrame("document.querySelectorAll('single-file-note').length == 2 || undefined"), "second note added to the page for the notes");
	const edgeAnchor = await evalInFrame("(() => {" +
		"const mouse = (target, type, x, y) => target.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));" +
		"const containerElement = Array.from(document.querySelectorAll('single-file-note')).find(element => element.parentElement == document.documentElement && element.shadowRoot.querySelector('.note-anchored'));" +
		"const headerRect = containerElement.shadowRoot.querySelector('header').getBoundingClientRect(), targetRect = document.querySelector('#target').getBoundingClientRect();" +
		"mouse(containerElement.shadowRoot.querySelector('header'), 'mousedown', headerRect.left + 40, headerRect.top + 5);" +
		"mouse(document.documentElement, 'mousemove', targetRect.left + 1, targetRect.top + 50);" +
		"mouse(document.documentElement, 'mouseup', targetRect.left + 1, targetRect.top + 50);" +
		"const anchorElement = document.querySelector('[data-single-file-note-refs~=\"' + containerElement.dataset.noteId + '\"]');" +
		"return anchorElement ? anchorElement.id || anchorElement.tagName : '';" +
		"})()");
	await assertEquals("a note dropped within 4 px of the left edge of an element is anchored to it", async () => edgeAnchor, "target");

	// A note moved with a finger, and the touch cancelled by the browser (a system gesture, a call):
	// no touchend follows, and the page stayed under the mask of the move, its text unselectable,
	// until the next touch. The events are made by a script: the handlers are the ones a real touch
	// reaches, and nothing but a touch device sends a real touchcancel.
	const touchCancel = JSON.parse(await evalInFrame("(() => {" +
		"const touch = (target, type, x, y) => target.dispatchEvent(new TouchEvent(type, { touches: type == 'touchcancel' ? [] : [new Touch({ identifier: 1, target, clientX: x, clientY: y })], bubbles: true, cancelable: true, composed: true }));" +
		"const getState = () => ({" +
		"mask: Array.from(document.querySelectorAll('.single-file-mask')).some(maskElement => maskElement.shadowRoot && maskElement.shadowRoot.querySelector('.page-mask-active'))," +
		"userSelect: document.documentElement.style.getPropertyValue('user-select')," +
		"moving: Boolean(containerElement.shadowRoot.querySelector('.note-moving')) });" +
		"const containerElement = Array.from(document.querySelectorAll('single-file-note')).find(element => element.parentElement == document.documentElement);" +
		"const headerElement = containerElement.shadowRoot.querySelector('header');" +
		"const headerRect = headerElement.getBoundingClientRect();" +
		"touch(headerElement, 'touchstart', headerRect.left + 40, headerRect.top + 5);" +
		"touch(document.documentElement, 'touchmove', headerRect.left + 60, headerRect.top + 25);" +
		"const during = getState();" +
		"touch(document.documentElement, 'touchcancel');" +
		"return JSON.stringify({ during, after: getState() });" +
		"})()"));
	await assertEquals("control: a note moved with a finger masks the page", async () => JSON.stringify(touchCancel.during), JSON.stringify({ mask: true, userSelect: "none", moving: true }));
	await assertEquals("a cancelled touch ends the move of the note", async () => JSON.stringify(touchCancel.after), JSON.stringify({ mask: false, userSelect: "", moving: false }));

	// A page saved with "save the filename template data" carries its template, and the editor
	// evaluates it again when the page is saved from it. {singlefile-name} and {singlefile-version}
	// are not known by the library that evaluates it: the editor page reads them in the manifest and
	// hands them to the frame with the save request, so a template naming the version must not come
	// out with a hole (#1504).
	const TEMPLATE_PAGE_OPTIONS = {
		saveUrl: "https://example.com/", saveDate: 0, visitDate: 0, title: "Delta", info: {},
		filenameTemplate: "saved by {singlefile-name} {singlefile-version}.html",
		filenameReplacedCharacters: [], filenameReplacementCharacter: "_", filenameReplacementCharacters: [],
		filenameMaxLengthUnit: "bytes", filenameMaxLength: 192, replaceEmojisInFilename: false
	};
	const TEMPLATE_PAGE_CONTENT = "<!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/template\n saved date: Thu Aug 27 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Delta</title></head><body><h1>Delta</h1>" +
		"<script type=\"application/json\" data-single-file-options>" + JSON.stringify(TEMPLATE_PAGE_OPTIONS) + "</script></body></html>";
	await evalInFrame("(() => {" +
		"const file = new File([" + JSON.stringify(TEMPLATE_PAGE_CONTENT) + "], \"dropped-template.html\", { type: \"text/html\" });" +
		"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
		"})()");
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Delta' || undefined; })()"), "page with a filename template displayed");
	await evalInPage(FILENAME_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitForDownload("page with a filename template downloaded");
	const extensionVersion = await evalInPage("chrome.runtime.getManifest().version");
	await assertEquals("filename template: the editor names the extension and its version", () => evalInPage("window.__savedFilename"), "saved by SingleFile " + extensionVersion + ".html");
	await assertEquals("plain drop save keeps the note added in the editor", async () => savedPlainContent.includes("single-file-note"), true);
	await assertEquals("plain drop save embeds the notes runtime once", async () => savedPlainContent.split("<script data-template-shadow-root>").length, 2);

	// The file name data of a page saved again from the editor: single-file-core writes its "<"
	// characters escaped, so that a title cannot end the script element. The editor must read the
	// same title from both spellings.
	const ESCAPED_PAGE_OPTIONS = Object.assign({}, TEMPLATE_PAGE_OPTIONS, { title: "a < b </script> c", filenameTemplate: "{page-title}.html" });
	const escapedPageNames = [];
	for (const [label, optionsText] of [["escaped", JSON.stringify(ESCAPED_PAGE_OPTIONS).replace(/</g, "\\u003c")], ["plain", JSON.stringify(ESCAPED_PAGE_OPTIONS).replace(/<\//g, "<\\/")]]) {
		const pageContent = "<!DOCTYPE html><html><!--\n Page saved with SingleFile \n url: https://example.com/escaped\n saved date: Thu Aug 27 2026 00:00:00 GMT+0000\n--><head><meta charset=\"utf-8\"><title>Epsilon</title></head><body><h1>Epsilon " + label + "</h1>" +
			"<script type=\"application/json\" data-single-file-options>" + optionsText + "</script></body></html>";
		await evalInFrame("(() => {" +
			"const file = new File([" + JSON.stringify(pageContent) + "], \"dropped-" + label + ".html\", { type: \"text/html\" });" +
			"document.ondrop({ dataTransfer: { files: [file] }, preventDefault: () => { } });" +
			"})()");
		await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Epsilon " + label + "' || undefined; })()"), "page with " + label + " file name data displayed");
		await evalInPage(FILENAME_CAPTURE_SCRIPT);
		clearDownloadDir();
		await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
		await waitForDownload("page with " + label + " file name data downloaded");
		escapedPageNames.push(await evalInPage("window.__savedFilename"));
	}
	await assertEquals("file name data: the name holds the words of the title", () => /^a.+b.+script.+c\.html$/.test(escapedPageNames[0]), true);
	await assertEquals("file name data: the escaped spelling gives the same name as the plain one", () => escapedPageNames[0], escapedPageNames[1]);

	const digestBase64 = readFileSync(DIGEST_FIXTURE_PATH).toString("base64");
	await openEditorArchive(digestBase64, "classic-digest.html", false);
	await waitFor(() => evalInFrame("(() => { const heading = document.querySelector('h1'); return heading && heading.textContent == 'Delta' || undefined; })()"), "classic page with template data displayed");
	await evalInPage(FILENAME_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedDigestPath = await waitForDownload("classic page with template data downloaded");
	const savedDigestName = basename(savedDigestPath);
	const savedDigestHash = createHash("sha256").update(readFileSync(savedDigestPath)).digest("hex");
	await assertEquals("digest filename recomputed from the template data", () => /^Digest fixture_[0-9a-f]{64}\.html$/.test(savedDigestName), true);
	await assertEquals("filename digest matches the saved bytes", () => savedDigestName.includes(savedDigestHash), true);

	await openEditorArchive(Buffer.from(NESTING_PAGE_CONTENT).toString("base64"), "nesting.html", false);
	await waitFor(() => evalInFrame("(() => { const host = document.getElementById('host'); return host && host.shadowRoot && host.shadowRoot.getElementById('clean') ? true : undefined; })()"), "page with dropped forms displayed");
	await assertEquals("the editor re-creates a dropped form in the page", () => evalInFrame("Boolean(document.querySelector('#bouter > #binner'))"), true);
	await assertEquals("and in a shadow root", () => evalInFrame("Boolean(document.getElementById('host').shadowRoot.querySelector('#souter > #sinner'))"), true);
	await assertEquals("the host keeps no template once its shadow root is attached", () => evalInFrame("document.querySelectorAll('#host > template').length"), 0);
	await evalInFrame("document.getElementById('host').shadowRoot.getElementById('clean').append(' edited')");
	await evalInPage(FILENAME_CAPTURE_SCRIPT);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedNestingContent = readFileSync(await waitForDownload("page with dropped forms downloaded")).toString();
	await assertEquals("the saved page keeps the edit made in the shadow root, in a single template", () => savedNestingContent.includes("bold</b> edited") && savedNestingContent.match(/<template shadowrootmode/g).length, 1);
	await assertEquals("the saved page carries markers for both forms and nothing else", () => JSON.stringify(Array.from(savedNestingContent.matchAll(/data-sf-nesting-track-id-start \S+ (\S+?)-->/g), match => JSON.parse(decodeURIComponent(match[1])).attributes.find(([name]) => name == "id")[1])), JSON.stringify(["binner", "sinner"]));

	await openEditorArchive(readFileSync(NESTING_FIXTURE_PATH).toString("base64"), "nesting.zip.html");
	await waitFor(() => evalInFrame("(() => { const host = document.getElementById('host'); return host && host.shadowRoot && host.shadowRoot.getElementById('clean') ? true : undefined; })()"), "archive with dropped forms displayed");
	await assertEquals("the editor re-creates a dropped form in a shadow root of an archive", () => evalInFrame("Boolean(document.getElementById('host').shadowRoot.querySelector('#souter > #sinner'))"), true);
	await evalInFrame("document.getElementById('host').shadowRoot.getElementById('clean').append(' edited')");
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedNestingArchivePath = await waitForDownload("archive with dropped forms downloaded");
	const nestingZip = await import(ZIP_MODULE_URL);
	const nestingReader = new nestingZip.ZipReader(new nestingZip.Uint8ArrayReader(new Uint8Array(readFileSync(savedNestingArchivePath))));
	const savedNestingArchiveContent = await (await nestingReader.getEntries()).find(entry => entry.filename == "index.html").getData(new nestingZip.TextWriter());
	await nestingReader.close();
	await assertEquals("the saved archive keeps the edit made in the shadow root", () => savedNestingArchiveContent.includes("bold</b> edited"), true);
	await assertEquals("and carries markers for both forms and nothing else", () => JSON.stringify(Array.from(savedNestingArchiveContent.matchAll(/data-sf-nesting-track-id-start \S+ (\S+?)-->/g), match => JSON.parse(decodeURIComponent(match[1])).attributes.find(([name]) => name == "id")[1])), JSON.stringify(["binner", "sinner"]));

	// An archive protected by a password is opened while the profile has no password. The page asks
	// for it when it is displayed, with a native prompt of the sandboxed frame. Headless Chrome
	// draws that prompt in a real window on the screen of the developer, so the frame gets a
	// prompt() of the test in its place, which counts its calls and answers with the password; the
	// sandbox of the frame is then checked for the permission the native one needs. The frame sends
	// the password it was given to the editor, which needs it to read the archive when the page is
	// saved: the user is not asked a second time.
	const ARCHIVE_PASSWORD = "secret";
	const protectedZip = await import(ZIP_MODULE_URL);
	const plainReader = new protectedZip.ZipReader(new protectedZip.Uint8ArrayReader(new Uint8Array(readFileSync(SINGLE_PAGE_FIXTURE_PATH))));
	const protectedWriter = new protectedZip.ZipWriter(new protectedZip.Uint8ArrayWriter(), { password: ARCHIVE_PASSWORD });
	let protectedEntries = 0;
	for (const entry of await plainReader.getEntries()) {
		if (!entry.directory) {
			await protectedWriter.add(entry.filename, new protectedZip.Uint8ArrayReader(await entry.getData(new protectedZip.Uint8ArrayWriter())));
			protectedEntries++;
		}
	}
	await plainReader.close();
	const protectedBase64 = Buffer.from(await protectedWriter.close()).toString("base64");
	await assertEquals("protected archive: more than one encrypted entry", () => protectedEntries > 1, true);
	// the frame is a target of its own, replaced each time an archive is opened: the new one is held
	// at its creation, given the script, then released
	const promptSource = "globalThis.promptCount = 0; globalThis.prompt = () => { globalThis.promptCount++; return " + JSON.stringify(ARCHIVE_PASSWORD) + "; };";
	const onPromptTargetAttached = event => {
		const targetSessionId = event.params.sessionId;
		cdp.Page.addScriptToEvaluateOnNewDocument({ source: promptSource, runImmediately: true }, targetSessionId)
			.catch(() => { })
			.then(() => cdp.Runtime.runIfWaitingForDebugger(null, targetSessionId))
			.catch(() => { });
	};
	cdp.Target.addEventListener("attachedToTarget", onPromptTargetAttached);
	await cdp.Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
	await openEditorArchive(protectedBase64, "protected.zip.html");
	await waitFor(() => evalInFrame("document.querySelector('h1') && document.querySelector('h1').textContent == 'Alpha' || undefined"), "protected archive displayed");
	cdp.Target.removeEventListener("attachedToTarget", onPromptTargetAttached);
	await cdp.Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
	await assertEquals("protected archive: the page asked for the password once", () => evalInFrame("globalThis.promptCount"), 1);
	await assertEquals("protected archive: the frame of the editor allows a native prompt", () => evalInPage("document.querySelector('iframe').sandbox.contains('allow-modals')"), true);
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	const savedProtectedPath = await waitForDownload("protected archive saved with the password typed in the page");
	await assertEquals("protected archive: the editor did not ask for the password again", () => evalInPage("document.querySelector('.password-dialog').open"), false);
	await assertEquals("protected archive: the saved page has the content read with the password", () => getProtectedContent(savedProtectedPath), true);

	// Without the password of the frame, the editor asks for it in its own dialog, where the field
	// is masked, and it asks once although every entry is encrypted. The message below is the one
	// the frame sends when another archive replaces the protected one: it makes the editor forget.
	// It comes from the frame, the editor listens to no other window.
	await evalInFrame("window.parent.postMessage(JSON.stringify({ method: \"onPassword\" }), \"*\")");
	clearDownloadDir();
	await evalInPage("document.querySelector('.save-page-button').dispatchEvent(new MouseEvent('mouseup'))");
	await waitFor(() => evalInPage("document.querySelector('.password-dialog').open || undefined"), "the editor asks for the password in its dialog");
	await assertEquals("password dialog: the field is masked", () => evalInPage("document.querySelector('.password-dialog-input').type"), "password");
	await assertEquals("password dialog: it has its label", () => evalInPage("document.querySelector('.password-dialog-label').textContent.length > 0"), true);
	await evalInPage("(() => {" +
		"const input = document.querySelector('.password-dialog-input');" +
		"input.value = " + JSON.stringify(ARCHIVE_PASSWORD) + ";" +
		"input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));" +
		"})()");
	const savedWithDialogPath = await waitForDownload("protected archive saved with the password typed in the dialog");
	await assertEquals("password dialog: Enter closes it", () => evalInPage("document.querySelector('.password-dialog').open"), false);
	await assertEquals("password dialog: the field is emptied", () => evalInPage("document.querySelector('.password-dialog-input').value"), "");
	await assertEquals("password dialog: the saved page has the content read with the password", () => getProtectedContent(savedWithDialogPath), true);

	async function getProtectedContent(savedFilePath) {
		const savedReader = new protectedZip.ZipReader(new protectedZip.Uint8ArrayReader(new Uint8Array(readFileSync(savedFilePath))));
		const indexEntry = (await savedReader.getEntries()).find(entry => entry.filename == "index.html");
		const content = await indexEntry.getData(new protectedZip.TextWriter(), { password: ARCHIVE_PASSWORD });
		await savedReader.close();
		return content.includes("Alpha");
	}




	async function verifySavedDedupArchive(savedFilePath) {
		const zip = await import(ZIP_MODULE_URL);
		const originalData = new Uint8Array(readFileSync(DEDUP_FIXTURE_PATH));
		const savedData = new Uint8Array(readFileSync(savedFilePath));
		const savedReader = new zip.ZipReader(new zip.Uint8ArrayReader(savedData));
		const originalReader = new zip.ZipReader(new zip.Uint8ArrayReader(originalData));
		const savedEntries = await savedReader.getEntries();
		const originalEntries = await originalReader.getEntries();
		const getText = async (entries, filename) => {
			const entry = entries.find(entry => entry.filename == filename);
			return entry ? await entry.getData(new zip.TextWriter()) : undefined;
		};
		const savedManifest = JSON.parse(await getText(savedEntries, "sfz-pages.json"));
		const originalManifest = JSON.parse(await getText(originalEntries, "sfz-pages.json"));
		const sortedAliases = aliases => JSON.stringify(Object.entries(aliases || {}).sort());
		await assertEquals("dedup aliases preserved in the saved manifest", async () => sortedAliases(savedManifest.aliases), sortedAliases(originalManifest.aliases));
		const symlinkEntry = savedEntries.find(entry => entry.filename == "pages/3/images/1.png");
		await assertEquals("alias entry stays a symlink", async () => (symlinkEntry.externalFileAttributes >>> 16).toString(8), "120777");
		await assertEquals("symlink targets the canonical entry", async () => await getText(savedEntries, "pages/3/images/1.png"), "../../../images/1.png");
		const savedLogo = await savedEntries.find(entry => entry.filename == "images/1.png").getData(new zip.Uint8ArrayWriter());
		const originalLogo = await originalEntries.find(entry => entry.filename == "images/1.png").getData(new zip.Uint8ArrayWriter());
		await assertEquals("canonical image preserved byte for byte", async () => savedLogo.length == originalLogo.length && savedLogo.every((value, index) => value == originalLogo[index]), true);
		const editedPage = await getText(savedEntries, "pages/2/index.html");
		await assertEquals("edited dedup page contains the note", async () => editedPage.includes("single-file-note"), true);
		await savedReader.close();
		await originalReader.close();
	}

	async function verifySavedDroppedArchive(savedFilePath) {
		const zip = await import(ZIP_MODULE_URL);
		const savedData = new Uint8Array(readFileSync(savedFilePath));
		const prelude = new TextDecoder().decode(savedData.subarray(0, 200));
		await assertEquals("dropped archive save has an SFZ prelude", async () => /^<!DOCTYPE html>\s?<html data-sfz>/.test(prelude), true);
		const savedReader = new zip.ZipReader(new zip.Uint8ArrayReader(savedData));
		const savedEntries = await savedReader.getEntries();
		const savedNames = savedEntries.map(entry => entry.filename).sort();
		await assertEquals("dropped archive save contains only the dropped page entries", async () => JSON.stringify(savedNames), JSON.stringify(["index.html", "manifest.json"]));
		const indexContent = await savedEntries.find(entry => entry.filename == "index.html").getData(new zip.TextWriter());
		await assertEquals("dropped archive save contains the dropped page content", async () => indexContent.includes("Alpha"), true);
		await savedReader.close();
	}

	async function verifySavedArchive(savedFilePath) {
		const zip = await import(ZIP_MODULE_URL);
		const originalData = new Uint8Array(readFileSync(FIXTURE_PATH));
		const savedData = new Uint8Array(readFileSync(savedFilePath));
		const prelude = new TextDecoder().decode(savedData.subarray(0, 200));
		await assertEquals("saved archive has an SFZ prelude", async () => prelude.startsWith("<!DOCTYPE html><html data-sfz>"), true);
		const savedReader = new zip.ZipReader(new zip.Uint8ArrayReader(savedData));
		const originalReader = new zip.ZipReader(new zip.Uint8ArrayReader(originalData));
		const savedEntries = await savedReader.getEntries();
		const originalEntries = await originalReader.getEntries();
		const savedNames = savedEntries.map(entry => entry.filename).sort();
		const originalNames = originalEntries.map(entry => entry.filename).sort();
		await assertEquals("saved archive has the same entries", async () => JSON.stringify(savedNames), JSON.stringify(originalNames));
		const getText = async (entries, filename) => {
			const entry = entries.find(entry => entry.filename == filename);
			return entry ? await entry.getData(new zip.TextWriter()) : undefined;
		};
		const alphaContent = await getText(savedEntries, "pages/2/index.html");
		await assertEquals("edited page contains the note", async () => alphaContent.includes("single-file-note") && alphaContent.includes("Alpha"), true);
		await assertEquals("edited page embeds the notes runtime", async () => alphaContent.includes("<script data-template-shadow-root>") && alphaContent.includes("data-sf-nesting-track-id"), true);
		const betaSaved = await getText(savedEntries, "pages/3/index.html");
		const betaOriginal = await getText(originalEntries, "pages/3/index.html");
		await assertEquals("untouched page preserved byte for byte", async () => betaSaved == betaOriginal, true);
		const manifest = JSON.parse(await getText(savedEntries, "sfz-pages.json"));
		await assertEquals("manifest still lists 5 pages", async () => manifest.pages.length, 5);
		await assertEquals("manifest keeps markUnarchivedLinks", async () => manifest.markUnarchivedLinks, true);
		await assertEquals("saved TOC present", async () => Boolean(await getText(savedEntries, "sfz-toc.html")), true);
		await savedReader.close();
		await originalReader.close();
	}

	async function verifyViewer(label, base64Content, compressed, expectedText) {
		const blobURI = await evalInPage("URL.createObjectURL(new Blob([Uint8Array.from(atob(" + JSON.stringify(base64Content) + "), character => character.charCodeAt(0))], { type: \"text/html\" }))");
		const { targetId: viewerTargetId } = await cdp.Target.createTarget({ url: baseURL + VIEWER_PAGE_PATH + "?" + (compressed ? "compressed&" : "") + "blobURI=" + blobURI });
		const { sessionId: viewerSessionId } = await cdp.Target.attachToTarget({ targetId: viewerTargetId, flatten: true });
		const evalInViewer = async expression => (await cdp.Runtime.evaluate({ expression }, viewerSessionId)).result.value;
		await poll(() => evalInViewer("Boolean(document.body) && document.body.innerText.includes(" + JSON.stringify(expectedText) + ")"), 10000);
		await assertEquals("viewer displays the " + label, () => evalInViewer("document.body.innerText.includes(" + JSON.stringify(expectedText) + ")"), true);
		await assertEquals("viewer runs no script of the " + label, () => evalInViewer("document.documentElement.dataset.scriptRan || \"\""), "");
		await cdp.Target.closeTarget({ targetId: viewerTargetId });
	}

	async function evalInPage(expression, awaitPromise = false) {
		const { result, exceptionDetails } = await cdp.Runtime.evaluate({ expression, awaitPromise }, sessionId);
		if (exceptionDetails) {
			throw new Error(exceptionDetails.text + " " + JSON.stringify(exceptionDetails.exception));
		}
		return result.value;
	}

	function updateDefaultProfile(profile) {
		return evalInPage("chrome.runtime.sendMessage(" + JSON.stringify({ method: "config.updateProfile", profileName: "__Default_Settings__", profile }) + ")", true);
	}

	async function evalInFrame(expression) {
		const handle = await resolveFrameHandle();
		const evaluateParams = handle.contextId ? { expression, contextId: handle.contextId } : { expression };
		const { result, exceptionDetails } = await cdp.Runtime.evaluate(evaluateParams, handle.sessionId);
		if (exceptionDetails) {
			throw new Error(exceptionDetails.text + " " + JSON.stringify(exceptionDetails.exception));
		}
		return result.value;
	}

	async function assertEquals(label, getValue, expected) {
		const value = await getValue();
		if (value === expected) {
			console.log("PASS", label);
		} else {
			failures++;
			console.log("FAIL", label, "expected", JSON.stringify(expected), "got", JSON.stringify(value));
		}
	}
}

async function poll(getValue, timeout) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			const value = await getValue();
			if (value !== undefined && value !== false) {
				return value;
			}
			// eslint-disable-next-line no-unused-vars
		} catch (error) {
			// transient error, keep polling
		}
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	return undefined;
}

async function waitFor(getValue, label, timeout = 20000) {
	const start = Date.now();
	let lastError;
	while (Date.now() - start < timeout) {
		try {
			const value = await getValue();
			if (value !== undefined && value !== false) {
				console.log("PASS", label);
				return value;
			}
			 
		} catch (error) {
			lastError = error;
		}
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	failures++;
	console.log("FAIL (timeout)", label, lastError ? String(lastError) : "");
	throw new Error("timeout: " + label);
}
