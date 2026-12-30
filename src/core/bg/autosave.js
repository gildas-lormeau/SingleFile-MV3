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

/* global browser, fetch */

import * as config from "./config.js";
import * as business from "./business.js";
import * as companion from "./companion.js";
import * as downloads from "./downloads.js";
import { keepAlive } from "./keep-alive.js";
import * as tabsData from "./tabs-data.js";
import * as ui from "./../../ui/bg/index.js";
import * as proof from "./proof.js";
import { autoSaveIsEnabled } from "./autosave-util.js";
import * as offscreen from "./offscreen.js";
import * as autosaveStore from "./autosave-store.js";

const pendingMessages = {};
const replacedTabIds = {};
const pendingMessagesRestored = restorePendingMessages();

export {
	onMessage,
	onMessageExternal,
	onInit,
	onTabUpdated,
	onTabRemoved,
	onTabDiscarded,
	onTabReplaced
};

async function onMessage(message, sender) {
	if (message.method.endsWith(".save")) {
		await pendingMessagesRestored;
		const tab = sender.tab || { id: message.tabId, index: message.tabIndex, url: message.url, incognito: message.incognito };
		if (message.autoSaveBeforeUnload) {
			if (sender.tab) {
				message.tab = sender.tab;
				setPendingMessage(sender.tab.id, message);
			}
		} else if (!message.autoSaveUnload && (message.autoSaveDiscard || message.autoSaveRemove)) {
			const pendingMessage = pendingMessages[tab.id];
			if (pendingMessage && ((pendingMessage.removed && message.autoSaveRemove) || (pendingMessage.discarded && message.autoSaveDiscard))) {
				deletePendingMessage(tab.id);
				await saveContent(message, tab);
			} else if (sender.tab) {
				message.tab = sender.tab;
				setPendingMessage(sender.tab.id, message);
			}
		} else {
			deletePendingMessage(message.tabId);
			await saveContent(message, tab);
		}
		return {};
	}
	if (message.method.endsWith(".unload")) {
		await pendingMessagesRestored;
		const pendingMessage = pendingMessages[message.tabId];
		if (pendingMessage && pendingMessage.autoSaveBeforeUnload && pendingMessage.autoSaveUnload) {
			deletePendingMessage(message.tabId);
			await saveContent(pendingMessage, pendingMessage.tab);
		}
		return {};
	}
}

async function onTabUpdated(tabId) {
	await pendingMessagesRestored;
	const pendingMessage = pendingMessages[tabId];
	if (!pendingMessage || !(pendingMessage.autoSaveBeforeUnload && pendingMessage.autoSaveUnload)) {
		deletePendingMessage(tabId);
	}
}

async function onTabRemoved(tabId) {
	await pendingMessagesRestored;
	const message = pendingMessages[tabId];
	if (message) {
		deletePendingMessage(tabId);
		if (message.autoSaveRemove || (message.autoSaveBeforeUnload && message.autoSaveUnload)) {
			await saveContent(message, message.tab);
		}
	} else {
		pendingMessages[tabId] = { removed: true };
	}
}

async function onTabDiscarded(tabId) {
	await pendingMessagesRestored;
	const message = pendingMessages[tabId];
	if (message) {
		deletePendingMessage(tabId);
		if (!message.autoSaveBeforeUnload || message.autoSaveDiscard) {
			await saveContent(message, message.tab);
		}
	} else {
		pendingMessages[tabId] = { discarded: true };
	}
}

async function onTabReplaced(addedTabId, removedTabId) {
	await pendingMessagesRestored;
	if (pendingMessages[removedTabId] && !pendingMessages[addedTabId]) {
		setPendingMessage(addedTabId, pendingMessages[removedTabId]);
		deletePendingMessage(removedTabId);
		replacedTabIds[removedTabId] = addedTabId;
	}
}

async function restorePendingMessages() {
	try {
		const entries = await autosaveStore.getEntries();
		await Promise.all(entries.map(async ([tabId, message]) => {
			let tab;
			try {
				tab = await browser.tabs.get(tabId);
			} catch {
				// ignored
			}
			if (tab && tab.url == message.url) {
				pendingMessages[tabId] = message;
			} else {
				await autosaveStore.remove(tabId);
			}
		}));
	} catch {
		// ignored
	}
}

function setPendingMessage(tabId, message) {
	pendingMessages[tabId] = message;
	if (message.autoSaveDiscard) {
		autosaveStore.set(tabId, message).catch(() => { });
	}
}

function deletePendingMessage(tabId) {
	const message = pendingMessages[tabId];
	delete pendingMessages[tabId];
	if (message && message.autoSaveDiscard) {
		autosaveStore.remove(tabId).catch(() => { });
	}
}

async function onMessageExternal(message, currentTab) {
	if (message.method == "enableAutoSave") {
		const allTabsData = await tabsData.get(currentTab.id);
		allTabsData[currentTab.id].autoSave = message.enabled;
		await tabsData.set(allTabsData);
		ui.refreshTab(currentTab);
	}
	if (message.method == "isAutoSaveEnabled") {
		return autoSaveIsEnabled(currentTab);
	}
}

async function onInit(tab) {
	const [options, autoSaveEnabled] = await Promise.all([config.getOptions(tab.url, true), autoSaveIsEnabled(tab)]);
	if (options && ((options.autoSaveLoad || options.autoSaveLoadOrUnload) && autoSaveEnabled)) {
		business.saveTabs([tab], { autoSave: true });
	}
}

async function saveContent(message, tab) {
	await keepAlive(() => savePageContent(message, tab));
}

async function savePageContent(message, tab) {
	const tabId = tab.id;
	if (message.taskId) {
		business.onSaveStart(message.taskId);
	}
	const options = await config.getOptions(tab.url, true);
	if (options) {
		ui.onStart(tabId, 1, true);
		options.content = message.content;
		options.url = message.url;
		options.frames = message.frames;
		options.canvases = message.canvases;
		options.fonts = message.fonts;
		options.stylesheets = message.stylesheets;
		options.images = message.images;
		options.posters = message.posters;
		options.videos = message.videos;
		options.usedFonts = message.usedFonts;
		options.usedFontsCharacters = message.usedFontsCharacters;
		options.shadowRoots = message.shadowRoots;
		options.referrer = message.referrer;
		options.updatedResources = message.updatedResources;
		options.worklets = message.worklets;
		options.adoptedStyleSheets = message.adoptedStyleSheets;
		options.visitDate = new Date(message.visitDate);
		options.backgroundTab = true;
		options.autoSave = true;
		options.incognito = tab.incognito;
		options.tabId = tabId;
		options.tabIndex = tab.index;
		let pageData, saveError;
		try {
			if (options.autoSaveExternalSave) {
				await companion.externalSave(options);
			} else {
				pageData = await offscreen.processPage(options);
				downloads.checkCancelled(business.getTaskInfo(message.taskId));
				let skipped, pageDownload;
				if (!options.saveToGDrive && !options.saveWithWebDAV && !options.saveWithMCP && !options.saveToGitHub && !options.saveToDropbox && !options.saveWithCompanion && !options.saveToRestFormApi && !options.saveToS3) {
					const testSkip = await downloads.testSkipSave(pageData.filename, options);
					skipped = testSkip.skipped;
					options.filenameConflictAction = testSkip.filenameConflictAction;
				}
				if (!skipped) {
					if (options.saveToGDrive) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveToGDrive(message.taskId, pageData.filename, content, {
							forceWebAuthFlow: options.forceWebAuthFlow
						}, {
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveToDropbox) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveToDropbox(message.taskId, pageData.filename, content, {
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveWithWebDAV) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveWithWebDAV(message.taskId, pageData.filename, content, options.webDAVURL, options.webDAVUser, options.webDAVPassword, {
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveWithMCP) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveWithMCP(message.taskId, pageData.filename, content, options.mcpServerUrl, options.mcpAuthToken, {
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveToGitHub) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveToGitHub(message.taskId, pageData.filename, content, options.githubToken, options.githubUser, options.githubRepository, options.githubBranch, {
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveWithCompanion && !options.compressContent) {
						const content = await (await fetch(pageData.url)).text();
						await companion.save({
							filename: pageData.filename,
							content: content,
							title: pageData.title,
							url: options.url,
							filenameConflictAction: options.filenameConflictAction
						});
					} else if (options.saveToRestFormApi) {
						const content = await (await fetch(pageData.url)).blob();
						await downloads.saveToRestFormApi(
							message.taskId,
							pageData.filename,
							content,
							options.url,
							options.saveToRestFormApiToken,
							options.saveToRestFormApiUrl,
							options.saveToRestFormApiFileFieldName,
							options.saveToRestFormApiUrlFieldName
						);
					} else if (options.saveToS3) {
						const content = await (await fetch(pageData.url)).blob();
						pageDownload = await downloads.saveToS3(
							message.taskId,
							pageData.filename,
							content,
							options.S3Domain,
							options.S3Region,
							options.S3Bucket,
							options.S3AccessKey,
							options.S3SecretKey,
							{ filenameConflictAction: options.filenameConflictAction }
						);
					} else {
						pageDownload = await downloads.downloadPage(pageData, options);
					}
					skipped = Boolean(pageDownload && pageDownload.skipped);
					if (options.openSavedPage && !skipped) {
						const createTabProperties = { active: true, url: "/src/ui/pages/viewer.html?compressed=true&blobURI=" + pageData.url, windowId: tab.windowId };
						const index = tab.index;
						try {
							await browser.tabs.get(tabId);
							createTabProperties.index = index + 1;
							// eslint-disable-next-line no-unused-vars
						} catch (error) {
							createTabProperties.index = index;
						}
						browser.tabs.create(createTabProperties);
					}
					if (pageData.hash && !skipped) {
						await proof.add(pageData.hash, Object.assign({}, options, { originalUrl: options.url, title: pageData.title, filename: pageData.filename }), pageDownload);
					}
				}
			}
		} catch (error) {
			if (error.message != downloads.UPLOAD_CANCELLED_ERROR) {
				saveError = error;
				console.error("SingleFile: auto-save failed", options.url, error); // eslint-disable-line no-console
			}
		} finally {
			if (message.taskId) {
				business.onSaveEnd(message.taskId);
			} else if (options.autoClose) {
				browser.tabs.remove(replacedTabIds[tabId] || tabId);
				delete replacedTabIds[tabId];
			}
			if (pageData && pageData.url && !options.openSavedPage) {
				offscreen.revokeObjectURL(pageData.url);
			}
			if (saveError) {
				ui.onError(tabId, saveError.message, saveError.link, saveError.stack);
			} else {
				ui.onEnd(tabId, true);
			}
		}
	} else if (message.taskId) {
		business.onSaveEnd(message.taskId);
	}
}