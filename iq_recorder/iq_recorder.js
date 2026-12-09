/*
 * IQ Recorder for OpenWebRX+
 * Records the existing HD stereo WebSocket payload while the receiver is in IQ mode.
 */
(() => {
    "use strict";

    const ID = "iq_recorder";
    const plugin = Plugins[ID];
    const formatsUrl = new URL("iq_formats.js", document.currentScript.src).href;
    const FRAME_BYTES = 4;
    const CAPTURE_LIMIT = 128 * 1024 * 1024;
    const CHUNK_BYTES = 256 * 1024;
    const SETTLE_MS = 350;
    const NO_DATA_MS = 6000;

    let panel, button, controls;
    let visible = false;
    let loading = false;
    let panelEpoch = 0;
    let refreshTimer = null;
    let formats = null;
    let resumeMode = null;
    let capture = null;
    let last = null;
    const links = new Map();

    function receiver() {
        const engine = globalThis.audioEngine;
        const demodulator = globalThis.UI?.getDemodulator?.();
        const socket = globalThis.ws;
        const sampleRate = engine?.getHdOutputRate?.();
        const frequency = globalThis.UI?.getFrequency?.();
        const profile = globalThis.currentprofile;
        const profileCenter = globalThis.center_freq;
        const profileWidth = globalThis.bandwidth;
        const recordButton = document.querySelector(".openwebrx-record-button");
        return {
            engine, demodulator, socket, sampleRate, frequency, profileCenter, profileWidth,
            profileKey: `${profile?.sdr_id ?? ""}|${profile?.profile_id ?? ""}`,
            mode: demodulator?.get_modulation?.(),
            compression: engine?.compression,
            recordingAllowed: recordButton?.style.display !== "none",
        };
    }

    function ready(state) {
        return state.socket?.readyState === WebSocket.OPEN
            && state.demodulator && state.engine && Number.isInteger(state.sampleRate)
            && state.sampleRate >= 8000 && state.sampleRate <= 192000
            && Number.isFinite(state.frequency) && state.frequency >= 0
            && Number.isFinite(state.profileCenter) && Number.isFinite(state.profileWidth)
            && state.profileWidth > 0;
    }

    function isIq(state) {
        return state.mode === "iq" && !state.demodulator?.get_secondary_demod?.();
    }

    function sameTuning(a, b) {
        return a.socket === b.socket && a.profileKey === b.profileKey
            && a.profileCenter === b.profileCenter && a.profileWidth === b.profileWidth
            && Math.round(a.frequency) === Math.round(b.frequency);
    }

    function sameStream(a, b) {
        return sameTuning(a, b) && a.demodulator === b.demodulator
            && a.engine === b.engine && a.sampleRate === b.sampleRate
            && a.compression === b.compression && isIq(b);
    }

    function setStatus(message) {
        controls.status.textContent = message;
    }

    function setDownloadButtons(enabled) {
        controls.wav.disabled = !enabled;
        controls.sigmfData.disabled = !enabled;
        controls.sigmfMeta.disabled = !enabled;
        controls.downloads.hidden = !enabled;
    }

    function showInfo(recording, state = receiver()) {
        const frequency = recording?.frequency ?? state.frequency;
        const rate = recording?.sampleRate ?? state.sampleRate;
        const compression = recording?.compression ?? state.compression;
        controls.frequency.textContent = Number.isFinite(frequency)
            ? `${(frequency / 1e6).toFixed(6)} MHz` : "—";
        controls.rate.textContent = Number.isFinite(rate) && rate > 0
            ? `${(rate / 1000).toFixed(3).replace(/\.?0+$/, "")} kS/s` : "—";
        controls.encoding.textContent = compression === "adpcm" ? "ADPCM (lossy source)"
            : compression === "none" ? "PCM 16-bit" : "—";
        if (!recording) {
            controls.progress.textContent = "00:00 · 0 MB";
            return;
        }
        const totalSeconds = recording.byteLength / (recording.sampleRate * FRAME_BYTES);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = Math.floor(totalSeconds % 60);
        controls.progress.textContent = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
            + ` · ${(recording.byteLength / 1e6).toFixed(2)} MB`
            + ` · ±${recording.halfWidth / 1000} kHz`;
    }

    function showControls(state = receiver()) {
        const available = !loading && !capture && ready(state) && state.recordingAllowed;
        const iq = isIq(state);
        controls.start.disabled = !available || !iq;
        controls.stop.disabled = !capture;
        controls.enter.disabled = !available || iq;
        controls.enter.hidden = !!capture || iq;
        controls.width.disabled = loading || !!capture;
        button.classList.toggle("iq-recorder-active", !!capture);
    }

    function clearLinks() {
        for (const url of links.values()) URL.revokeObjectURL(url);
        links.clear();
    }

    function captureName(recording) {
        const stamp = recording.startedAt.toISOString().replaceAll(/[-:.]/g, "");
        const kilohertz = (recording.frequency / 1000).toFixed(3).replace(/\.?0+$/, "");
        // The conventional trailing kHz token is read by many SDR file players.
        return `IQ_${stamp}_${kilohertz}kHz`;
    }

    function download(kind) {
        if (!last) return;
        try {
            if (!links.has(kind)) {
                let blob;
                if (kind === "wav") {
                    blob = new Blob([formats.wavHeader(last), ...last.chunks], { type: "audio/wav" });
                } else if (kind === "sigmf-data") {
                    blob = new Blob(last.chunks, { type: "application/octet-stream" });
                } else {
                    blob = new Blob([JSON.stringify(formats.sigmfMetadata(last), null, 2) + "\n"],
                        { type: "application/json" });
                }
                links.set(kind, URL.createObjectURL(blob));
            }
            const anchor = document.createElement("a");
            anchor.href = links.get(kind);
            anchor.download = `${last.name}.${kind}`;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
        } catch (error) {
            console.error("IQ Recorder:", error);
            setStatus("The download could not be prepared.");
        }
    }

    function enterIq() {
        const before = receiver();
        if (!ready(before) || !before.recordingAllowed) return;
        try {
            if (typeof globalThis.Modes?.findByModulation === "function" && !globalThis.Modes.findByModulation("iq")) {
                setStatus("IQ mode is unavailable on this receiver.");
                return;
            }
            const original = {
                name: globalThis.UI.getModulation(),
                underlying: globalThis.UI.getUnderlying?.() || undefined,
            };
            globalThis.UI.setModulation("iq");
            // Switching out of CW changes the displayed pitch offset.
            globalThis.UI.setFrequency(before.frequency, false);
            const after = receiver();
            if (!isIq(after)) {
                setStatus("Could not switch this receiver to IQ mode.");
                return;
            }
            resumeMode = { ...original, state: after };
            showControls(after);
            showInfo(last, after);
            setStatus("IQ mode ready. Click Start to record.");
        } catch (error) {
            console.error("IQ Recorder:", error);
            setStatus("Could not switch this receiver to IQ mode.");
        }
    }

    function restoreMode(state) {
        if (!resumeMode || !sameTuning(resumeMode.state, state)
            || resumeMode.state.demodulator !== state.demodulator || !isIq(state)) return;
        const { name, underlying } = resumeMode;
        resumeMode = null;
        if (name && name !== "iq") {
            globalThis.UI.setModulation(name, underlying);
            globalThis.UI.setFrequency(state.frequency, false);
        }
    }

    function choosePassband(state) {
        const requestedHz = Number(controls.width.value) * 1000;
        if (!Number.isFinite(requestedHz) || requestedHz < 2000) {
            throw new Error("Enter a bandwidth of at least 2 kHz.");
        }
        if (state.profileWidth < state.sampleRate) {
            throw new Error("This SDR profile samples too slowly for the IQ stream.");
        }
        const fromCenter = Math.abs(state.frequency - state.profileCenter);
        const profileMargin = state.profileWidth / 2 - fromCenter;
        // Allow margin in both the selector and the HD stream for filter roll-off.
        const maximumHalf = Math.floor(Math.min(0.45 * state.sampleRate, 21600, profileMargin - 500) / 100) * 100;
        if (maximumHalf < 1000) {
            throw new Error("Tune farther from the edge of the SDR profile.");
        }
        return Math.min(Math.round(requestedHz / 2), maximumHalf);
    }

    function filterMatches(state, halfWidth) {
        const bandpass = state.demodulator.getBandpass();
        return bandpass.low_cut === -halfWidth && bandpass.high_cut === halfWidth;
    }

    function finish(reason, restore = true) {
        const finished = capture;
        if (!finished) return;
        capture = null;
        finished.socket.removeEventListener("message", finished.message);
        finished.socket.removeEventListener("close", finished.disconnected);
        finished.socket.removeEventListener("error", finished.disconnected);

        const state = receiver();
        if (restore && ready(state) && state.socket === finished.socket && state.demodulator === finished.demodulator
            && isIq(state)) {
            try {
                if (filterMatches(state, finished.halfWidth)) {
                    state.demodulator.setBandpass(finished.previousPassband);
                }
                restoreMode(state);
            } catch (error) {
                console.warn("IQ Recorder could not restore the receiver:", error);
            }
        }
        resumeMode = null;

        if (finished.byteLength > 0) {
            clearLinks();
            if (finished.chunkOffset) {
                finished.chunks.push(finished.chunk.subarray(0, finished.chunkOffset));
            }
            const { byteLength, sampleRate, frequency, halfWidth, startedAt, compression, chunks } = finished;
            last = { byteLength, sampleRate, frequency, halfWidth, startedAt, compression, chunks };
            last.name = captureName(last);
        }
        setDownloadButtons(!!last);
        showControls();
        showInfo(last);
        setStatus(finished.byteLength > 0 ? reason : `${reason} No IQ samples retained.`);
    }

    function checkCapture(recording) {
        if (capture !== recording) return false;
        const state = receiver();
        if (!ready(state) || !state.recordingAllowed || !sameStream(recording, state)
            || !filterMatches(state, recording.halfWidth)) {
            finish("Stopped: receiver settings changed.");
            return false;
        }
        if (performance.now() - recording.lastFrameAt > NO_DATA_MS) {
            finish("Stopped: no IQ data received.");
            return false;
        }
        return true;
    }

    function receiveIq(recording, event) {
        const data = event.data;
        if (!(data instanceof ArrayBuffer) || data.byteLength <= 1 || new Uint8Array(data, 0, 1)[0] !== 6) return;
        if (!checkCapture(recording)) return;

        try {
            const now = performance.now();
            const payload = new Uint8Array(data, 1);
            let pcm;
            if (recording.decoder) {
                pcm = recording.decoder.decode(payload);
            } else {
                if (payload.byteLength % FRAME_BYTES !== 0) {
                    throw new Error("An IQ packet does not contain whole I/Q samples.");
                }
                pcm = payload;
            }

            // The server does not acknowledge filter changes. Skip queued data
            // and let the existing selector settle before keeping any samples.
            if (now < recording.readyAfter) {
                recording.lastFrameAt = now;
                return;
            }
            const available = Math.min(pcm.byteLength, CAPTURE_LIMIT - recording.byteLength);
            if (available === 0) return;
            recording.lastFrameAt = now;
            if (!recording.startedAt) {
                recording.startedAt = new Date();
                setStatus("Recording IQ");
            }
            let offset = 0;
            while (offset < available) {
                if (!recording.chunk || recording.chunkOffset === CHUNK_BYTES) {
                    if (recording.chunk) recording.chunks.push(recording.chunk);
                    recording.chunk = new Uint8Array(CHUNK_BYTES);
                    recording.chunkOffset = 0;
                }
                const count = Math.min(available - offset, CHUNK_BYTES - recording.chunkOffset);
                recording.chunk.set(pcm.subarray(offset, offset + count), recording.chunkOffset);
                recording.chunkOffset += count;
                offset += count;
            }
            recording.byteLength += available;
            if (recording.byteLength === CAPTURE_LIMIT) finish("Memory limit reached. Capture ready.");
        } catch (error) {
            console.warn("IQ Recorder:", error);
            finish(`Stopped: ${error.message}`);
        }
    }

    async function start() {
        if (capture || loading) return;
        const epoch = panelEpoch;
        loading = true;
        showControls();
        setStatus("Preparing recorder…");
        let applied = null;
        try {
            formats ??= await import(formatsUrl);
            if (!visible || epoch !== panelEpoch) return;

            const state = receiver();
            if (!ready(state) || !isIq(state)) throw new Error("Select IQ mode before recording.");
            if (!state.recordingAllowed) throw new Error("Recording is disabled on this receiver.");
            if (!["none", "adpcm"].includes(state.compression)) {
                throw new Error("This IQ stream encoding is unsupported.");
            }
            const halfWidth = choosePassband(state);
            const previousPassband = state.demodulator.getBandpass();
            applied = { state, previousPassband };
            state.demodulator.setBandpass({ low_cut: -halfWidth, high_cut: halfWidth });
            const now = performance.now();
            const recording = {
                ...state,
                frequency: Math.round(state.frequency),
                previousPassband, halfWidth,
                readyAfter: now + SETTLE_MS,
                lastFrameAt: now,
                startedAt: null,
                chunks: [],
                chunk: null,
                chunkOffset: 0,
                byteLength: 0,
                decoder: state.compression === "adpcm" ? new formats.StereoAdpcmDecoder() : null,
            };
            recording.message = event => receiveIq(recording, event);
            recording.disconnected = () => finish("Stopped: receiver disconnected.", false);
            capture = recording;
            recording.socket.addEventListener("message", recording.message);
            recording.socket.addEventListener("close", recording.disconnected);
            recording.socket.addEventListener("error", recording.disconnected);
            clearLinks();
            last = null;
            setDownloadButtons(false);
            showInfo(recording);
            setStatus("Waiting for IQ samples…");
        } catch (error) {
            if (capture) finish("Could not start IQ capture.");
            else if (applied && sameStream(applied.state, receiver())) {
                try {
                    applied.state.demodulator.setBandpass(applied.previousPassband);
                } catch (restoreError) {
                    console.warn("IQ Recorder could not restore the bandpass:", restoreError);
                }
            }
            console.warn("IQ Recorder:", error);
            setStatus(error.message || "Could not start IQ capture.");
        } finally {
            loading = false;
            showControls();
        }
    }

    function positionWindow() {
        const parent = panel.parentElement.getBoundingClientRect();
        const anchor = button.getBoundingClientRect();
        const left = panel.style.left ? panel.offsetLeft : anchor.left - parent.left - panel.offsetWidth - 8;
        const top = panel.style.top ? panel.offsetTop : anchor.top - parent.top;
        const maxX = Math.max(0, Math.min(parent.right, window.innerWidth) - parent.left - panel.offsetWidth);
        const maxY = Math.max(0, Math.min(parent.bottom, window.innerHeight) - parent.top - panel.offsetHeight);
        panel.style.left = `${Math.max(0, Math.min(left, maxX))}px`;
        panel.style.top = `${Math.max(0, Math.min(top, maxY))}px`;
    }

    function close() {
        if (capture) finish("Capture ready.");
        else if (resumeMode) {
            try {
                restoreMode(receiver());
            } catch (error) {
                console.warn("IQ Recorder could not restore the receiver:", error);
            }
        }
        resumeMode = null;
        panelEpoch++;
        visible = false;
        clearInterval(refreshTimer);
        refreshTimer = null;
        Plugins.toggleWindow(ID, false);
        button.setAttribute("aria-expanded", "false");
        button.focus({ preventScroll: true });
    }

    function toggle() {
        if (visible) {
            close();
            return;
        }
        visible = true;
        Plugins.toggleWindow(ID, true);
        button.setAttribute("aria-expanded", "true");
        const state = receiver();
        showControls(state);
        showInfo(last, state);
        if (!last) setStatus(isIq(state) ? "IQ mode ready. Click Start to record." : "Select IQ mode to record.");
        if (!state.recordingAllowed) setStatus("Recording is disabled on this receiver.");
        positionWindow();
        refreshTimer = setInterval(() => {
            if (capture) {
                if (checkCapture(capture)) showInfo(capture);
            } else {
                const current = receiver();
                showControls(current);
                showInfo(last, current);
            }
        }, 250);
    }

    function enableKeyboard(element) {
        element.tabIndex = 0;
        element.setAttribute("role", "button");
        element.addEventListener("keydown", event => {
            if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                element.click();
            }
        });
    }

    const layout = `
        <div class="iq-recorder-details">
            <span data-iq-frequency>—</span>
            <span data-iq-rate>—</span>
        </div>
        <div class="iq-recorder-settings">
            <label for="iq-recorder-width">Bandwidth <small>(kHz)</small></label>
            <input id="iq-recorder-width" data-iq-width type="number" min="2" max="43.2" step="any" value="40">
        </div>
        <div class="iq-recorder-details">
            <span data-iq-encoding>—</span>
            <span data-iq-progress>00:00 · 0 MB</span>
        </div>
        <div class="iq-recorder-actions">
            <button type="button" class="openwebrx-button" data-iq-enter>Switch to IQ</button>
            <button type="button" class="openwebrx-button" data-iq-start disabled>Start</button>
            <button type="button" class="openwebrx-button" data-iq-stop disabled>Stop</button>
        </div>
        <div data-iq-status role="status">Select IQ mode to record.</div>
        <div class="iq-recorder-actions" data-iq-downloads hidden>
            <button type="button" class="openwebrx-button" data-iq-wav disabled>Download WAV</button>
            <button type="button" class="openwebrx-button" data-iq-sigmf-data disabled>SigMF data</button>
            <button type="button" class="openwebrx-button" data-iq-sigmf-meta disabled>SigMF metadata</button>
        </div>`;

    plugin._version = 1.0;
    plugin.init = function () {
        if (panel) return true;
        if (typeof Plugins.addButton !== "function" || typeof Plugins.addWindow !== "function"
            || typeof Plugins.toggleWindow !== "function" || !document.getElementById("openwebrx-panel-plugins")) {
            console.warn("IQ Recorder requires the OpenWebRX+ native plugin UI.");
            return false;
        }

        panel = Plugins.addWindow(ID, "IQ Recorder", layout);
        if (!panel) return false;
        button = Plugins.addButton(ID, "IQ REC", toggle);
        enableKeyboard(button);
        button.title = "Record IQ samples";
        button.setAttribute("aria-controls", panel.id);
        button.setAttribute("aria-expanded", "false");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-label", "IQ Recorder");

        controls = {};
        for (const field of ["frequency", "rate", "width", "encoding", "progress", "enter", "start",
            "stop", "status", "downloads", "wav", "sigmf-data", "sigmf-meta"]) {
            const key = field.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
            controls[key] = panel.querySelector(`[data-iq-${field}]`);
        }
        const closeButton = panel.querySelector(".openwebrx-plugin-close");
        closeButton.setAttribute("aria-label", "Close IQ Recorder");
        enableKeyboard(closeButton);
        closeButton.addEventListener("click", close);
        closeButton.addEventListener("touchend", close);
        controls.enter.addEventListener("click", enterIq);
        controls.start.addEventListener("click", start);
        controls.stop.addEventListener("click", () => finish("Capture ready."));
        controls.wav.addEventListener("click", () => download("wav"));
        controls.sigmfData.addEventListener("click", () => download("sigmf-data"));
        controls.sigmfMeta.addEventListener("click", () => download("sigmf-meta"));

        panel.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Escape") close();
        });
        window.addEventListener("resize", () => {
            if (visible) positionWindow();
        });
        window.addEventListener("pagehide", () => {
            if (capture) finish("Page closed.", false);
            clearLinks();
        });
        return true;
    };
})();
