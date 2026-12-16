import {
	waveformIcon,
	playIcon,
	pauseIcon,
	volumeIcon,
	circularProgress,
	skipBackIcon,
	skipForwardIcon,
	closeIcon,
	settingsIcon,
	turnOffIcon,
	navGeneralIcon,
	navDebugIcon,
	navHistoryIcon,
} from "./icons.js";
import {
	getVoiceAvatarUrl,
	hasBundledVoiceAvatar,
	avatarInitials,
	avatarColor,
} from "./voices.js";
import { languageFlag } from "./languages.js";
import { renderLocalPdfSettings } from "./local-pdf-settings.js";
import { renderTextRulesSettings } from "./text-rules-settings.js";

function formatDuration(remainingSec) {
	const remaining = Math.max(0, Math.ceil(remainingSec));
	const mins = Math.floor(remaining / 60);
	const secs = remaining % 60;
	return { mins: String(mins), secs: String(secs).padStart(2, "0") };
}

// Build download progress button (circular ring with percentage text inside)
function renderDownloadButton(percent) {
	const ring = document.createElement("div");
	ring.className = "progress-ring";

	const progressSvg = circularProgress(percent);
	progressSvg.style.cssText = "width: 100%; height: 100%;";
	ring.appendChild(progressSvg);

	const btn = document.createElement("button");
	btn.className = "btn btn-32 btn-cta";
	btn.style.pointerEvents = "none";
	btn.setAttribute("aria-label", `Downloading: ${percent}%`);
	const pctText = document.createElement("span");
	pctText.style.cssText =
		"font-size: 9px; font-weight: 700; pointer-events: none;";
	pctText.textContent = `${percent}%`;
	btn.appendChild(pctText);
	ring.appendChild(btn);
	return ring;
}

// Build idle play button
function renderIdlePlayButton(hasContent, actions) {
	const btn = document.createElement("button");
	btn.className = "btn btn-32 btn-cta";
	if (!hasContent) btn.classList.add("btn-disabled");
	btn.setAttribute("aria-label", "Play");
	const ic = playIcon();
	ic.style.width = "14px";
	ic.style.height = "14px";
	btn.appendChild(ic);
	if (hasContent) {
		btn.addEventListener("click", (e) => {
			e.stopPropagation();
			console.log("[Pocket Speechify] Play button clicked");
			actions.play();
		});
	}
	return btn;
}

// Build the progress ring + toggle button (no skip buttons — those are persistent)
function renderToggleButton(playbackState, percent, actions) {
	const ring = document.createElement("div");
	ring.className = "progress-ring";

	const progressSvg = circularProgress(percent);
	progressSvg.style.cssText = "width: 100%; height: 100%;";
	ring.appendChild(progressSvg);

	const toggleBtn = document.createElement("button");
	toggleBtn.className = "btn btn-32 btn-cta";

	if (playbackState === "playing") {
		toggleBtn.setAttribute("aria-label", "Pause");
		const ic = pauseIcon();
		ic.style.width = "10px";
		ic.style.height = "12px";
		toggleBtn.appendChild(ic);
		toggleBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			console.log("[Pocket Speechify] Pause button clicked");
			actions.pause();
		});
	} else {
		toggleBtn.setAttribute("aria-label", "Resume");
		const ic = playIcon();
		ic.style.width = "14px";
		ic.style.height = "14px";
		toggleBtn.appendChild(ic);
		toggleBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			console.log("[Pocket Speechify] Resume button clicked");
			actions.resume();
		});
	}

	ring.appendChild(toggleBtn);
	return ring;
}

// Build skip buttons row (created once, reused)
function createSkipButtons(actions) {
	const skipRow = document.createElement("div");
	skipRow.className = "skip-buttons";

	const skipBackBtn = document.createElement("button");
	skipBackBtn.className = "btn btn-16";
	skipBackBtn.setAttribute("aria-label", "Skip back");
	skipBackBtn.style.cssText = "background: transparent; padding: 0;";
	const sbIcon = skipBackIcon();
	sbIcon.style.cssText = "width: 16px; height: 16px;";
	skipBackBtn.appendChild(sbIcon);
	skipBackBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Skip back button clicked");
		actions.skipBack();
	});

	const skipFwdBtn = document.createElement("button");
	skipFwdBtn.className = "btn btn-16";
	skipFwdBtn.setAttribute("aria-label", "Skip forward");
	skipFwdBtn.style.cssText = "background: transparent; padding: 0;";
	const sfIcon = skipForwardIcon();
	sfIcon.style.cssText = "width: 16px; height: 16px;";
	skipFwdBtn.appendChild(sfIcon);
	skipFwdBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Skip forward button clicked");
		actions.skipForward();
	});

	skipRow.appendChild(skipBackBtn);
	skipRow.appendChild(skipFwdBtn);
	return skipRow;
}

export async function initPillPlayer(
	shadow,
	state,
	actions,
	paragraphs,
	options = {},
) {
	let hasContent = options.hasPlayableContent ?? paragraphs.length > 0;
	const initiallyVisible = options.initiallyVisible ?? true;

	// --- Persisted settings ---
	const SETTINGS_KEY = "pocket-speechify-settings";
	const DEFAULT_SETTINGS = { scale: 1.0 };
	const stored = await chrome.storage.local.get(SETTINGS_KEY);
	const settings = { ...DEFAULT_SETTINGS, ...stored[SETTINGS_KEY] };

	function saveSettings() {
		console.log("[Pocket Speechify] Settings saved:", settings);
		return chrome.storage.local.set({ [SETTINGS_KEY]: settings });
	}

	async function reloadExtension() {
		console.log("[Pocket Speechify] Extension reload triggered");
		try {
			await saveSettings();
			const response = await chrome.runtime.sendMessage({ type: "extension-reload", source: "content" });
			if (response?.error) throw new Error(response.error);
		} catch (error) {
			console.error("[Pocket Speechify] Extension reload failed:", error);
			window.alert("Could not reload Pocket Speechify. Refresh this page and try again, or reload it from chrome://extensions.");
		}
	}

	// --- Pill container ---
	const pill = document.createElement("div");
	pill.className = "pill-container";
	pill.style.setProperty("--pill-scale", settings.scale);
	if (!initiallyVisible) {
		pill.style.display = "none";
	}

	// --- Pill main section ---
	const pillMain = document.createElement("div");
	pillMain.className = "pill-main";

	// 1. Summarize button (48x48)
	const summarizeBtn = document.createElement("button");
	summarizeBtn.className = "btn btn-48 btn-standard";
	summarizeBtn.setAttribute("aria-label", "Summarize");
	const waveIcon = waveformIcon();
	waveIcon.style.width = "20px";
	waveIcon.style.height = "20px";
	summarizeBtn.appendChild(waveIcon);
	pillMain.appendChild(summarizeBtn);

	// 2. Duration display (MM:SS)
	const durationEl = document.createElement("div");
	durationEl.className = "duration";
	const minsSpan = document.createElement("span");
	minsSpan.className = "duration-mins";
	const sepSpan = document.createElement("span");
	sepSpan.className = "duration-separator";
	sepSpan.textContent = ":";
	const secsSpan = document.createElement("span");
	secsSpan.className = "duration-secs";

	durationEl.appendChild(minsSpan);
	durationEl.appendChild(sepSpan);
	durationEl.appendChild(secsSpan);
	pillMain.appendChild(durationEl);

	// Set initial duration
	const initState = state.get();
	const initDur = formatDuration(initState.progress.remainingSec);
	minsSpan.textContent = initDur.mins;
	secsSpan.textContent = initDur.secs;

	// 3. Play area — toggle button swaps; skip buttons are persistent
	const playArea = document.createElement("div");
	playArea.className = "play-area";
	playArea.style.cssText =
		"display: flex; flex-direction: column; align-items: center; gap: 4px;";

	// toggleSlot holds either idle play button or progress-ring+toggle
	const toggleSlot = document.createElement("div");
	toggleSlot.appendChild(renderIdlePlayButton(hasContent, actions));
	playArea.appendChild(toggleSlot);

	// Skip buttons — created once, hidden in idle, shown during playing/paused
	const skipButtons = createSkipButtons(actions);
	skipButtons.style.display = "none";
	playArea.appendChild(skipButtons);

	pillMain.appendChild(playArea);

	// 4. Divider (28x2)
	const divider = document.createElement("div");
	divider.className = "divider";
	pillMain.appendChild(divider);

	// 5. Voice selector (32x32)
	const voiceBtn = document.createElement("button");
	voiceBtn.className = "btn btn-32 btn-standard";
	voiceBtn.setAttribute("aria-label", "Voice");
	voiceBtn.style.position = "relative";

	function renderVoiceFallback(voiceId) {
		const fallback = document.createElement("span");
		fallback.className = "voice-avatar-fallback voice-avatar-fallback-small";
		fallback.style.background = avatarColor(voiceId);
		fallback.textContent = avatarInitials(voiceId);
		return fallback;
	}

	function renderVoiceButton(voiceId, languageId) {
		voiceBtn.replaceChildren();

		const flagBadge = document.createElement("span");
		flagBadge.className = "language-flag-badge";
		flagBadge.textContent = languageFlag(languageId);

		if (hasBundledVoiceAvatar(voiceId)) {
			const voiceImg = document.createElement("img");
			voiceImg.style.cssText =
				"width: 26px; height: 26px; border-radius: 50%; object-fit: cover; pointer-events: none;";
			voiceImg.onerror = () => {
				const current = state.get();
				if (
					current.voiceId !== voiceId ||
					current.selectedModelId !== languageId
				)
					return;
				console.log(
					`[Pocket Speechify] Voice avatar fallback triggered for ${voiceId}`,
				);
				voiceBtn.replaceChildren(renderVoiceFallback(voiceId), flagBadge);
			};
			voiceImg.src = getVoiceAvatarUrl(voiceId);
			voiceBtn.appendChild(voiceImg);
		} else {
			voiceBtn.appendChild(renderVoiceFallback(voiceId));
		}

		voiceBtn.appendChild(flagBadge);
	}

	renderVoiceButton(initState.voiceId, initState.selectedModelId);
	voiceBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Voice button clicked");
		state.dispatch({
			panelOpen: state.get().panelOpen === "voice" ? null : "voice",
		});
	});
	pillMain.appendChild(voiceBtn);

	// 6. Speed control (32x32)
	const speedBtn = document.createElement("button");
	speedBtn.className = "btn btn-32 btn-standard";
	speedBtn.setAttribute("aria-label", "Speed");
	const speedText = document.createElement("span");
	speedText.style.cssText =
		"font-size: 11px; font-weight: 700; pointer-events: none;";
	speedText.textContent = `${initState.speed}x`;
	speedBtn.appendChild(speedText);
	speedBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Speed button clicked");
		state.dispatch({
			panelOpen: state.get().panelOpen === "speed" ? null : "speed",
		});
	});
	pillMain.appendChild(speedBtn);

	const volumeBtn = document.createElement("button");
	volumeBtn.className = "btn btn-32 btn-standard volume-button";
	volumeBtn.setAttribute("aria-label", "Volume");
	volumeBtn.setAttribute("aria-controls", "volume-panel");
	function syncVolumeButton(current) {
		volumeBtn.replaceChildren(volumeIcon(current.volume === 0));
		volumeBtn.title = current.volume === 0 ? "Volume: muted" : `Volume: ${Math.round(current.volume * 100)}%`;
		volumeBtn.setAttribute("aria-expanded", String(current.panelOpen === "volume"));
	}
	syncVolumeButton(initState);
	volumeBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Volume button clicked");
		state.dispatch({ panelOpen: state.get().panelOpen === "volume" ? null : "volume" });
	});
	pillMain.appendChild(volumeBtn);

	pill.appendChild(pillMain);

	// --- Pill bottom section (visible on hover) ---
	const pillBottom = document.createElement("div");
	pillBottom.className = "pill-bottom";
	pillBottom.style.marginTop = "8px";

	// About button (32x32)
	const aboutBtn = document.createElement("button");
	aboutBtn.className = "btn btn-32 btn-standard";
	aboutBtn.setAttribute("aria-label", "About");
	const aboutIc = document.createElement("span");
	aboutIc.style.cssText =
		"font-size: 16px; font-weight: 700; line-height: 1; pointer-events: none;";
	aboutIc.textContent = "?";
	aboutBtn.appendChild(aboutIc);
	aboutBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] About button clicked");
		// Read version from manifest
		const manifest = chrome.runtime.getManifest();
		const version = manifest.version_name || manifest.version;
		const name = manifest.name;

		// Toggle about panel
		let aboutPanel = shadow.querySelector(".about-panel");
		if (aboutPanel) {
			aboutPanel.remove();
			return;
		}
		aboutPanel = document.createElement("div");
		aboutPanel.className = "about-panel";
		aboutPanel.style.cssText = [
			"position: absolute",
			"right: 60px",
			"bottom: 0",
			"background: var(--bg-primary)",
			"border-radius: 12px",
			"padding: 16px 20px",
			"box-shadow: var(--panel-shadow), 0px 4px 6px 0px rgba(0,0,0,0.32)",
			"color: var(--text-primary)",
			"font-family: system-ui, sans-serif",
			"font-size: 13px",
			"white-space: nowrap",
			"z-index: 10",
			"animation: panelSlideIn 0.15s ease-out",
		].join("; ");
		const aboutName = document.createElement("div");
		aboutName.style.cssText =
			"font-weight: 700; font-size: 15px; margin-bottom: 4px;";
		aboutName.textContent = name;
		const aboutVersion = document.createElement("div");
		aboutVersion.style.cssText = "color: var(--text-secondary);";
		aboutVersion.textContent = `Version ${version}`;
		const aboutDetails = document.createElement("div");
		aboutDetails.style.cssText =
			"color: var(--text-tertiary); font-size: 11px; margin-top: 8px;";
		aboutDetails.textContent = "pocket-tts WASM · 24kHz";
		aboutPanel.appendChild(aboutName);
		aboutPanel.appendChild(aboutVersion);
		aboutPanel.appendChild(aboutDetails);
		aboutPanel.addEventListener("click", (ev) => {
			ev.stopPropagation();
			console.log("[Pocket Speechify] About panel clicked");
			aboutPanel.remove();
		});
		pill.appendChild(aboutPanel);
	});
	// Settings button (32x32)
	let unsubscribeHistory;
	const settingsBtn = document.createElement("button");
	settingsBtn.className = "btn btn-32 btn-standard";
	settingsBtn.setAttribute("aria-label", "Settings");
	settingsBtn.title = "Settings (⌘-click to reload extension and this page; unsaved page edits may be lost)";
	const settingsIc = settingsIcon();
	settingsIc.style.width = "20px";
	settingsIc.style.height = "20px";
	settingsBtn.appendChild(settingsIc);
	settingsBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Settings button clicked");
		if (e.metaKey) {
			e.preventDefault();
			void reloadExtension();
			return;
		}
		const existing = shadow.querySelector(".settings-dialog");
		if (existing) {
			saveSettings();
			unsubscribeHistory();
			existing.remove();
			return;
		}

		const sections = [
			{ key: "General", icon: navGeneralIcon },
			{ key: "Text rules", icon: navHistoryIcon },
			{ key: "Debug", icon: navDebugIcon },
			{ key: "History", icon: navHistoryIcon },
		];
		let active = "General";
		let textRulesPane;

		const dialog = document.createElement("div");
		dialog.className = "settings-dialog";

		// Left nav
		const nav = document.createElement("nav");
		nav.className = "settings-nav";

		// Right content pane
		const contentPane = document.createElement("div");
		contentPane.className = "settings-content";

		const contentHeader = document.createElement("div");
		contentHeader.className = "settings-content-header";

		const contentTitle = document.createElement("div");
		contentTitle.className = "settings-content-title";
		contentTitle.textContent = active;

		const closeBtn = document.createElement("button");
		closeBtn.className = "settings-dialog-close";
		closeBtn.setAttribute("aria-label", "Close settings");
		const closeIcEl = closeIcon();
		closeIcEl.style.cssText = "width: 14px; height: 14px;";
		closeBtn.appendChild(closeIcEl);
		closeBtn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			console.log("[Pocket Speechify] Settings dialog close clicked");
			saveSettings();
			unsubscribeHistory();
			dialog.remove();
		});

		contentHeader.appendChild(contentTitle);
		contentHeader.appendChild(closeBtn);
		contentPane.appendChild(contentHeader);

		const contentBody = document.createElement("div");
		contentBody.className = "settings-content-body";
		contentPane.appendChild(contentBody);

		function renderContent() {
			contentBody.replaceChildren();
			dialog.classList.toggle("settings-dialog-text-rules", active === "Text rules");
			if (active === "General") {
				const row = document.createElement("div");
				row.className = "settings-field-row";
				const labelRow = document.createElement("div");
				labelRow.className = "settings-field-label-row";
				const labelText = document.createElement("span");
				labelText.className = "settings-field-label";
				labelText.textContent = "Scale";
				const valueText = document.createElement("span");
				valueText.className = "settings-field-value";
				valueText.textContent = `${settings.scale.toFixed(1)}×`;
				labelRow.appendChild(labelText);
				labelRow.appendChild(valueText);
				const slider = document.createElement("input");
				slider.type = "range";
				slider.className = "settings-slider";
				slider.min = 0.5;
				slider.max = 3.0;
				slider.step = 0.1;
				slider.value = settings.scale;
				slider.addEventListener("input", (ev) => {
					ev.stopPropagation();
					console.log(
						`[Pocket Speechify] Scale slider triggered to ${ev.target.value}`,
					);
					settings.scale = parseFloat(ev.target.value);
					valueText.textContent = `${settings.scale.toFixed(1)}×`;
					pill.style.setProperty("--pill-scale", settings.scale);
				});
				row.appendChild(labelRow);
				row.appendChild(slider);
				contentBody.appendChild(row);
				renderLocalPdfSettings(contentBody);
			} else if (active === "Text rules") {
				if (!textRulesPane) {
					textRulesPane = document.createElement("div");
					renderTextRulesSettings(textRulesPane);
				}
				contentBody.appendChild(textRulesPane);
			} else if (active === "Debug") {
				const desc = document.createElement("p");
				desc.className = "settings-field-desc";
				desc.textContent =
					"Stops playback in all tabs and clears cached models, tokenizers, and voices. They’ll download again the next time you press Play.";
				const btn = document.createElement("button");
				btn.className = "settings-action-btn";
				btn.textContent = "Clear Cache";
				btn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					console.log("[Pocket Speechify] Clear Cache button clicked");
					// Cache lives in the extension origin (offscreen doc), not the page origin.
					// Route through the service worker → offscreen document.
					chrome.runtime.sendMessage({
						type: "tts-clear-cache",
						source: "content",
					});
					state.dispatch({
						modelCached: false,
						voiceCache: state.buildEmptyVoiceCache(),
						downloadProgress: null,
					});
					btn.textContent = "Cleared!";
					btn.disabled = true;
					setTimeout(() => {
						btn.textContent = "Clear Cache";
						btn.disabled = false;
					}, 2000);
				});
				contentBody.appendChild(desc);
				contentBody.appendChild(btn);
				const reloadDesc = document.createElement("p");
				reloadDesc.className = "settings-field-desc";
				reloadDesc.style.marginTop = "24px";
				reloadDesc.textContent = "Reloads the extension from disk, stops playback, then refreshes this page automatically. Unsaved page edits may be lost. Does not rebuild source files or clear cached assets. Other pages are not refreshed. Shortcut: ⌘-click Settings.";
				const reloadBtn = document.createElement("button");
				reloadBtn.className = "settings-action-btn";
				reloadBtn.textContent = "Reload Extension";
				reloadBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					console.log("[Pocket Speechify] Reload Extension button clicked");
					void reloadExtension();
				});
				contentBody.appendChild(reloadDesc);
				contentBody.appendChild(reloadBtn);
			} else if (active === "History") {
				renderHistoryPanel();
			}
		}

		function renderHistoryPanel() {
			const { ttsHistory } = state.get();
			const description = document.createElement("p");
			description.className = "settings-field-desc";
			description.textContent = "Text sent to the speech engine after text rules and playback start position are applied. One entry per submitted paragraph.";
			contentBody.appendChild(description);
			// Header row: count + clear button
			const headerRow = document.createElement("div");
			headerRow.style.cssText =
				"display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;";

			const countLabel = document.createElement("span");
			countLabel.className = "settings-field-label";
			const entryCount = ttsHistory.length;
			countLabel.textContent =
				entryCount === 0
					? "No entries yet"
					: `${entryCount} ${entryCount === 1 ? "entry" : "entries"}`;

			const clearBtn = document.createElement("button");
			clearBtn.className = "settings-action-btn";
			clearBtn.textContent = "Clear History";
			clearBtn.disabled = entryCount === 0;
			clearBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				console.log("[Pocket Speechify] Clear History button clicked");
				state.dispatch({ ttsHistory: [] });
			});

			headerRow.appendChild(countLabel);
			headerRow.appendChild(clearBtn);
			contentBody.appendChild(headerRow);

			if (entryCount === 0) return;

			// Scrollable table wrapper
			const wrapper = document.createElement("div");
			wrapper.style.cssText = "max-height: 320px; overflow-y: auto;";

			const table = document.createElement("table");
			table.style.cssText = "width: 100%; border-collapse: collapse;";

			// Header
			const thead = document.createElement("thead");
			const headerTr = document.createElement("tr");
			headerTr.style.cssText = "border-bottom: 1px solid #2e2e2e;";
			const thNum = document.createElement("th");
			thNum.textContent = "#";
			thNum.style.cssText =
				"text-align: left; padding: 4px 8px 4px 0; color: #9f9f9f; font-size: 11px; font-weight: 500; width: 28px;";
			const thText = document.createElement("th");
			thText.textContent = "Text";
			thText.style.cssText =
				"text-align: left; padding: 4px 8px; color: #9f9f9f; font-size: 11px; font-weight: 500;";
			headerTr.appendChild(thNum);
			headerTr.appendChild(thText);
			thead.appendChild(headerTr);
			table.appendChild(thead);

			// Body
			const tbody = document.createElement("tbody");
			ttsHistory.forEach((entry, i) => {
				const tr = document.createElement("tr");
				tr.style.cssText = `border-bottom: 1px solid #1e1e1e;${i % 2 === 1 ? " background: #242424;" : ""}`;
				const tdNum = document.createElement("td");
				tdNum.textContent = i + 1;
				tdNum.style.cssText =
					"padding: 5px 0 5px 0; color: #9f9f9f; font-size: 11px; width: 28px;";
				const tdText = document.createElement("td");
				tdText.textContent = entry.text;
				tdText.style.cssText =
					"padding: 5px 8px; color: #ffffff; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere;";
				tr.appendChild(tdNum);
				tr.appendChild(tdText);
				tbody.appendChild(tr);
			});
			table.appendChild(tbody);
			wrapper.appendChild(table);
			contentBody.appendChild(wrapper);
		}

		function renderNav() {
			nav.replaceChildren();
			sections.forEach(({ key, icon }) => {
				const item = document.createElement("button");
				item.className =
					"settings-nav-item" + (key === active ? " active" : "");
				const iconEl = icon();
				iconEl.classList.add("settings-nav-icon");
				item.appendChild(iconEl);
				const label = document.createElement("span");
				label.textContent = key;
				item.appendChild(label);
				item.addEventListener("click", (ev) => {
					ev.stopPropagation();
					console.log(`[Pocket Speechify] Settings section ${key} clicked`);
					active = key;
					contentTitle.textContent = key;
					renderNav();
					renderContent();
				});
				nav.appendChild(item);
			});
		}

		renderNav();
		renderContent();
		dialog.appendChild(nav);
		dialog.appendChild(contentPane);
		dialog.addEventListener("click", (ev) => {
			ev.stopPropagation();
			console.log("[Pocket Speechify] Settings dialog clicked");
		});
		// Append to shadow root (not pill) — avoids pill's scale(1.5) transform
		shadow.appendChild(dialog);
		unsubscribeHistory = state.subscribe((current, prev) => {
			if (active !== "History" || current.ttsHistory === prev.ttsHistory) return;
			console.log("[Pocket Speechify] History update triggered");
			const scrollTop = contentBody.querySelector("table")?.parentElement.scrollTop ?? 0;
			renderContent();
			const wrapper = contentBody.querySelector("table")?.parentElement;
			if (wrapper) wrapper.scrollTop = scrollTop;
		});
	});
	pillBottom.appendChild(settingsBtn);
	pillBottom.appendChild(aboutBtn);

	// Turn Off button (20x20)
	const turnOffBtn = document.createElement("button");
	turnOffBtn.className = "btn btn-20 btn-turnoff";
	turnOffBtn.setAttribute("aria-label", "Turn Off");
	const turnOffIc = turnOffIcon();
	turnOffIc.style.width = "12px";
	turnOffIc.style.height = "12px";
	turnOffBtn.appendChild(turnOffIc);
	turnOffBtn.addEventListener("click", (e) => {
		e.stopPropagation();
		console.log("[Pocket Speechify] Turn off button clicked");
		actions.stop();
		state.dispatch({ pillUserHidden: true });
		const container = shadow.querySelector(".pill-container");
		if (container) container.style.display = "none";
		options.onVisibilityChange?.(false);
	});
	pillBottom.appendChild(turnOffBtn);

	pill.appendChild(pillBottom);

	// --- Hover events on pill container ---
	pill.addEventListener("mouseenter", () => {
		console.log("[Pocket Speechify] Pill hover triggered");
		pill.classList.add("expanded");
	});

	pill.addEventListener("mouseleave", () => {
		console.log("[Pocket Speechify] Pill unhover triggered");
		pill.classList.remove("expanded");
	});

	// --- Subscribe to state changes ---
	state.subscribe((current, prev) => {
		// Update duration display (remaining time; the full duration when idle)
		if (current.progress !== prev.progress) {
			const dur = formatDuration(current.progress.remainingSec);
			minsSpan.textContent = dur.mins;
			secsSpan.textContent = dur.secs;
		}

		// Update idle play availability when dynamic content sources find content.
		if (current.hasPlayableContent !== prev.hasPlayableContent) {
			hasContent = current.hasPlayableContent;
			if (current.playback === "idle" && !current.downloadProgress) {
				toggleSlot.replaceChildren(renderIdlePlayButton(hasContent, actions));
				skipButtons.style.display = "none";
			}
		}

		// Update voice avatar and language badge when voice or language changes
		if (
			current.voiceId !== prev.voiceId ||
			current.selectedModelId !== prev.selectedModelId
		) {
			renderVoiceButton(current.voiceId, current.selectedModelId);
		}

		// Show download progress as circular ring around play button
		if (current.downloadProgress !== prev.downloadProgress) {
			if (current.downloadProgress && current.downloadProgress.percent >= 0) {
				toggleSlot.replaceChildren(
					renderDownloadButton(current.downloadProgress.percent),
				);
				skipButtons.style.display = "none";
			} else if (!current.downloadProgress) {
				// Download done — restore correct play state
				if (current.playback === "idle") {
					toggleSlot.replaceChildren(renderIdlePlayButton(hasContent, actions));
					skipButtons.style.display = "none";
				} else {
					toggleSlot.replaceChildren(
						renderToggleButton(current.playback, current.progress.percent, actions),
					);
					skipButtons.style.display = "";
				}
			}
		}

		// Update speed text
		if (current.speed !== prev.speed) {
			speedText.textContent = `${current.speed}x`;
		}

		if (current.volume !== prev.volume || current.panelOpen !== prev.panelOpen) {
			syncVolumeButton(current);
		}

		const { percent } = current.progress;

		if (current.playback !== prev.playback) {
			// Playback state changed — rebuild only the toggle slot
			if (current.playback === "idle") {
				toggleSlot.replaceChildren(renderIdlePlayButton(hasContent, actions));
				skipButtons.style.display = "none";
			} else {
				toggleSlot.replaceChildren(
					renderToggleButton(current.playback, percent, actions),
				);
				skipButtons.style.display = "";
			}
		} else if (
			(current.playback === "playing" || current.playback === "paused") &&
			current.progress !== prev.progress
		) {
			// Progress changed — update only the arc's stroke-dashoffset, no new elements
			const ring = toggleSlot.querySelector(".progress-ring");
			if (ring) {
				const arc = ring.querySelector("svg path:last-of-type");
				if (arc) {
					const circumference = 2 * Math.PI * 46;
					const offset = circumference - (percent / 100) * circumference;
					arc.setAttribute("stroke-dashoffset", offset);
				}
			}
		}
	});

	// --- Append to shadow root ---
	shadow.appendChild(pill);

	// --- Trackpad pinch zoom (visual viewport) ---
	// Browser zoom (Cmd/Ctrl +/-) resizes the layout viewport, so fixed elements
	// follow it for free. A trackpad pinch only changes the visual viewport: no
	// window resize fires and the pill would stay behind at its layout viewport
	// coordinates. window.visualViewport reports those changes via resize/scroll.
	const PILL_EDGE_MARGIN_PX = 18; // matches .pill-container { right: 18px }

	function repositionPillForVisualViewport() {
		const vv = window.visualViewport;
		if (!vv) return;

		// Not zoomed or panned — let the stylesheet position the pill.
		if (vv.scale === 1 && vv.offsetLeft === 0 && vv.offsetTop === 0) {
			pill.style.right = "";
			pill.style.top = "";
			return;
		}

		// `right` is measured from the layout viewport edge, so shift it by the
		// visual viewport offset. Pinch zoom magnifies layout pixels, hence the
		// margin is divided by the scale to keep a constant on-screen gap.
		const layoutWidth = document.documentElement.clientWidth;
		pill.style.right = `${
			layoutWidth - vv.offsetLeft - vv.width + PILL_EDGE_MARGIN_PX / vv.scale
		}px`;

		// Center the pill in the visible area; a hidden pill keeps the CSS top.
		const pillHeight = pill.getBoundingClientRect().height;
		pill.style.top = pillHeight
			? `${vv.offsetTop + vv.height / 2 - pillHeight / 2}px`
			: "";
	}

	if (window.visualViewport) {
		window.visualViewport.addEventListener("resize", () => {
			console.log(
				`[Pocket Speechify] Visual viewport zoom triggered (scale ${window.visualViewport.scale})`,
			);
			repositionPillForVisualViewport();
		});
		window.visualViewport.addEventListener("scroll", repositionPillForVisualViewport, {
			passive: true,
		});
	}
	repositionPillForVisualViewport();
}
