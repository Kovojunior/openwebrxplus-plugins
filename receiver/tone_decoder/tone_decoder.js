/*
 * OpenWebRX+ Tone Decoder (CTCSS and DCS)
 * Inspired by TOLYANDR's CTCSS Decoder Plugin.
 * Uses the native OpenWebRX+ plugin button and window API.
 */
(() => {
    "use strict";

    const ID = "tone_decoder";
    const scriptUrl = document.currentScript.src;
    const plugin = Plugins[ID];
    const LAST_CTCSS = "tone_decoder_last_tone";
    const LAST_DCS = "tone_decoder_last_dcs";
    const ANALYSER_SIZE = 32768;
    const POLL_MS = 120;

    let button;
    let panel;
    let controls;
    let visible = false;
    let active = false;
    let timer = null;
    let tap = null;
    let detectorModule = null;
    let runId = 0;
    let tunedTo = null;
    let lastCtcss = loadLast(LAST_CTCSS, /^\d{2,3}\.\d$/);
    let lastDcs = loadLast(LAST_DCS, /^D[0-7]{3}[NI]( \/ D[0-7]{3}[NI])*$/);

    function loadLast(key, format) {
        try {
            const value = localStorage.getItem(key);
            return value && format.test(value) ? value : null;
        } catch {
            return null;
        }
    }

    function saveLast(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch {
            // Detection also works with browser storage disabled.
        }
    }

    const tracks = { ctcss: makeTrack(), dcs: makeTrack() };

    function makeTrack() {
        return { candidate: null, confirmed: null, hits: 0, misses: 0 };
    }

    function confirm(track, result, hitsNeeded) {
        if (result === null) {
            track.hits = 0;
            track.candidate = null;
            if (++track.misses >= 2) track.confirmed = null;
            return;
        }
        track.misses = 0;
        if (result !== track.candidate) {
            track.candidate = result;
            track.hits = 0;
        }
        if (track.confirmed !== result) track.confirmed = null;
        if (++track.hits >= hitsNeeded) track.confirmed = result;
    }

    function setText(element, value) {
        if (element.textContent !== value) element.textContent = value;
    }

    function updateRow(kind, value, searching, liveValue = null) {
        const row = controls[kind];
        setText(row.value, value || liveValue || "—");
        setText(row.state, value ? "LOCK" : liveValue ? "LIVE" : searching ? "Searching" : "—");
        row.element.classList.toggle("tone-locked", Boolean(value));
    }

    function render(message, searching = false, liveCtcss = null) {
        const ctcss = tracks.ctcss.confirmed;
        const dcs = tracks.dcs.confirmed;
        setText(controls.status, message);
        setText(controls.start, active ? "Stop" : "Start");
        button.classList.toggle("tone-running", active);
        updateRow("ctcss", ctcss ? `${ctcss.toFixed(1)} Hz` : null, searching,
            liveCtcss === null ? null : `${liveCtcss.toFixed(1)} Hz`);
        updateRow("dcs", dcs, searching);
        setText(controls.lastCtcss, lastCtcss ? `${lastCtcss} Hz` : "—");
        setText(controls.lastDcs, lastDcs || "—");
    }

    function clearTracks() {
        tracks.ctcss = makeTrack();
        tracks.dcs = makeTrack();
    }

    function removeTap() {
        if (!tap) return;
        // Disconnect only our analysis inputs, preserving the playback path.
        for (const branch of [tap.ctcss, tap.dcs]) {
            try {
                tap.source.disconnect(branch.highpass);
            } catch (error) {
                if (error.name !== "InvalidAccessError") console.warn("Tone decoder:", error);
            }
            branch.highpass.disconnect();
            branch.lowpass.disconnect();
        }
        tap = null;
    }

    function stop(message = "Stopped") {
        runId++;
        active = false;
        if (timer !== null) clearInterval(timer);
        timer = null;
        removeTap();
        clearTracks();
        render(message);
    }

    function getAudioEngine() {
        return typeof audioEngine !== "undefined" ? audioEngine : null;
    }

    function getTuning() {
        const ui = globalThis.UI;
        const mode = ui?.getDemodulator?.()?.get_modulation?.();
        const frequency = ui?.getFrequency?.();
        const profile = document.getElementById("openwebrx-sdr-profiles-listbox")?.value;
        return { mode, key: `${mode}|${frequency}|${profile}` };
    }

    function createBranch(source, lowCut, highCut) {
        const context = source.context;
        const highpass = context.createBiquadFilter();
        highpass.type = "highpass";
        highpass.frequency.value = lowCut;
        highpass.Q.value = 0.707;
        const lowpass = context.createBiquadFilter();
        lowpass.type = "lowpass";
        lowpass.frequency.value = highCut;
        lowpass.Q.value = 0.707;
        const analyser = context.createAnalyser();
        analyser.fftSize = ANALYSER_SIZE;
        // A 96 kHz context needs more than one analyser window so it has
        // enough history to confirm DCS repetitions and separate close tones.
        const samples = new Float32Array(Math.max(ANALYSER_SIZE, Math.ceil(context.sampleRate * 0.6)));
        const recent = samples.length === ANALYSER_SIZE ? samples : new Float32Array(ANALYSER_SIZE);

        // This AnalyserNode has no audio output connection. Playback stays
        // on the source's original connection to the receiver volume control.
        highpass.connect(lowpass);
        lowpass.connect(analyser);
        return { source, highpass, lowpass, analyser, samples, recent,
            filled: 0, lastSample: Math.round(context.currentTime * context.sampleRate) };
    }

    function createTap(source, nfmRate) {
        const ctcss = createBranch(source, detectorModule.CTCSS_HIGHPASS_HZ,
            detectorModule.CTCSS_LOWPASS_HZ);
        const dcs = createBranch(source, 1.8, detectorModule.LOWPASS_HZ);
        const detector = new detectorModule.ToneDetector(source.context.sampleRate, dcs.samples.length, nfmRate);
        tap = { source, ctcss, dcs, detector };
        source.connect(ctcss.highpass);
        source.connect(dcs.highpass);
    }

    function readAudio(branch) {
        const rate = branch.source.context.sampleRate;
        const end = Math.round(branch.source.context.currentTime * rate);
        const newCount = end - branch.lastSample;
        if (newCount <= 0) return false;
        branch.lastSample = end;
        branch.analyser.getFloatTimeDomainData(branch.recent);
        if (branch.samples === branch.recent) {
            branch.filled = Math.min(branch.samples.length, branch.filled + newCount);
            return branch.filled === branch.samples.length;
        }
        const count = Math.min(newCount, branch.recent.length, branch.samples.length);
        if (newCount > branch.recent.length) branch.filled = 0;
        branch.samples.copyWithin(0, count);
        branch.samples.set(branch.recent.subarray(branch.recent.length - count), branch.samples.length - count);
        branch.filled = Math.min(branch.samples.length, branch.filled + count);
        return branch.filled === branch.samples.length;
    }

    function resetInput(tuningKey) {
        removeTap();
        clearTracks();
        tunedTo = tuningKey;
    }

    function poll() {
        const tuning = getTuning();
        if (tuning.key !== tunedTo) resetInput(tuning.key);
        if (!tuning.mode) {
            render("Waiting for receiver");
            return;
        }
        if (tuning.mode !== "nfm" && tuning.mode !== "wfm") {
            render("Select FM or WFM");
            return;
        }
        const engine = getAudioEngine();
        const source = engine?.audioNode;
        if (!source || engine.audioContext.state !== "running") {
            resetInput(tuning.key);
            render("Waiting for audio");
            return;
        }
        if (!tap || tap.source !== source) {
            resetInput(tuning.key);
            createTap(source, tuning.mode === "nfm" ? engine.getOutputRate?.() : null);
        }
        const dcs = readAudio(tap.dcs) ? tap.detector.analyzeDcs(tap.dcs.samples) : null;
        const ctcssReady = readAudio(tap.ctcss);
        confirm(tracks.dcs, dcs, 2);
        // DCS itself can have strong harmonics near a listed CTCSS frequency.
        const ctcss = ctcssReady && !dcs && !tracks.dcs.confirmed
            ? tap.detector.analyzeCtcss(tap.ctcss.samples) : null;
        if (dcs || tracks.dcs.confirmed) tracks.ctcss = makeTrack();
        else confirm(tracks.ctcss, ctcss?.lockable ? ctcss.tone : null, ctcss?.strong ? 3 : 7);

        if (tracks.ctcss.confirmed !== null) {
            const tone = tracks.ctcss.confirmed.toFixed(1);
            if (tone !== lastCtcss) {
                lastCtcss = tone;
                saveLast(LAST_CTCSS, tone);
            }
        }
        if (tracks.dcs.confirmed !== null && tracks.dcs.confirmed !== lastDcs) {
            lastDcs = tracks.dcs.confirmed;
            saveLast(LAST_DCS, lastDcs);
        }
        render("Listening", true, ctcss?.tone ?? null);
    }

    async function start() {
        const id = ++runId;
        active = true;
        render("Starting…");

        // A click can unblock the receiver's AudioContext on browsers that
        // require user activation. Leave OpenWebRX+'s playback controls intact.
        try {
            const context = getAudioEngine()?.audioContext;
            if (context?.state === "suspended") {
                context.resume().catch(() => {});
            }
            detectorModule ??= await import(new URL("tone_dsp.js", scriptUrl));
            if (!active || id !== runId) return;
            const update = () => {
                try {
                    poll();
                } catch (error) {
                    console.error("Tone decoder:", error);
                    stop("Audio analysis unavailable");
                }
            };
            timer = setInterval(update, POLL_MS);
            update();
        } catch (error) {
            if (!active || id !== runId) return;
            console.error("Tone decoder:", error);
            stop("Could not load decoder");
        }
    }

    function positionWindow() {
        const bounds = panel.parentElement.getBoundingClientRect();
        const anchor = button.getBoundingClientRect();
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        const left = panel.style.left ? panel.offsetLeft : anchor.left - bounds.left - width - 8;
        const top = panel.style.top ? panel.offsetTop : anchor.top - bounds.top;
        const limitX = Math.max(0, Math.min(bounds.right, window.innerWidth) - bounds.left - width - 6);
        const limitY = Math.max(0, Math.min(bounds.bottom, window.innerHeight) - bounds.top - height - 6);
        panel.style.left = `${Math.max(0, Math.min(left, limitX))}px`;
        panel.style.top = `${Math.max(0, Math.min(top, limitY))}px`;
    }

    function close() {
        visible = false;
        Plugins.toggleWindow(ID, false);
        button.setAttribute("aria-expanded", "false");
        stop();
        button.focus({ preventScroll: true });
    }

    function toggle() {
        if (visible) {
            close();
            return;
        }
        visible = true;
        Plugins.toggleWindow(ID, true);
        positionWindow();
        button.setAttribute("aria-expanded", "true");
        controls.start.focus({ preventScroll: true });
    }

    function windowContents() {
        return `
            <div class="tone-toolbar">
                <span data-tone-status role="status">Stopped</span>
                <button type="button" class="openwebrx-button tone-start" data-tone-start>Start</button>
            </div>
            <div class="tone-row" data-tone-row="ctcss">
                <span>CTCSS</span><strong data-tone-value>—</strong><small data-tone-lock>—</small>
            </div>
            <div class="tone-row" data-tone-row="dcs">
                <span>DCS</span><strong data-tone-value>—</strong><small data-tone-lock>—</small>
            </div>
            <div class="tone-last">
                <span>Last CTCSS <b data-tone-last-ctcss>—</b></span>
                <span>Last DCS <b data-tone-last-dcs>—</b></span>
            </div>`;
    }

    function getRow(kind) {
        const element = panel.querySelector(`[data-tone-row="${kind}"]`);
        return {
            element,
            value: element.querySelector("[data-tone-value]"),
            state: element.querySelector("[data-tone-lock]"),
        };
    }

    function makeKeyboardButton(element) {
        element.setAttribute("role", "button");
        element.tabIndex = 0;
        element.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                element.click();
            }
        });
    }

    plugin._version = 2.1;
    plugin.init = function () {
        if (panel) return true;
        if (typeof Plugins.addButton !== "function" || typeof Plugins.addWindow !== "function"
            || typeof Plugins.toggleWindow !== "function"
            || !document.getElementById("openwebrx-panel-plugins")) {
            console.warn("Tone decoder requires the OpenWebRX+ native plugin UI.");
            return false;
        }

        panel = Plugins.addWindow(ID, "Tone Decoder", windowContents());
        if (!panel) return false;
        button = Plugins.addButton(ID, "TONE", toggle);
        // Put it above MAP, even if the other buttons were loaded earlier.
        button.parentElement.prepend(button);
        makeKeyboardButton(button);
        button.title = "CTCSS and DCS decoder";
        button.setAttribute("aria-controls", panel.id);
        button.setAttribute("aria-expanded", "false");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-label", "Tone Decoder");

        controls = {
            status: panel.querySelector("[data-tone-status]"),
            start: panel.querySelector("[data-tone-start]"),
            lastCtcss: panel.querySelector("[data-tone-last-ctcss]"),
            lastDcs: panel.querySelector("[data-tone-last-dcs]"),
            ctcss: getRow("ctcss"),
            dcs: getRow("dcs"),
        };
        controls.start.addEventListener("click", () => active ? stop() : start());
        const closeButton = panel.querySelector(".openwebrx-plugin-close");
        makeKeyboardButton(closeButton);
        closeButton.setAttribute("aria-label", "Close Tone Decoder");
        closeButton.addEventListener("click", close);
        closeButton.addEventListener("touchend", close);
        panel.addEventListener("keydown", event => {
            if (event.key === "Escape") {
                event.stopPropagation();
                close();
            }
        });
        window.addEventListener("resize", () => {
            if (visible) positionWindow();
        });
        window.addEventListener("pagehide", () => {
            if (active) stop();
        });
        render("Stopped");
        return true;
    };
})();
