/*
 * Copyright 2010-2020 Gildas Lormeau
 * contact : gildas.lormeau <at> gmail.com
 * 
 * This file is part of SingleFile.
 *
 *   The code in this file is free software: you can redistribute it and/or 
 *   modify it under the terms of the GNU Affero General Public License 
 *   (GNU AGPL) as published by the Free Software Foundation, either version 3
 *   of the License, or (at your option) any later version.
 * 
 *   The code in this file is distributed in the hope that it will be useful, 
 *   but WITHOUT ANY WARRANTY; without even the implied warranty of 
 *   MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero 
 *   General Public License for more details.
 *
 *   As additional permission under GNU AGPL version 3 section 7, you may 
 *   distribute UNMODIFIED VERSIONS OF THIS file without the copy of the GNU 
 *   AGPL normally required by section 4, provided you include this license 
 *   notice and a URL through which recipients can access the Corresponding 
 *   Source.
 */

/* global browser, fetch, TextEncoder, Blob */

import * as config from "./config.js";
import * as bookmarks from "./bookmarks.js";
import * as companion from "./companion.js";
import * as business from "./business.js";
import * as editor from "./editor.js";
import { launchWebAuthFlow, extractAuthCode, sendMessage } from "./tabs-util.js";
import * as ui from "./../../ui/bg/index.js";
import * as proof from "./proof.js";
import { GDrive } from "./../../lib/gdrive/gdrive.js";
import { Dropbox } from "./../../lib/dropbox/dropbox.js";
import { WebDAV } from "./../../lib/webdav/webdav.js";
import { GitHub } from "./../../lib/github/github.js";
import { S3 } from "./../../lib/s3/s3.js";
import { MCP } from "./../../lib/mcp/mcp.js";
import { download } from "./download-util.js";
import * as yabson from "./../../lib/yabson/yabson.js";
import { RestFormApi } from "../../lib/../lib/rest-form-api/index.js";
import * as offscreen from "./offscreen.js";
import { keepAlive } from "./keep-alive.js";

const partialContents = new Map();
const tabData = new Map();
const viewerBlobURLs = new Map();
const SCOPES = ["https://www.googleapis.com/auth/drive.file"];
const CONFLICT_ACTION_SKIP = "skip";
const SELF_EXTRACTING_ARCHIVE_MIME_TYPE = "text/html";
const ARCHIVE_MIME_TYPE = "application/zip";
const ARCHIVE_FAILURE_COUNT_MESSAGE = " tab(s) could not be saved in the archive: ";
const ARCHIVE_FAILURE_SEPARATOR = ", ";
const CONFLICT_ACTION_UNIQUIFY = "uniquify";
const UPLOAD_CANCELLED_ERROR = "upload_cancelled";
const REGEXP_ESCAPE = /([{}()^$&.*?/+|[\\\\]|\]|-)/g;
const HTTP_URL_REGEXP = /^https?:\/\//i;
let GDRIVE_CLIENT_ID = "207618107333-h1220p1oasj3050kr5r416661adm091a.apps.googleusercontent.com";
let GDRIVE_CLIENT_KEY = "VQJ8Gq8Vxx72QyxPyeLtWvUt";
const DROPBOX_CLIENT_ID = "s50p6litdvuzrtb";
const DROPBOX_CLIENT_KEY = "i1vzwllesr14fzd";

const gDriveOauth2 = browser.runtime.getManifest().oauth2;
if (gDriveOauth2) {
	GDRIVE_CLIENT_ID = gDriveOauth2.client_id;
	GDRIVE_CLIENT_KEY = gDriveOauth2.client_secret;
}
const gDrive = new GDrive(GDRIVE_CLIENT_ID, GDRIVE_CLIENT_KEY, SCOPES);
const dropbox = new Dropbox(DROPBOX_CLIENT_ID, DROPBOX_CLIENT_KEY);

browser.tabs.onRemoved.addListener(tabId => {
	const blobURL = viewerBlobURLs.get(tabId);
	if (blobURL) {
		viewerBlobURLs.delete(tabId);
		offscreen.revokeObjectURL(blobURL).catch(() => { });
	}
});

business.setArchiveEndCallback(downloadArchive);

export {
	onMessage,
	downloadPage,
	testSkipSave,
	saveToGDrive,
	saveToGitHub,
	saveToDropbox,
	saveWithWebDAV,
	saveToRestFormApi,
	saveToS3,
	saveWithMCP,
	saveArchive,
	checkCancelled,
	UPLOAD_CANCELLED_ERROR
};

async function onMessage(message, sender) {
	if (message.method.endsWith(".download")) {
		business.onDownloadStart(sender.tab.id);
		try {
			return await keepAlive(() => downloadTabPage(message, sender.tab));
		} finally {
			business.onDownloadEnd(sender.tab.id);
		}
	}
	if (message.method.endsWith(".disableGDrive")) {
		const authInfo = await config.getAuthInfo();
		config.removeAuthInfo();
		await gDrive.revokeAuthToken(authInfo && (authInfo.accessToken || authInfo.revokableAccessToken));
		return {};
	}
	if (message.method.endsWith(".disableDropbox")) {
		const authInfo = await config.getDropboxAuthInfo();
		config.removeDropboxAuthInfo();
		await dropbox.revokeAuthToken(authInfo && (authInfo.accessToken || authInfo.revokableAccessToken));
		return {};
	}
	if (message.method.endsWith(".end")) {
		if (message.hash) {
			try {
				await proof.add(message.hash, Object.assign({ incognito: sender.tab.incognito }, message));
			} catch (error) {
				ui.onError(sender.tab.id, error.message, error.link, error.stack);
			}
		}
		business.onSaveEnd(message.taskId);
		return {};
	}
	if (message.method.endsWith(".getInfo")) {
		return business.getTasksInfo();
	}
	if (message.method.endsWith(".cancel")) {
		if (message.taskId) {
			await business.cancelTask(message.taskId);
		} else {
			business.cancel(sender.tab.id);
		}
		return {};
	}
	if (message.method.endsWith(".cancelAll")) {
		await business.cancelAllTasks();
		return {};
	}
	if (message.method.endsWith(".pause")) {
		await business.pauseTasks();
		return {};
	}
	if (message.method.endsWith(".resume")) {
		await business.resumeTasks();
		return {};
	}
	if (message.method.endsWith(".continue")) {
		await business.continueTask(message.taskId);
		return {};
	}
	if (message.method.endsWith(".pageLeft")) {
		business.onPageLeft(message.taskId);
		return {};
	}
	if (message.method.endsWith(".resourcesPending")) {
		business.onResourcesPending(sender.tab.id, message.taskId, message.delay);
		return {};
	}
	if (message.method.endsWith(".saveUrls")) {
		return business.saveUrls(message.urls, {}, message.profileName);
	}
}

async function downloadTabPage(message, tab) {
	const tabId = tab.id;
	let contents;
	if (message.blobURL) {
		try {
			message.url = message.blobURL;
			if (message.compressContent) {
				message.pageData = await yabson.parse(new Uint8Array(await (await fetch(message.blobURL)).arrayBuffer()));
				await downloadCompressedContent(message, tab);
			} else {
				const blob = await (await fetch(message.blobURL)).blob();
				await downloadContent(blob, message, tab);
			}
			// eslint-disable-next-line no-unused-vars
		} catch (error) {
			return { error: true };
		} finally {
			try {
				await offscreen.revokeObjectURL(message.blobURL);
				// eslint-disable-next-line no-unused-vars
			} catch (error) {
				// ignored
			}
		}
	} else if (message.compressContent) {
		let parser = tabData.get(tabId);
		if (!parser) {
			parser = yabson.getParser();
			tabData.set(tabId, parser);
		}
		if (message.data) {
			await parser.next(new Uint8Array(message.data));
		} else {
			tabData.delete(tabId);
			const result = await parser.next();
			const message = result.value;
			await downloadCompressedContent(message, tab);
		}
	} else {
		if (message.truncated) {
			contents = partialContents.get(tabId);
			if (!contents) {
				contents = [];
				partialContents.set(tabId, contents);
			}
			contents.push(message.content);
			if (message.finished) {
				partialContents.delete(tabId);
			}
		} else if (message.content) {
			contents = [message.content];
		}
		if (!message.truncated || message.finished) {
			message.content = contents.join("");
			try {
				message.url = await offscreen.getBlobURL(Array.from(new TextEncoder().encode(message.content)), message.mimeType);
				await downloadContent(new Blob(contents, { type: message.mimeType }), message, tab);
			} finally {
				try {
					await offscreen.revokeObjectURL(message.url);
					// eslint-disable-next-line no-unused-vars
				} catch (error) {
					// ignored
				}
			}
		}
	}
	return {};
}

async function downloadContent(blob, message, tab) {
	const tabId = tab.id;
	try {
		checkCancelled(business.getTaskInfo(message.taskId));
		let skipped;
		const prompt = filename => promptUploadFilename(tabId, message.taskId, filename);
		let response;
		if (message.openEditor) {
			ui.onEdit(tabId);
			await editor.open({ tabIndex: tab.index + 1, filename: message.filename, content: await blob.text(), url: message.originalUrl });
		} else if (message.saveToClipboard) {
			await offscreen.saveToClipboard(await blob.text(), message.mimeType);
		} else if (message.saveWithWebDAV) {
			response = await saveWithWebDAV(message.taskId, message.filename, blob, message.webDAVURL, message.webDAVUser, message.webDAVPassword, { filenameConflictAction: message.filenameConflictAction, prompt });
		} else if (message.saveWithMCP) {
			response = await saveWithMCP(message.taskId, message.filename, blob, message.mcpServerUrl, message.mcpAuthToken, { filenameConflictAction: message.filenameConflictAction, prompt });
		} else if (message.saveToGDrive) {
			response = await saveToGDrive(message.taskId, message.filename, blob, {
				forceWebAuthFlow: message.forceWebAuthFlow
			}, {
				onProgress: (offset, size) => ui.onUploadProgress(tabId, offset, size),
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else if (message.saveToDropbox) {
			response = await saveToDropbox(message.taskId, message.filename, blob, {
				onProgress: (offset, size) => ui.onUploadProgress(tabId, offset, size),
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else if (message.saveToGitHub) {
			response = await saveToGitHub(message.taskId, message.filename, blob, message.githubToken, message.githubUser, message.githubRepository, message.githubBranch, {
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
			await response.pushPromise;
		} else if (message.saveWithCompanion) {
			await companion.save({
				filename: message.filename,
				content: await blob.text(),
				title: message.title,
				url: message.originalUrl,
				filenameConflictAction: message.filenameConflictAction
			});
		} else if (message.saveToRestFormApi) {
			response = await saveToRestFormApi(
				message.taskId,
				message.filename,
				blob,
				message.originalUrl,
				message.saveToRestFormApiToken,
				message.saveToRestFormApiUrl,
				message.saveToRestFormApiFileFieldName,
				message.saveToRestFormApiUrlFieldName
			);
		} else if (message.saveToS3) {
			response = await saveToS3(message.taskId, message.filename, blob, message.S3Domain, message.S3Region, message.S3Bucket, message.S3AccessKey, message.S3SecretKey, {
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else {
			const testSkip = await testSkipSave(message.filename, message);
			skipped = testSkip.skipped;
			if (!skipped) {
				message.filenameConflictAction = testSkip.filenameConflictAction;
				response = await downloadPage(message, {
					confirmFilename: message.confirmFilename,
					incognito: tab.incognito,
					filenameConflictAction: message.filenameConflictAction,
					filenameReplacementCharacter: message.filenameReplacementCharacter,
					filenameReplacedCharacters: message.filenameReplacedCharacters,
					filenameReplacementCharacters: message.filenameReplacementCharacters,
					bookmarkId: message.bookmarkId,
					replaceBookmarkURL: message.replaceBookmarkURL,
					includeInfobar: message.includeInfobar,
					openInfobar: message.openInfobar,
					animateInfobar: message.animateInfobar,
					infobarPositionAbsolute: message.infobarPositionAbsolute,
					infobarPositionTop: message.infobarPositionTop,
					infobarPositionBottom: message.infobarPositionBottom,
					infobarPositionLeft: message.infobarPositionLeft,
					infobarPositionRight: message.infobarPositionRight
				});
				if (!response || response.cancelled) {
					throw new Error(UPLOAD_CANCELLED_ERROR);
				}
			}
		}
		skipped = skipped || Boolean(response && response.skipped);
		if (message.bookmarkId && message.replaceBookmarkURL && response && HTTP_URL_REGEXP.test(response.url)) {
			await bookmarks.update(message.bookmarkId, { url: response.url });
		}
		ui.onEnd(tabId);
		if (message.openSavedPage && !message.openEditor && !skipped) {
			const uploadedPageURL = getUploadedPageURL(message, response);
			if (uploadedPageURL) {
				await openTab(tab, uploadedPageURL);
			} else {
				const viewerBlobURL = await offscreen.getBlobURL(Array.from(new Uint8Array(await blob.arrayBuffer())), message.mimeType);
				await openViewerTab(tab, viewerBlobURL);
			}
		}
		if (message.hash && !message.openEditor && !skipped) {
			await proof.add(message.hash, Object.assign({ incognito: tab.incognito }, message), response);
		}
	} catch (error) {
		if (!error.message || error.message != UPLOAD_CANCELLED_ERROR) {
			console.error(error); // eslint-disable-line no-console
			ui.onError(tabId, error.message, error.link, error.stack);
		}
	} finally {
		if (message.url) {
			try {
				await offscreen.revokeObjectURL(message.url);
				// eslint-disable-next-line no-unused-vars
			} catch (error) {
				// ignored
			}
		}
	}
}

async function downloadCompressedContent(message, tab) {
	const tabId = tab.id;
	const pageData = message.pageData;
	const archivePage = { tab, message, url: pageData.url || tab.url, title: pageData.title };
	if (business.addArchivePage(message.taskId, archivePage)) {
		try {
			const options = {
				url: archivePage.url,
				tabId,
				disableCompression: message.disableCompression,
				removeSavedDate: message.removeSavedDate
			};
			if (archivePage.persistent) {
				options.archivePage = {
					position: archivePage.position,
					url: archivePage.url,
					title: archivePage.title,
					filename: message.filename,
					date: Date.now()
				};
			}
			({ url: archivePage.blobURL } = await offscreen.compressPage(pageData, options));
			archivePage.saved = archivePage.persistent;
			message.pageData = null;
			ui.onEnd(tabId);
		} catch (error) {
			console.error(error); // eslint-disable-line no-console
			ui.onError(tabId, error.message, error.link, error.stack);
		}
	} else if (!message.archiveTask) {
		await saveCompressedContent(message, tab, pageData.mimeType, () => offscreen.compressPage(pageData, {
			addProof: message.addProof && !message.openEditor,
			insertTextBody: message.insertTextBody,
			url: pageData.url || tab.url,
			createRootDirectory: message.createRootDirectory,
			tabId,
			selfExtractingArchive: message.selfExtractingArchive,
			disableCompression: message.disableCompression,
			extractDataFromPage: message.extractDataFromPage,
			preventAppendedData: message.preventAppendedData,
			removeSavedDate: message.removeSavedDate,
			maxAppendedDataLength: message.maxAppendedDataLength,
			insertCanonicalLink: message.insertCanonicalLink,
			insertMetaNoIndex: message.insertMetaNoIndex,
			insertMetaCSP: message.insertMetaCSP,
			blockImages: message.blockImages,
			linkBlockedImages: message.linkBlockedImages,
			includeBOM: message.includeBOM,
			password: message.password,
			embeddedImage: message.embeddedImage
		}));
	}
}

async function downloadArchive(archive) {
	const pages = archive.pages.filter(page => page && page.blobURL);
	if (pages.length) {
		const { tab, message, saveOptions } = pages[0];
		await saveArchive(pages, Object.assign({}, message, saveOptions), tab);
		if (archive.failedTabs.length) {
			const displayedTab = await getArchiveErrorTab(pages.map(page => page.tab));
			ui.onError(displayedTab.id, archive.failedTabs.length + ARCHIVE_FAILURE_COUNT_MESSAGE + archive.failedTabs.map(failedTab => failedTab.url).join(ARCHIVE_FAILURE_SEPARATOR));
		}
	}
}

async function getArchiveErrorTab(savedTabs) {
	let displayedTab;
	try {
		const activeTab = (await browser.tabs.query({ active: true, windowId: savedTabs[0].windowId }))[0];
		displayedTab = activeTab && savedTabs.find(tab => tab.id == activeTab.id);
		if (!displayedTab) {
			displayedTab = savedTabs[0];
			await browser.tabs.update(displayedTab.id, { active: true });
		}
		// eslint-disable-next-line no-unused-vars
	} catch (error) {
		// ignored
	}
	return displayedTab || savedTabs[0];
}

async function saveArchive(pages, message, tab) {
	const mimeType = message.selfExtractingArchive ? SELF_EXTRACTING_ARCHIVE_MIME_TYPE : ARCHIVE_MIME_TYPE;
	const archiveMessage = Object.assign({}, message, { url: null, taskId: undefined, mimeType });
	await keepAlive(() => saveCompressedContent(archiveMessage, tab, mimeType, () => offscreen.createPagesArchive(pages.map(page => ({
		id: page.id,
		url: page.url,
		title: page.title,
		blobURL: page.blobURL
	})), {
		addProof: archiveMessage.addProof,
		selfExtractingArchive: message.selfExtractingArchive,
		extractDataFromPage: message.extractDataFromPage,
		preventAppendedData: message.preventAppendedData,
		removeSavedDate: message.removeSavedDate,
		maxAppendedDataLength: message.maxAppendedDataLength,
		insertCanonicalLink: message.insertCanonicalLink,
		insertMetaNoIndex: message.insertMetaNoIndex,
		insertMetaCSP: message.insertMetaCSP,
		blockImages: message.blockImages,
		linkBlockedImages: message.linkBlockedImages,
		includeBOM: message.includeBOM,
		insertSingleFileComment: true,
		dedupPages: message.archiveDedupPages,
		markUnarchivedLinks: message.archiveMarkUnarchivedLinks,
		pageTransitions: message.archivePageTransitions,
		createRootDirectory: message.createRootDirectory,
		tocPage: message.archiveTableOfContents
	})));
}

async function saveCompressedContent(message, tab, mimeType, compress) {
	const tabId = tab.id;
	let blobURI, viewerOpened;
	try {
		const prompt = filename => promptUploadFilename(tabId, message.taskId, filename);
		let skipped, response, downloadCancelled;
		let hash;
		({ url: blobURI, hash } = await compress());
		checkCancelled(business.getTaskInfo(message.taskId));
		if (message.openEditor) {
			ui.onEdit(tabId);
			const content = Array.from(new Uint8Array(await (await fetch(blobURI)).arrayBuffer()));
			await editor.open({
				tabIndex: tab.index + 1,
				filename: message.filename,
				content,
				compressContent: message.compressContent,
				selfExtractingArchive: message.selfExtractingArchive,
				disableCompression: message.disableCompression,
				extractDataFromPage: message.extractDataFromPage,
				insertTextBody: message.insertTextBody,
				insertMetaCSP: message.insertMetaCSP,
				embeddedImage: message.embeddedImage,
				url: message.originalUrl
			});
		} else if (message.foregroundSave || message.sharePage) {
			const blob = await (await fetch(blobURI)).blob();
			response = await downloadPageForeground(message.taskId, message.filename, blob, mimeType, tabId, {
				foregroundSave: message.foregroundSave,
				sharePage: message.sharePage
			});
			if (response && response.error) {
				throw new Error(response.error);
			}
			downloadCancelled = Boolean(response && response.cancelled);
		} else if (message.saveWithWebDAV) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveWithWebDAV(message.taskId, message.filename, blob, message.webDAVURL, message.webDAVUser, message.webDAVPassword, { filenameConflictAction: message.filenameConflictAction, prompt });
		} else if (message.saveWithMCP) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveWithMCP(message.taskId, message.filename, blob, message.mcpServerUrl, message.mcpAuthToken, { filenameConflictAction: message.filenameConflictAction, prompt });
		} else if (message.saveToGDrive) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveToGDrive(message.taskId, message.filename, blob, {
				forceWebAuthFlow: message.forceWebAuthFlow
			}, {
				onProgress: (offset, size) => ui.onUploadProgress(tabId, offset, size),
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else if (message.saveToDropbox) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveToDropbox(message.taskId, message.filename, blob, {
				onProgress: (offset, size) => ui.onUploadProgress(tabId, offset, size),
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else if (message.saveToGitHub) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveToGitHub(message.taskId, message.filename, blob, message.githubToken, message.githubUser, message.githubRepository, message.githubBranch, {
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
			await response.pushPromise;
		} else if (message.saveToRestFormApi) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveToRestFormApi(
				message.taskId,
				message.filename,
				blob,
				message.originalUrl,
				message.saveToRestFormApiToken,
				message.saveToRestFormApiUrl,
				message.saveToRestFormApiFileFieldName,
				message.saveToRestFormApiUrlFieldName
			);
		} else if (message.saveToS3) {
			const blob = await (await fetch(blobURI)).blob();
			response = await saveToS3(message.taskId, message.filename, blob, message.S3Domain, message.S3Region, message.S3Bucket, message.S3AccessKey, message.S3SecretKey, {
				filenameConflictAction: message.filenameConflictAction,
				prompt
			});
		} else {
			if (message.backgroundSave) {
				const testSkip = await testSkipSave(message.filename, message);
				skipped = testSkip.skipped;
				if (!skipped) {
					message.filenameConflictAction = testSkip.filenameConflictAction;
					message.url = blobURI;
					response = await downloadPage(message, {
						confirmFilename: message.confirmFilename,
						incognito: tab.incognito,
						filenameConflictAction: message.filenameConflictAction,
						filenameReplacementCharacter: message.filenameReplacementCharacter,
						filenameReplacedCharacters: message.filenameReplacedCharacters,
						filenameReplacementCharacters: message.filenameReplacementCharacters,
						bookmarkId: message.bookmarkId,
						replaceBookmarkURL: message.replaceBookmarkURL,
						includeInfobar: message.includeInfobar,
						openInfobar: message.openInfobar,
						animateInfobar: message.animateInfobar,
						infobarPositionAbsolute: message.infobarPositionAbsolute,
						infobarPositionTop: message.infobarPositionTop,
						infobarPositionBottom: message.infobarPositionBottom,
						infobarPositionLeft: message.infobarPositionLeft,
						infobarPositionRight: message.infobarPositionRight
					});
					downloadCancelled = Boolean(response && response.cancelled);
				}
			} else {
				const blob = await (await fetch(blobURI)).blob();
				await downloadPageForeground(message.taskId, message.filename, blob, message.mimeType, tabId);
			}
		}
		skipped = skipped || Boolean(response && response.skipped);
		if (message.bookmarkId && message.replaceBookmarkURL && response && HTTP_URL_REGEXP.test(response.url)) {
			await bookmarks.update(message.bookmarkId, { url: response.url });
		}
		ui.onEnd(tabId);
		if (message.openSavedPage && !message.openEditor && !skipped && !downloadCancelled) {
			const uploadedPageURL = getUploadedPageURL(message, response);
			if (uploadedPageURL) {
				await openTab(tab, uploadedPageURL);
			} else {
				await openViewerTab(tab, blobURI, { compressed: true });
				viewerOpened = true;
			}
		}
		if (hash && !skipped && !downloadCancelled) {
			await proof.add(hash, Object.assign({ incognito: tab.incognito }, message), response);
		}
	} catch (error) {
		if (!error.message || error.message != UPLOAD_CANCELLED_ERROR) {
			console.error(error); // eslint-disable-line no-console
			ui.onError(tabId, error.message, error.link, error.stack);
		}
	} finally {
		if (!viewerOpened && blobURI) {
			try {
				await offscreen.revokeObjectURL(blobURI);
				// eslint-disable-next-line no-unused-vars
			} catch (error) {
				// ignored
			}
		}
	}
}

function getUploadedPageURL(message, response) {
	if (message.saveToRestFormApi && response && HTTP_URL_REGEXP.test(response.url)) {
		return response.url;
	}
}

async function openViewerTab(tab, blobURL, { compressed } = {}) {
	const viewerTab = await openTab(tab, "/src/ui/pages/viewer.html?" + (compressed ? "compressed&" : "") + "blobURI=" + blobURL);
	viewerBlobURLs.set(viewerTab.id, blobURL);
}

function openTab(tab, url) {
	const createTabProperties = { active: true, url, windowId: tab.windowId };
	if (tab.index != null) {
		createTabProperties.index = tab.index + 1;
	}
	return browser.tabs.create(createTabProperties);
}

function encodeSharpCharacter(path) {
	return path.replace(/%/g, "%25").replace(/#/g, "%23");
}

function getRegExp(string) {
	return string.replace(REGEXP_ESCAPE, "\\$1");
}

async function getAuthInfo(authOptions, force) {
	let authInfo = await config.getAuthInfo();
	const options = {
		interactive: true,
		forceWebAuthFlow: authOptions.forceWebAuthFlow,
		launchWebAuthFlow: (options, authFlow) => launchWebAuthFlow(options, authFlow),
		extractAuthCode: (authURL, authFlow) => extractAuthCode(authURL, authFlow)
	};
	gDrive.setAuthInfo(authInfo, options);
	if (!authInfo || !authInfo.accessToken || force) {
		authInfo = await gDrive.auth(options);
		if (authInfo) {
			await config.setAuthInfo(authInfo);
		} else {
			await config.removeAuthInfo();
		}
	}
	return authInfo;
}

async function getDropboxAuthInfo(force) {
	let authInfo = await config.getDropboxAuthInfo();
	const options = {
		launchWebAuthFlow: (options, authFlow) => launchWebAuthFlow(options, authFlow),
		extractAuthCode: (authURL, authFlow) => extractAuthCode(authURL, authFlow)
	};
	dropbox.setAuthInfo(authInfo);
	if (!authInfo || !authInfo.accessToken || force) {
		authInfo = await dropbox.auth(options);
		if (authInfo) {
			await config.setDropboxAuthInfo(authInfo);
		} else {
			await config.removeDropboxAuthInfo();
		}
	}
	return authInfo;
}

function checkCancelled(taskInfo) {
	if (taskInfo && taskInfo.cancelled) {
		throw new Error(UPLOAD_CANCELLED_ERROR);
	}
}

function getUploadError(error, taskInfo, destination) {
	const cancelled = (taskInfo && taskInfo.cancelled) || error.message == UPLOAD_CANCELLED_ERROR;
	return new Error(cancelled ? UPLOAD_CANCELLED_ERROR : `${error.message} (${destination})`, { cause: error });
}

async function saveToGitHub(taskId, filename, content, githubToken, githubUser, githubRepository, githubBranch, { filenameConflictAction, prompt }) {
	const taskInfo = business.getTaskInfo(taskId);
	try {
		checkCancelled(taskInfo);
		const client = new GitHub(githubToken, githubUser, githubRepository, githubBranch);
		business.setCancelCallback(taskId, () => client.abort());
		const response = await client.upload(filename, content, { filenameConflictAction, prompt });
		checkCancelled(taskInfo);
		return response;
	} catch (error) {
		throw getUploadError(error, taskInfo, "GitHub");
	}
}

async function saveToS3(taskId, filename, blob, domain, region, bucket, accessKey, secretKey, { filenameConflictAction, prompt }) {
	const taskInfo = business.getTaskInfo(taskId);
	try {
		checkCancelled(taskInfo);
		const client = new S3(region, bucket, accessKey, secretKey, domain);
		business.setCancelCallback(taskId, () => client.abort());
		const response = await client.upload(filename, blob, { filenameConflictAction, prompt });
		checkCancelled(taskInfo);
		return response;
	} catch (error) {
		throw getUploadError(error, taskInfo, "S3");
	}
}

async function saveWithWebDAV(taskId, filename, content, url, username, password, { filenameConflictAction, prompt }) {
	const taskInfo = business.getTaskInfo(taskId);
	try {
		checkCancelled(taskInfo);
		const client = new WebDAV(url, username, password);
		business.setCancelCallback(taskId, () => client.abort());
		const response = await client.upload(filename, content, { filenameConflictAction, prompt });
		checkCancelled(taskInfo);
		return response;
	} catch (error) {
		throw getUploadError(error, taskInfo, "WebDAV");
	}
}

async function saveWithMCP(taskId, filename, content, serverUrl, authToken, { filenameConflictAction, prompt }) {
	const taskInfo = business.getTaskInfo(taskId);
	try {
		checkCancelled(taskInfo);
		const client = new MCP(serverUrl, authToken);
		business.setCancelCallback(taskId, () => client.abort());
		const response = await client.upload(filename, content, { filenameConflictAction, prompt });
		checkCancelled(taskInfo);
		return response;
	} catch (error) {
		throw getUploadError(error, taskInfo, "MCP");
	}
}

async function saveToGDrive(taskId, filename, blob, authOptions, uploadOptions, taskInfo = business.getTaskInfo(taskId)) {
	try {
		await getAuthInfo(authOptions);
		checkCancelled(taskInfo);
		const response = await gDrive.upload(filename, blob, uploadOptions, callback => business.setCancelCallback(taskId, callback));
		checkCancelled(taskInfo);
		return response;
	}
	catch (error) {
		if (error.message == "invalid_token") {
			let authInfo;
			try {
				authInfo = await gDrive.refreshAuthToken();
			} catch (error) {
				if (error.message == "unknown_token") {
					authInfo = await getAuthInfo(authOptions, true);
				} else {
					throw getUploadError(error, taskInfo, "Google Drive");
				}
			}
			if (authInfo) {
				await config.setAuthInfo(authInfo);
			} else {
				await config.removeAuthInfo();
			}
			return await saveToGDrive(taskId, filename, blob, authOptions, uploadOptions, taskInfo);
		} else {
			throw getUploadError(error, taskInfo, "Google Drive");
		}
	}
}

async function saveToDropbox(taskId, filename, blob, uploadOptions, taskInfo = business.getTaskInfo(taskId)) {
	try {
		await getDropboxAuthInfo();
		checkCancelled(taskInfo);
		const response = await dropbox.upload(filename, blob, uploadOptions, callback => business.setCancelCallback(taskId, callback));
		checkCancelled(taskInfo);
		return response;
	}
	catch (error) {
		if (error.message == "invalid_token") {
			let authInfo;
			try {
				authInfo = await dropbox.refreshAuthToken();
			} catch (error) {
				if (error.message == "unknown_token") {
					authInfo = await getDropboxAuthInfo(true);
				} else {
					throw getUploadError(error, taskInfo, "Dropbox");
				}
			}
			if (authInfo) {
				await config.setDropboxAuthInfo(authInfo);
			} else {
				await config.removeDropboxAuthInfo();
			}
			return await saveToDropbox(taskId, filename, blob, uploadOptions, taskInfo);
		} else {
			throw getUploadError(error, taskInfo, "Dropbox");
		}
	}
}

async function testSkipSave(filename, options) {
	let skipped, filenameConflictAction = options.filenameConflictAction;
	if (filenameConflictAction == CONFLICT_ACTION_SKIP) {
		const downloadItems = await browser.downloads.search({
			filenameRegex: "(\\\\|/)" + getRegExp(filename) + "$",
			exists: true
		});
		if (downloadItems.length) {
			skipped = true;
		} else {
			filenameConflictAction = CONFLICT_ACTION_UNIQUIFY;
		}
	}
	return { skipped, filenameConflictAction };
}

async function promptUploadFilename(tabId, taskId, filename) {
	filename = await promptFilename(tabId, filename);
	if (!filename) {
		await business.cancelTask(taskId);
		throw new Error(UPLOAD_CANCELLED_ERROR);
	}
	return filename;
}

function promptFilename(tabId, filename) {
	return sendMessage(tabId, { method: "content.prompt", message: browser.i18n.getMessage("promptFilenameConflict"), value: filename });
}

async function downloadPage(pageData, options) {
	const downloadInfo = {
		url: pageData.url,
		saveAs: options.confirmFilename,
		filename: pageData.filename,
		conflictAction: options.filenameConflictAction
	};
	if (options.incognito) {
		downloadInfo.incognito = true;
	}
	const downloadData = await download(downloadInfo, options);
	if (downloadData.filename) {
		let url = downloadData.filename;
		if (!url.startsWith("file:")) {
			if (url.startsWith("/")) {
				url = url.substring(1);
			}
			url = "file:///" + encodeSharpCharacter(url);
		}
		return { url, downloadedFilename: downloadData.filename, requestedFilename: downloadData.requestedFilename };
	}
	if (downloadData.cancelled) {
		await business.cancelTask(pageData.taskId);
		return { cancelled: true };
	}
}

async function saveToRestFormApi(taskId, filename, content, url, token, restApiUrl, fileFieldName, urlFieldName) {
	const taskInfo = business.getTaskInfo(taskId);
	try {
		checkCancelled(taskInfo);
		const client = new RestFormApi(token, restApiUrl, fileFieldName, urlFieldName);
		business.setCancelCallback(taskId, () => client.abort());
		const response = await client.upload(filename, content, url);
		checkCancelled(taskInfo);
		return response;
	} catch (error) {
		throw getUploadError(error, taskInfo, "RestFormApi");
	}
}

async function downloadPageForeground(taskId, filename, content, mimeType, tabId, { foregroundSave, sharePage } = {}) {
	const serializer = yabson.getSerializer({
		filename,
		taskId,
		foregroundSave,
		sharePage,
		content: await content.arrayBuffer(),
		mimeType
	});
	for await (const data of serializer) {
		await sendMessage(tabId, {
			method: "content.download",
			data: Array.from(data)
		});
	}
	return sendMessage(tabId, { method: "content.download" });
}