/* Play Media: saved media-folder access + service-worker registration.
   Uses read-only directory handles. Browsers may revoke permission between visits. */
(() => {
  'use strict';

  const DB_NAME = 'play-media-local-library';
  const DB_VERSION = 1;
  const STORE_NAME = 'handles';
  const HANDLE_KEY = 'media-folder';
  const MEDIA_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba|mp4|m4v|webm|mov|ogv|mkv|srt|vtt)$/i;
  let savedDirectory = null;
  let busy = false;
  let lastLoadedFolder = '';

  function notice(message, type = 'info', timeout = 3800) {
    let node = document.getElementById('playMediaNotice');
    if (!node) {
      node = document.createElement('div');
      node.id = 'playMediaNotice';
      Object.assign(node.style, {
        position: 'fixed', left: '50%', bottom: 'max(18px, env(safe-area-inset-bottom))',
        transform: 'translateX(-50%)', zIndex: '99999', maxWidth: 'min(92vw, 520px)',
        padding: '11px 16px', borderRadius: '999px', background: '#f4f5f6', color: '#111318',
        boxShadow: '0 10px 38px rgba(0,0,0,.38)', font: '600 12px/1.4 system-ui,sans-serif',
        textAlign: 'center', opacity: '0', transition: 'opacity .18s ease', pointerEvents: 'none'
      });
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.style.background = type === 'error' ? '#f1d9d9' : '#f4f5f6';
    node.style.opacity = '1';
    clearTimeout(node._hideTimer);
    node._hideTimer = setTimeout(() => { node.style.opacity = '0'; }, timeout);
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('IndexedDB is unavailable'));
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open local storage'));
    });
  }

  async function getSavedDirectory() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(HANDLE_KEY);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error || new Error('Could not read saved folder')); };
    });
  }

  async function saveDirectory(handle) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(handle, HANDLE_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error('Could not save folder access')); };
    });
  }

  function markFolderButton() {
    const button = document.querySelector('[data-act="folder"]');
    if (!button) return;
    button.title = 'Choose or reload your remembered media folder';
    button.setAttribute('aria-label', 'Choose or reload remembered media folder');
  }

  async function collectMedia(directory, parentPath = '', output = []) {
    for await (const entry of directory.values()) {
      if (entry.kind === 'directory') {
        await collectMedia(entry, parentPath ? parentPath + '/' + entry.name : entry.name, output);
      } else if (entry.kind === 'file' && MEDIA_EXT.test(entry.name)) {
        const file = await entry.getFile();
        const relativePath = parentPath ? parentPath + '/' + entry.name : entry.name;
        try { Object.defineProperty(file, 'webkitRelativePath', { configurable: true, value: relativePath }); } catch (_) {}
        output.push(file);
      }
    }
    return output;
  }

  function sendFilesToExistingPlayer(files, automatic = false) {
    const input = document.getElementById('dirIn') || document.getElementById('fileIn');
    if (!input) throw new Error('The player file input was not found');
    if (typeof DataTransfer !== 'function') throw new Error('This browser cannot pass the folder contents to the player');
    const transfer = new DataTransfer();
    files.forEach(file => transfer.items.add(file));
    input.files = transfer.files;
    if (automatic) input.dataset.pmAutoRestore = '1';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function loadDirectory(handle, automatic = false) {
    if (busy) return;
    busy = true;
    try {
      const files = await collectMedia(handle);
      if (!files.length) {
        notice(`No supported media found in “${handle.name}”.`, 'error');
        return;
      }
      sendFilesToExistingPlayer(files, automatic);
      lastLoadedFolder = handle.name;
      notice(`${files.length} media/subtitle files loaded from “${handle.name}”.`);
    } catch (error) {
      console.error('Play Media folder load failed:', error);
      notice('Could not read that folder. Reconnect it with the folder button.', 'error');
    } finally {
      busy = false;
    }
  }

  async function folderButtonClick(event) {
    // In unsupported browsers, leave the original <input webkitdirectory> fallback intact.
    if (typeof window.showDirectoryPicker !== 'function') {
      notice('Remembered folders are not supported here. The regular folder picker will open.');
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (busy) return;

    try {
      if (savedDirectory) {
        // Called directly from the user gesture so the browser can display a permission prompt.
        const permission = await savedDirectory.requestPermission({ mode: 'read' });
        if (permission === 'granted') {
          await loadDirectory(savedDirectory);
          return;
        }
      }

      const handle = await window.showDirectoryPicker({ id: 'play-media-library', mode: 'read' });
      const permission = await handle.queryPermission({ mode: 'read' });
      if (permission !== 'granted') {
        notice('Read access was not granted for that folder.', 'error');
        return;
      }
      savedDirectory = handle;
      await saveDirectory(handle);
      await loadDirectory(handle);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      console.error('Play Media folder selection failed:', error);
      notice('Folder access could not be saved in this browser.', 'error');
    }
  }

  document.addEventListener('click', event => {
    const button = event.target && event.target.closest && event.target.closest('[data-act="folder"]');
    if (button) folderButtonClick(event);
  }, true);

  async function restoreSavedFolder() {
    if (typeof window.showDirectoryPicker !== 'function') {
      markFolderButton();
      return;
    }
    try {
      savedDirectory = await getSavedDirectory();
      markFolderButton();
      if (!savedDirectory) {
        notice('Tip: use the folder button once to save a media folder for automatic loading next time.', 'info', 5200);
        return;
      }
      const permission = await savedDirectory.queryPermission({ mode: 'read' });
      if (permission === 'granted') {
        await loadDirectory(savedDirectory, true);
      } else {
        notice(`Saved folder “${savedDirectory.name}” needs access again. Tap the folder button to reconnect.`, 'info', 6200);
      }
    } catch (error) {
      console.warn('Play Media could not restore the saved folder:', error);
      notice('Saved folder access is unavailable. Choose the folder again.', 'error');
    }
  }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(error => console.warn('Play Media offline setup failed:', error));
    }, { once: true });
  }

  restoreSavedFolder();
})();
