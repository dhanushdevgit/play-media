/* Play Media: saved media-folder access + service-worker registration.
   Uses read-only directory handles. Browsers may revoke permission between visits. */
(() => {
  'use strict';

  const DB_NAME = 'play-media-local-library';
  const DB_VERSION = 1;
  const STORE_NAME = 'handles';
  const HANDLE_KEY = 'media-folder';
  const MEDIA_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba|mp4|m4v|webm|mov|ogv|mkv|srt|vtt)$/i;

  // A small amount of parallel work speeds up large folders without overwhelming tablets.
  const DIRECTORY_SCAN_CONCURRENCY = 4;
  const FILE_READ_CONCURRENCY = 8;

  let savedDirectory = null;
  let busy = false;

  function supportsSavedFolders() {
    const secure = window.isSecureContext || location.protocol === 'https:' || location.hostname === 'localhost';
    return secure && typeof window.showDirectoryPicker === 'function';
  }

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
      (document.body || document.documentElement).appendChild(node);
    }

    node.textContent = message;
    node.style.background = type === 'error' ? '#f1d9d9' : '#f4f5f6';
    node.style.opacity = '1';
    clearTimeout(node._hideTimer);
    node._hideTimer = setTimeout(() => { node.style.opacity = '0'; }, timeout);
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB is unavailable'));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open local storage'));
      request.onblocked = () => reject(new Error('Local folder storage is busy in another tab'));
    });
  }

  async function getSavedDirectory() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(HANDLE_KEY);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('Could not read saved folder'));
      tx.oncomplete = () => db.close();
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error || new Error('Could not read saved folder'));
      };
    });
  }

  async function saveDirectory(handle) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(handle, HANDLE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error || new Error('Could not save folder access'));
      };
    });
  }

  async function deleteSavedDirectory() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(HANDLE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error || new Error('Could not clear saved folder access'));
      };
    });
  }

  function markFolderButton() {
    const button = document.querySelector('[data-act="folder"]');
    if (!button) return;

    button.title = supportsSavedFolders()
      ? 'Choose or reload your remembered media folder'
      : 'Choose a media folder';
    button.setAttribute('aria-label', supportsSavedFolders()
      ? 'Choose or reload remembered media folder'
      : 'Choose media folder');
  }

  // First collect file handles and paths. Then get File objects with limited concurrency.
  // This avoids the old one-file-at-a-time getFile() bottleneck.
  async function collectFileEntries(rootDirectory) {
    const directoryQueue = [{ directory: rootDirectory, path: '' }];
    const fileEntries = [];
    const waitingWorkers = [];
    let activeDirectories = 0;
    let skippedDirectories = 0;

    function wakeWorkers() {
      while (waitingWorkers.length) waitingWorkers.shift()();
    }

    async function scanWorker() {
      while (true) {
        if (directoryQueue.length) {
          const task = directoryQueue.shift();
          activeDirectories++;
          try {
            for await (const entry of task.directory.values()) {
              const relativePath = task.path
                ? task.path + '/' + entry.name
                : entry.name;

              if (entry.kind === 'directory') {
                directoryQueue.push({ directory: entry, path: relativePath });
                wakeWorkers();
              } else if (entry.kind === 'file' && MEDIA_EXT.test(entry.name)) {
                fileEntries.push({ entry, relativePath });
              }
            }
          } catch (error) {
            // A nested folder may disappear or become unreadable while scanning.
            // Keep loading the rest of the library; a root-folder error is fatal.
            if (!task.path) throw error;
            skippedDirectories++;
            console.warn('Play Media skipped an unreadable subfolder:', task.path, error);
          } finally {
            activeDirectories--;
            wakeWorkers();
          }
          continue;
        }

        if (activeDirectories === 0) return;
        await new Promise(resolve => waitingWorkers.push(resolve));
      }
    }

    await Promise.all(
      Array.from({ length: DIRECTORY_SCAN_CONCURRENCY }, () => scanWorker())
    );

    fileEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, {
      numeric: true,
      sensitivity: 'base'
    }));

    return { fileEntries, skippedDirectories };
  }

  function attachRelativePath(file, relativePath) {
    try {
      Object.defineProperty(file, 'webkitRelativePath', {
        configurable: true,
        value: relativePath
      });
    } catch (_) {
      try { file.webkitRelativePath = relativePath; } catch (_) {}
    }
    return file;
  }

  async function materializeFiles(fileEntries, onProgress) {
    const files = new Array(fileEntries.length);
    let nextFile = 0;
    let completed = 0;
    let skippedFiles = 0;

    async function fileWorker() {
      while (true) {
        const index = nextFile++;
        if (index >= fileEntries.length) return;

        const item = fileEntries[index];
        try {
          const file = await item.entry.getFile();
          files[index] = attachRelativePath(file, item.relativePath);
        } catch (error) {
          skippedFiles++;
          console.warn('Play Media skipped a file that could not be read:', item.relativePath, error);
        }

        completed++;
        if (onProgress && (completed === fileEntries.length || completed % 60 === 0)) {
          onProgress(completed, fileEntries.length);
        }
      }
    }

    const workerCount = Math.min(FILE_READ_CONCURRENCY, fileEntries.length);
    await Promise.all(Array.from({ length: workerCount }, () => fileWorker()));

    return {
      files: files.filter(Boolean),
      skippedFiles
    };
  }

  function sendFilesToExistingPlayer(files, automatic = false) {
    const input = document.getElementById('dirIn') || document.getElementById('fileIn');
    if (!input) throw new Error('The player file input was not found');
    if (typeof DataTransfer !== 'function') {
      throw new Error('This browser cannot pass the folder contents to the player');
    }

    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);

    input.files = transfer.files;
    if (automatic) input.dataset.pmAutoRestore = '1';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function loadDirectory(handle, automatic = false) {
    if (busy) {
      notice('The media folder is already loading.', 'info');
      return false;
    }

    busy = true;
    try {
      const input = document.getElementById('dirIn') || document.getElementById('fileIn');
      if (!input) throw new Error('The player file input was not found');
      if (typeof DataTransfer !== 'function') {
        throw new Error('This browser cannot pass the folder contents to the player');
      }

      notice(`Scanning “${handle.name}”…`, 'info', 30000);
      const scan = await collectFileEntries(handle);
      const entries = scan.fileEntries;

      if (!entries.length) {
        notice(`No supported media or subtitle files found in “${handle.name}”.`, 'error');
        return false;
      }

      notice(`Found ${entries.length} files. Preparing your library…`, 'info', 30000);
      const result = await materializeFiles(entries, (done, total) => {
        notice(`Preparing your library… ${done.toLocaleString()} / ${total.toLocaleString()}`, 'info', 30000);
      });

      if (!result.files.length) {
        notice('The folder was found, but its files could not be read. Reconnect the folder and try again.', 'error', 6000);
        return false;
      }

      sendFilesToExistingPlayer(result.files, automatic);

      let message = `${result.files.length.toLocaleString()} media/subtitle files loaded from “${handle.name}”.`;
      if (result.skippedFiles || scan.skippedDirectories) {
        const skipped = result.skippedFiles + scan.skippedDirectories;
        message += ` (${skipped.toLocaleString()} item${skipped === 1 ? '' : 's'} skipped.)`;
      }
      notice(message, 'info', 5000);
      return true;
    } catch (error) {
      console.error('Play Media folder load failed:', error);
      notice(error && error.message
        ? `Could not load that folder: ${error.message}`
        : 'Could not read that folder. Reconnect it with the folder button.', 'error', 6000);
      return false;
    } finally {
      busy = false;
    }
  }

  async function forgetUnavailableDirectory() {
    savedDirectory = null;
    try {
      await deleteSavedDirectory();
    } catch (error) {
      console.warn('Play Media could not clear the unavailable saved folder:', error);
    }
  }

  async function chooseNewDirectory() {
    // This function is entered directly from the folder-button gesture.
    // Keep showDirectoryPicker() before any awaited operation to preserve user activation.
    let pickerPromise;
    try {
      pickerPromise = window.showDirectoryPicker({ id: 'play-media-library', mode: 'read' });
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      console.error('Play Media folder picker failed:', error);
      notice('The folder picker could not be opened. Try again.', 'error');
      return;
    }

    try {
      const handle = await pickerPromise;
      const permission = typeof handle.queryPermission === 'function'
        ? await handle.queryPermission({ mode: 'read' })
        : 'granted';

      if (permission !== 'granted') {
        notice('Read access was not granted for that folder.', 'error');
        return;
      }

      savedDirectory = handle;
      try {
        await saveDirectory(handle);
      } catch (error) {
        // The current selection can still be used even if IndexedDB cannot remember it.
        console.warn('Play Media could not remember this folder:', error);
        notice('Folder selected. Browser storage could not remember it for next time.', 'info', 5000);
      }

      await loadDirectory(handle);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      console.error('Play Media folder selection failed:', error);
      notice('Folder access could not be opened or saved in this browser. Try choosing it again.', 'error', 6000);
    }
  }

  async function folderButtonClick(event) {
    // In unsupported browsers, leave the original <input webkitdirectory> fallback intact.
    if (!supportsSavedFolders()) {
      markFolderButton();
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (busy) {
      notice('The media folder is still loading.', 'info');
      return;
    }

    if (savedDirectory) {
      try {
        // requestPermission is called before the first await, directly from the user gesture.
        const permission = typeof savedDirectory.requestPermission === 'function'
          ? await savedDirectory.requestPermission({ mode: 'read' })
          : 'prompt';

        if (permission === 'granted') {
          await loadDirectory(savedDirectory);
          return;
        }

        // Do not open the picker after awaiting a permission prompt: user activation may be gone.
        await forgetUnavailableDirectory();
        notice('Access to the remembered folder was not granted. Tap the folder button again to choose a folder.', 'info', 6200);
        return;
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        console.warn('Play Media could not reconnect the saved folder:', error);
        await forgetUnavailableDirectory();
        notice('The remembered folder is unavailable. Tap the folder button again to choose a folder.', 'info', 6200);
        return;
      }
    }

    await chooseNewDirectory();
  }

  document.addEventListener('click', event => {
    const button = event.target && event.target.closest && event.target.closest('[data-act="folder"]');
    if (button) folderButtonClick(event);
  }, true);

  async function restoreSavedFolder() {
    markFolderButton();
    if (!supportsSavedFolders()) return;

    try {
      savedDirectory = await getSavedDirectory();
      if (!savedDirectory) {
        notice('Tip: use the folder button once to remember a media folder for next time.', 'info', 5200);
        return;
      }

      const permission = typeof savedDirectory.queryPermission === 'function'
        ? await savedDirectory.queryPermission({ mode: 'read' })
        : 'prompt';

      if (permission === 'granted') {
        await loadDirectory(savedDirectory, true);
      } else {
        notice(`Saved folder “${savedDirectory.name}” needs access again. Tap the folder button to reconnect.`, 'info', 6200);
      }
    } catch (error) {
      console.warn('Play Media could not restore the saved folder:', error);
      notice('Saved folder access is unavailable. Choose the folder again.', 'error', 5200);
    }
  }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(error => {
        console.warn('Play Media offline setup failed:', error);
      });
    }, { once: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restoreSavedFolder, { once: true });
  } else {
    restoreSavedFolder();
  }
})();
