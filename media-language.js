/* Play Media — shared multi-audio language inspection and selection.
   Uses Mediabunny for local metadata inspection and, where native browser
   audio-track switching is unavailable, creates a temporary local playback
   copy containing the selected audio track. Original files are never changed. */
(() => {
  'use strict';

  const PREF_KEY = 'play-media:preferred-audio-language';
  const LIBRARY_TIMEOUT = 18000;
  const SMALL_FILE_LIMIT = 80 * 1024 * 1024;
  const COMMON_LANGUAGES = [
    ['eng', 'English'], ['hin', 'Hindi'], ['tam', 'Tamil'], ['tel', 'Telugu'],
    ['mal', 'Malayalam'], ['kan', 'Kannada'], ['ben', 'Bengali'], ['mar', 'Marathi'],
    ['guj', 'Gujarati'], ['pan', 'Punjabi'], ['urd', 'Urdu'], ['ara', 'Arabic'],
    ['fra', 'French'], ['deu', 'German'], ['ita', 'Italian'], ['spa', 'Spanish'],
    ['por', 'Portuguese'], ['rus', 'Russian'], ['jpn', 'Japanese'], ['kor', 'Korean'],
    ['zho', 'Chinese']
  ];
  const LANGUAGE_NAMES = new Map(COMMON_LANGUAGES);

  const readPreference = () => {
    try { return localStorage.getItem(PREF_KEY) || 'auto'; }
    catch (_) { return 'auto'; }
  };
  const writePreference = value => {
    try { localStorage.setItem(PREF_KEY, value || 'auto'); } catch (_) {}
  };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  function waitForLibrary(timeout = LIBRARY_TIMEOUT) {
    if (window.Mediabunny) return Promise.resolve(window.Mediabunny);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        if (window.Mediabunny) return resolve(window.Mediabunny);
        if (Date.now() - started >= timeout) {
          return reject(new Error('The media inspection library did not load. Connect to the internet once, then reload the player.'));
        }
        setTimeout(check, 120);
      };
      check();
    });
  }

  function languageName(code) {
    const c = String(code || 'und').toLowerCase();
    if (LANGUAGE_NAMES.has(c)) return LANGUAGE_NAMES.get(c);
    if (c === 'und' || c === 'unknown' || !c) return 'Unknown language';
    try {
      const name = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(c);
      if (name && name.toLowerCase() !== c.toLowerCase()) {
        return name.charAt(0).toUpperCase() + name.slice(1);
      }
    } catch (_) {}
    return `Language (${c})`;
  }

  function trackLabel(track) {
    const lang = track.language && track.language !== 'und'
      ? languageName(track.language)
      : `Unknown language · Track ${track.number}`;
    const suffix = track.name && track.name.trim() ? ` — ${track.name.trim()}` : '';
    const defaultTag = track.isDefault ? ' · Default' : '';
    return `${lang}${suffix}${defaultTag}`;
  }

  function create({ media, getItem, onUpdate } = {}) {
    let item = null;
    let itemToken = 0;
    let requestToken = 0;
    let tracks = [];
    let selectedId = null;
    let defaultId = null;
    let status = 'Choose a media file to inspect its audio tracks.';
    let busy = false;
    let progress = null;
    let activeVariantId = null;
    let activeConversion = null;
    let activeInput = null;
    let variants = new Map();
    let preferred = readPreference();

    const notify = () => {
      try { onUpdate?.(getState()); } catch (error) { console.warn('Play Media language UI update failed:', error); }
    };
    const getState = () => ({
      tracks: tracks.map(t => ({ ...t })),
      selectedId,
      defaultId,
      preferred,
      status,
      busy,
      progress,
      hasItem: !!item,
      multiTrack: tracks.length > 1
    });
    const setStatus = (message, isBusy = busy, nextProgress = progress) => {
      status = message;
      busy = isBusy;
      progress = nextProgress;
      notify();
    };

    async function removeVariantResources() {
      const entries = [...variants.values()];
      variants.clear();
      activeVariantId = null;
      await Promise.all(entries.map(async entry => {
        try { URL.revokeObjectURL(entry.url); } catch (_) {}
        if (entry.fileName && entry.root) {
          try { await entry.root.removeEntry(entry.fileName); } catch (_) {}
        }
      }));
    }

    async function cancelConversion() {
      const conversion = activeConversion;
      activeConversion = null;
      if (conversion && typeof conversion.cancel === 'function') {
        try { await conversion.cancel(); } catch (_) {}
      }
      if (activeInput) {
        try { activeInput.dispose(); } catch (_) {}
        activeInput = null;
      }
    }

    function setItem(nextItem) {
      if (nextItem === item) return;
      itemToken++;
      requestToken++;
      const token = itemToken;
      item = nextItem || null;
      tracks = [];
      selectedId = null;
      defaultId = null;
      progress = null;
      void cancelConversion();
      void removeVariantResources();
      if (!item) {
        setStatus('Choose a media file to inspect its audio tracks.', false, null);
        return;
      }
      setStatus('Checking this file for audio tracks…', true, null);
      void inspectItem(item, token);
    }

    async function inspectItem(targetItem, token) {
      let input;
      try {
        const MB = await waitForLibrary();
        if (token !== itemToken || targetItem !== item) return;
        if (!targetItem.file) throw new Error('The original media file is unavailable to inspect.');
        input = new MB.Input({
          formats: MB.ALL_FORMATS,
          source: new MB.BlobSource(targetItem.file)
        });
        const audioTracks = await input.getAudioTracks();
        if (token !== itemToken || targetItem !== item) return;
        const descriptions = await Promise.all(audioTracks.map(async (track, index) => {
          let language = 'und', name = '', isDefault = false, codec = '';
          try { language = await track.getLanguageCode() || 'und'; } catch (_) {}
          try { name = await track.getName() || ''; } catch (_) {}
          try {
            const disposition = await track.getDisposition();
            isDefault = !!(disposition && (disposition.default || disposition.isDefault));
          } catch (_) {}
          try { codec = await track.getCodec() || ''; } catch (_) {}
          return {
            id: track.id,
            number: track.number || index + 1,
            index,
            language: String(language).toLowerCase(),
            name,
            codec: String(codec || ''),
            isDefault
          };
        }));
        tracks = descriptions;
        const defaultTrack = tracks.find(t => t.isDefault) || tracks[0] || null;
        defaultId = defaultTrack ? defaultTrack.id : null;
        if (!tracks.length) {
          selectedId = null;
          setStatus('No audio tracks were found in this file, or its format could not be inspected.', false, null);
          return;
        }
        const wanted = preferred === 'auto'
          ? defaultTrack
          : tracks.find(t => t.language === preferred) || defaultTrack;
        selectedId = wanted ? wanted.id : null;
        if (tracks.length === 1) {
          setStatus(`${trackLabel(tracks[0])}. This file contains one audio track.`, false, null);
        } else {
          setStatus(`${tracks.length} audio tracks found. Choose a language to switch tracks.`, false, null);
        }
        notify();
        if (wanted && defaultTrack && wanted.id !== defaultTrack.id) {
          void select(wanted.id, { automatic: true });
        }
      } catch (error) {
        if (token !== itemToken || targetItem !== item) return;
        console.warn('Play Media could not inspect audio tracks:', error);
        tracks = [];
        selectedId = null;
        setStatus(error && error.message
          ? error.message
          : 'Audio-track information is unavailable for this file.', false, null);
      } finally {
        if (input) {
          try { input.dispose(); } catch (_) {}
        }
        if (token === itemToken && targetItem === item && busy) {
          busy = false;
          progress = null;
          notify();
        }
      }
    }

    function nativeAudioTracks() {
      try { return media && media.audioTracks ? media.audioTracks : null; }
      catch (_) { return null; }
    }

    function tryNativeSelection(track) {
      const native = nativeAudioTracks();
      if (!native || native.length !== tracks.length) return false;
      try {
        for (let i = 0; i < native.length; i++) native[i].enabled = tracks[i].id === track.id;
        return Array.from(native).every((entry, index) =>
          !!entry.enabled === (tracks[index].id === track.id)
        );
      } catch (_) { return false; }
    }

    async function waitForNativeTrackList(timeout = 10000) {
      if (!media || !media.src) return false;
      if (media.readyState >= 1) return true;
      return new Promise(resolve => {
        let settled = false;
        const finish = ready => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          media.removeEventListener('loadedmetadata', loaded);
          media.removeEventListener('error', failed);
          resolve(ready);
        };
        const loaded = () => finish(true);
        const failed = () => finish(false);
        const timer = setTimeout(() => finish(false), timeout);
        media.addEventListener('loadedmetadata', loaded, { once: true });
        media.addEventListener('error', failed, { once: true });
        if (media.readyState >= 1) finish(true);
      });
    }

    function waitForMetadata(timeout = 60000) {
      return new Promise((resolve, reject) => {
        let timer;
        const clean = () => {
          clearTimeout(timer);
          media.removeEventListener('loadedmetadata', loaded);
          media.removeEventListener('error', failed);
        };
        const loaded = () => { clean(); resolve(); };
        const failed = () => {
          clean();
          reject(new Error('The selected audio version could not be opened by this browser.'));
        };
        media.addEventListener('loadedmetadata', loaded, { once: true });
        media.addEventListener('error', failed, { once: true });
        timer = setTimeout(() => {
          clean();
          reject(new Error('Timed out while preparing the selected audio track.'));
        }, timeout);
      });
    }

    async function swapMediaSource(url, token) {
      if (!media || !url) throw new Error('The player media element is unavailable.');
      const currentUrl = media.src;
      if (currentUrl === url) return true;
      const currentTime = Number.isFinite(media.currentTime) ? media.currentTime : 0;
      const wasPlaying = !media.paused;
      const playbackRate = media.playbackRate;
      const volume = media.volume;
      const muted = media.muted;
      media.pause();
      const ready = waitForMetadata();
      media.src = url;
      media.load();
      await ready;
      if (token !== itemToken) return false;
      media.volume = volume;
      media.muted = muted;
      media.playbackRate = playbackRate;
      if (Number.isFinite(media.duration) && media.duration > 0) {
        media.currentTime = Math.max(0, Math.min(currentTime, Math.max(0, media.duration - 0.05)));
      } else {
        media.currentTime = currentTime;
      }
      if (wasPlaying) {
        try { await media.play(); } catch (_) {}
      }
      return true;
    }

    function outputFormatFor(file, MB) {
      const ext = String(file && file.name || '').split('.').pop().toLowerCase();
      if (ext === 'webm' && MB.WebMOutputFormat) return new MB.WebMOutputFormat();
      if (ext === 'mkv' && MB.MkvOutputFormat) return new MB.MkvOutputFormat();
      if (ext === 'mov' && MB.MovOutputFormat) return new MB.MovOutputFormat();
      return new MB.Mp4OutputFormat({ fastStart: 'fragmented' });
    }

    async function createVariant(track, token, request) {
      const cached = variants.get(track.id);
      if (cached) return cached;
      const MB = await waitForLibrary();
      if (token !== itemToken || request !== requestToken) return null;
      const original = item;
      if (!original || !original.file) throw new Error('The original media file is no longer available.');

      const input = new MB.Input({
        formats: MB.ALL_FORMATS,
        source: new MB.BlobSource(original.file)
      });
      activeInput = input;
      let root = null, fileHandle = null, fileName = null;
      let output = null, target = null, conversion = null;
      try {
        const inputTracks = await input.getAudioTracks();
        const inputTrack = inputTracks.find(entry => entry.id === track.id);
        if (!inputTrack) throw new Error('The selected audio track could not be found in the original file.');

        const format = outputFormatFor(original.file, MB);
        if (navigator.storage && typeof navigator.storage.getDirectory === 'function' && MB.StreamTarget) {
          try {
            root = await navigator.storage.getDirectory();
            fileName = `play-media-audio-${Date.now()}-${Math.random().toString(36).slice(2)}${format.fileExtension || '.mp4'}`;
            fileHandle = await root.getFileHandle(fileName, { create: true });
            const writable = await fileHandle.createWritable();
            target = new MB.StreamTarget(writable, { chunked: true, chunkSize: 4 * 1024 * 1024 });
          } catch (storageError) {
            if (fileHandle && root && fileName) {
              try { await root.removeEntry(fileName); } catch (_) {}
            }
            root = null; fileHandle = null; fileName = null; target = null;
            if (original.file.size > SMALL_FILE_LIMIT || !MB.BufferTarget) {
              throw new Error('This browser could not create temporary playback storage for a large file. Enable site storage or try a browser with Origin Private File System support.');
            }
          }
        }
        if (!target) {
          if (original.file.size > SMALL_FILE_LIMIT || !MB.BufferTarget) {
            throw new Error('This file is too large for safe in-memory audio switching in this browser. Use a browser with temporary local file storage support.');
          }
          target = new MB.BufferTarget();
        }

        output = new MB.Output({ format, target });
        conversion = await MB.Conversion.init({
          input,
          output,
          audio: async sourceTrack => ({ discard: sourceTrack.id !== inputTrack.id })
        });
        if (!conversion.isValid) {
          const details = (conversion.discardedTracks || [])
            .map(entry => entry.reason)
            .filter(Boolean).join('; ');
          throw new Error(details
            ? `This audio track cannot be prepared in the browser: ${details}`
            : 'This media file cannot be prepared for audio-track switching in the browser.');
        }
        const droppedVideo = (conversion.discardedTracks || []).some(entry =>
          entry.track && entry.track.type === 'video'
        );
        if (droppedVideo) {
          throw new Error('The browser cannot preserve this video codec while switching audio. The original file has not been changed.');
        }
        const droppedSelectedAudio = (conversion.discardedTracks || []).some(entry =>
          entry.track && entry.track.id === inputTrack.id
        );
        const utilizedSelectedAudio = (conversion.utilizedTracks || []).some(entry =>
          entry && entry.id === inputTrack.id && entry.type === 'audio'
        );
        if (droppedSelectedAudio || (conversion.utilizedTracks && !utilizedSelectedAudio)) {
          throw new Error('The selected audio codec cannot be prepared by this browser. The original file has not been changed.');
        }

        activeConversion = conversion;
        conversion.onProgress = fraction => {
          if (token !== itemToken || request !== requestToken) return;
          const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
          setStatus(`Preparing ${trackLabel(track)} · ${pct}%`, true, pct);
        };
        await conversion.execute();
        if (token !== itemToken || request !== requestToken) return null;

        let blob;
        if (fileHandle) {
          const generatedFile = await fileHandle.getFile();
          blob = generatedFile;
        } else {
          const buffer = target.buffer;
          if (!buffer) throw new Error('The temporary media file was not completed.');
          blob = new Blob([buffer], { type: format.mimeType || 'video/mp4' });
        }
        const variant = {
          url: URL.createObjectURL(blob),
          root,
          fileName,
          mimeType: format.mimeType || 'video/mp4'
        };
        variants.set(track.id, variant);
        return variant;
      } catch (error) {
        if (output && output.state !== 'finalized' && output.state !== 'canceled') {
          try { await output.cancel(); } catch (_) {}
        }
        if (fileHandle && root && fileName && !variants.has(track.id)) {
          try { await root.removeEntry(fileName); } catch (_) {}
        }
        throw error;
      } finally {
        if (fileHandle && root && fileName && !variants.has(track.id)) {
          try { await root.removeEntry(fileName); } catch (_) {}
        }
        if (activeConversion === conversion) activeConversion = null;
        if (activeInput === input) activeInput = null;
        try { input.dispose(); } catch (_) {}
      }
    }

    async function select(trackId, { automatic = false } = {}) {
      const track = tracks.find(entry => entry.id === Number(trackId));
      if (!track || !item) return false;
      const token = itemToken;
      const request = ++requestToken;
      const defaultTrack = tracks.find(entry => entry.id === defaultId) || tracks[0];
      const isDefault = !!defaultTrack && track.id === defaultTrack.id;

      await cancelConversion();
      if (token !== itemToken || request !== requestToken) return false;
      if (activeVariantId && isDefault) {
        setStatus(`Switching back to ${trackLabel(track)}…`, true, null);
        try {
          const ok = await swapMediaSource(item.url, token);
          if (!ok || token !== itemToken || request !== requestToken) return false;
          activeVariantId = null;
          selectedId = track.id;
          setStatus(`${trackLabel(track)} selected.`, false, null);
          return true;
        } catch (error) {
          setStatus(error.message || 'Could not restore the original media source.', false, null);
          return false;
        }
      }

      if (activeVariantId) {
        try {
          const ok = await swapMediaSource(item.url, token);
          if (!ok || token !== itemToken || request !== requestToken) return false;
          activeVariantId = null;
        } catch (_) {
          // Continue from the original File object; the current variant remains playable.
        }
      }

      const nativeReady = await waitForNativeTrackList();
      if (token !== itemToken || request !== requestToken) return false;
      if (nativeReady && tryNativeSelection(track)) {
        selectedId = track.id;
        setStatus(`${trackLabel(track)} selected.`, false, null);
        return true;
      }

      // The file's default stream is already present in the original source.
      // If a previous native selection changed it, reload the source to restore
      // that default when the browser no longer exposes a usable AudioTrackList.
      if (isDefault) {
        if (selectedId !== track.id) {
          try {
            const ok = await swapMediaSource(item.url, token);
            if (!ok || token !== itemToken || request !== requestToken) return false;
          } catch (error) {
            setStatus(error.message || 'Could not restore the default audio track.', false, null);
            return false;
          }
        }
        selectedId = track.id;
        setStatus(`${trackLabel(track)} selected.`, false, null);
        return true;
      }

      setStatus(`Preparing ${trackLabel(track)}…`, true, null);
      try {
        const variant = await createVariant(track, token, request);
        if (!variant || token !== itemToken || request !== requestToken) return false;
        const ok = await swapMediaSource(variant.url, token);
        if (!ok || token !== itemToken || request !== requestToken) return false;
        activeVariantId = track.id;
        selectedId = track.id;
        setStatus(`${trackLabel(track)} selected.`, false, null);
        return true;
      } catch (error) {
        if (token !== itemToken || request !== requestToken) return false;
        console.error('Play Media audio-track switch failed:', error);
        setStatus(error && error.message ? error.message : 'Could not switch to this audio track.', false, null);
        return false;
      }
    }

    function setPreferredLanguage(language) {
      preferred = language || 'auto';
      writePreference(preferred);
      notify();
      if (!tracks.length) return;
      const chosen = preferred === 'auto'
        ? tracks.find(track => track.id === defaultId) || tracks[0]
        : tracks.find(track => track.language === preferred) || tracks.find(track => track.id === defaultId) || tracks[0];
      if (chosen && chosen.id !== selectedId) void select(chosen.id, { automatic: true });
    }

    function clear() {
      setItem(null);
    }

    function getLanguageChoices() {
      const choices = new Map(COMMON_LANGUAGES);
      for (const track of tracks) {
        const code = String(track.language || '').toLowerCase();
        if (code && code !== 'und' && !choices.has(code)) {
          choices.set(code, languageName(code));
        }
      }
      const sorted = [...choices.entries()].sort((a, b) => a[1].localeCompare(b[1]));
      return [['auto', 'Auto (file default)'], ...sorted];
    }

    return {
      getState,
      getLanguageChoices,
      setItem,
      select,
      setPreferredLanguage,
      clear,
      trackLabel,
      languageName
    };
  }

  window.PlayMediaLanguage = { create, getLanguageChoices: () => [['auto', 'Auto (file default)'], ...COMMON_LANGUAGES] };
})();
