/* Play Media: multi-folder access + one-tap restore + service-worker registration.
Each folder is explicitly selected by the user. Saved directory handles are
stored in IndexedDB. Browsers reset folder permissions between PWA sessions,
so a single user tap is used to re-authorize all saved handles at once. */
(() => {
  'use strict';

  const DB_NAME = 'play-media-local-library';
  const DB_VERSION = 1; // Preserve the existing database and object store.
  const STORE_NAME = 'handles';
  const MULTI_HANDLE_KEY = 'media-folders';
  const LEGACY_HANDLE_KEY = 'media-folder'; // Existing single-folder installation.

  const MEDIA_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba|mp4|m4v|webm|mov|ogv|mkv|srt|vtt)$/i;

  const DIRECTORY_SCAN_CONCURRENCY = 4;
  const FILE_READ_CONCURRENCY = 8;
  const SCAN_PROGRESS_INTERVAL = 8;
  const FILE_PROGRESS_INTERVAL = 50;

  let savedDirectories = [];
  let pendingRecords = []; // Holds saved folders waiting for user-gesture permission
  let busy = false;
  let restoring = true;

  function supportsSavedFolders() {
    const secure = window.isSecureContext ||
      location.protocol === 'https:' ||
      location.hostname === 'localhost';

    return secure && typeof window.showDirectoryPicker === 'function';
  }

  function formatNumber(value) {
    return Number(value || 0).toLocaleString();
  }

  function ensureNoticeNode() {
    let node = document.getElementById('playMediaNotice');
    if (!node) {
      node = document.createElement('div');
      node.id = 'playMediaNotice';
      Object.assign(node.style, {
        position: 'fixed',
        left: '50%',
        bottom: 'max(18px, env(safe-area-inset-bottom))',
        transform: 'translateX(-50%)',
        zIndex: '99999',
        width: 'max-content',
        maxWidth: 'min(92vw, 520px)',
        boxSizing: 'border-box',
        padding: '11px 16px',
        borderRadius: '999px',
        background: '#f4f5f6',
        color: '#111318',
        boxShadow: '0 10px 38px rgba(0,0,0,.38)',
        font: '600 12px/1.45 system-ui,sans-serif',
        textAlign: 'center',
        opacity: '0',
        transition: 'opacity .18s ease',
        pointerEvents: 'none',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '10px'
      });
      (document.body || document.documentElement).appendChild(node);
    }
    return node;
  }

  function notice(message, type = 'info', timeout = 4200) {
    const node = ensureNoticeNode();
    node.innerHTML = ''; // Clear any previous action buttons
    node.textContent = message;
    node.style.pointerEvents = 'none';
    node.style.background = type === 'error' ? '#f3dddd' : type === 'success' ? '#dff1e5' : '#f4f5f6';
    node.style.color = '#111318';
    node.style.opacity = '1';

    clearTimeout(node._hideTimer);
    if (timeout > 0) {
      node._hideTimer = setTimeout(() => {
        node.style.opacity = '0';
      }, timeout);
    }
  }

  // Displays a persistent, clickable toast to re-authorize saved folders in one tap
  function showReconnectPrompt(count) {
    const node = ensureNoticeNode();
    clearTimeout(node._hideTimer);

    node.innerHTML = '';
    node.style.background = '#1e293b';
    node.style.color = '#ffffff';
    node.style.pointerEvents = 'auto';
    node.style.padding = '8px 10px 8px 16px';

    const label = document.createElement('span');
    label.textContent = `${formatNumber(count)} saved folder${count === 1 ? '' : 's'} ready`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Restore Access';
    Object.assign(btn.style, {
      background: '#38bdf8',
      color: '#0f172a',
      border: 'none',
      borderRadius: '999px',
      padding: '6px 12px',
      font: '700 12px/1.2 system-ui,sans-serif',
      cursor: 'pointer',
      whiteSpace: 'nowrap'
    });

    btn.onclick = (e) => {
      e.stopPropagation();
      void reconnectPendingFolders();
    };

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.ariaLabel = 'Dismiss';
    Object.assign(closeBtn.style, {
      background: 'transparent',
      color: '#94a3b8',
      border: 'none',
      padding: '4px 6px',
      font: '600 12px/1 system-ui,sans-serif',
      cursor: 'pointer'
    });
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      node.style.opacity = '0';
      node.style.pointerEvents = 'none';
    };

    node.appendChild(label);
    node.appendChild(btn);
    node.appendChild(closeBtn);
    node.style.opacity = '1';
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB is unavailable in this browser'));
        return;
      }

      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(
        request.error || new Error('Could not open local folder storage')
      );
      request.onblocked = () => reject(
        new Error('Local folder storage is busy in another tab')
      );
    });
  }

  function runStoreOperation(mode, createRequest) {
    return openDb().then(db => new Promise((resolve, reject) => {
      let transaction;
      let request;
      let result;
      let settled = false;

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch (_) {}
        callback(value);
      };

      try {
        transaction = db.transaction(STORE_NAME, mode);
        request = createRequest(transaction.objectStore(STORE_NAME));

        if (request) {
          request.onsuccess = () => {
            result = request.result;
          };
          request.onerror = () => finish(
            reject,
            request.error || new Error('Local folder storage request failed')
          );
        }

        transaction.oncomplete = () => finish(resolve, result);
        transaction.onerror = () => finish(
          reject,
          transaction.error || new Error('Local folder storage transaction failed')
        );
        transaction.onabort = () => finish(
          reject,
          transaction.error || new Error('Local folder storage transaction was cancelled')
        );
      } catch (error) {
        finish(reject, error);
      }
    }));
  }

  async function readSavedDirectoryValues() {
    const db = await openDb();

    return new Promise((resolve, reject) => {
      let transaction;
      let multiRequest;
      let legacyRequest;
      let settled = false;

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch (_) {}
        callback(value);
      };

      try {
        transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        multiRequest = store.get(MULTI_HANDLE_KEY);
        legacyRequest = store.get(LEGACY_HANDLE_KEY);

        transaction.oncomplete = () => finish(resolve, {
          multi: multiRequest.result,
          legacy: legacyRequest.result
        });
        transaction.onerror = () => finish(
          reject,
          transaction.error || new Error('Could not read saved media folders')
        );
        transaction.onabort = () => finish(
          reject,
          transaction.error || new Error('Reading saved media folders was cancelled')
        );
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  function saveDirectories(handles) {
    return runStoreOperation('readwrite', store =>
      store.put(handles, MULTI_HANDLE_KEY)
    );
  }

  function isDirectoryHandle(value) {
    return !!value &&
      value.kind === 'directory' &&
      typeof value.values === 'function';
  }

  async function sameDirectory(a, b) {
    if (a === b) return true;

    if (a && typeof a.isSameEntry === 'function') {
      try {
        return await a.isSameEntry(b);
      } catch (_) {
        return false;
      }
    }

    return false;
  }

  async function getSavedDirectories() {
    const stored = await readSavedDirectoryValues();
    const candidates = [];

    if (Array.isArray(stored.multi)) {
      candidates.push(...stored.multi);
    } else if (isDirectoryHandle(stored.multi)) {
      candidates.push(stored.multi);
    }

    if (isDirectoryHandle(stored.legacy)) {
      candidates.push(stored.legacy);
    }

    const unique = [];
    for (const candidate of candidates) {
      if (!isDirectoryHandle(candidate)) continue;

      let duplicate = false;
      for (const existing of unique) {
        if (await sameDirectory(candidate, existing)) {
          duplicate = true;
          break;
        }
      }

      if (!duplicate) unique.push(candidate);
    }

    if (unique.length && !Array.isArray(stored.multi)) {
      try {
        await saveDirectories(unique);
      } catch (error) {
        console.warn('Play Media could not migrate the saved folder:', error);
      }
    }

    return unique;
  }

  function getFolderRecords(handles) {
    const nameCounts = new Map();

    return handles.map(handle => {
      const baseName = handle.name || 'Media folder';
      const count = (nameCounts.get(baseName) || 0) + 1;
      nameCounts.set(baseName, count);
      return {
        handle,
        label: count === 1 ? baseName : `${baseName} (${count})`
      };
    });
  }

  function markFolderButton() {
    const button = document.querySelector('[data-act="folder"]');
    if (!button) return;

    const supported = supportsSavedFolders();
    button.title = supported
      ? 'Add another media folder to your Play Media library'
      : 'Choose a media folder';
    button.setAttribute(
      'aria-label',
      supported ? 'Add another media folder' : 'Choose media folder'
    );
  }

  function wakeWorkers(waitingWorkers) {
    const waiting = [...waitingWorkers];
    waitingWorkers.clear();
    waiting.forEach(wake => wake());
  }

  async function collectFileEntries(rootDirectory, rootLabel, onProgress) {
    const directoryQueue = [{ directory: rootDirectory, path: '' }];
    const fileEntries = [];
    const waitingWorkers = new Set();

    let queueCursor = 0;
    let activeDirectories = 0;
    let scannedDirectories = 0;
    let skippedDirectories = 0;
    let fatalError = null;

    async function scanWorker() {
      while (true) {
        if (fatalError) return;

        if (queueCursor < directoryQueue.length) {
          const task = directoryQueue[queueCursor++];
          activeDirectories++;

          try {
            for await (const entry of task.directory.values()) {
              const innerPath = task.path
                ? `${task.path}/${entry.name}`
                : entry.name;

              if (entry.kind === 'directory') {
                directoryQueue.push({ directory: entry, path: innerPath });
                wakeWorkers(waitingWorkers);
              } else if (entry.kind === 'file' && MEDIA_EXT.test(entry.name)) {
fileEntries.push({
  entry,
  parentDirectory: task.directory,
  fileName: entry.name,
  relativePath: `${rootLabel}/${innerPath}`
});
              }
            }

            scannedDirectories++;
            if (
              onProgress &&
              scannedDirectories % SCAN_PROGRESS_INTERVAL === 0
            ) {
              onProgress(scannedDirectories);
            }
          } catch (error) {
            if (!task.path) {
              fatalError = error;
            } else {
              skippedDirectories++;
              console.warn(
                'Play Media skipped an unreadable subfolder:',
                `${rootLabel}/${task.path}`,
                error
              );
            }
          } finally {
            activeDirectories--;
            wakeWorkers(waitingWorkers);
          }

          continue;
        }

        if (activeDirectories === 0) return;

        await new Promise(resolve => {
          waitingWorkers.add(resolve);
        });
      }
    }

    await Promise.all(
      Array.from(
        { length: DIRECTORY_SCAN_CONCURRENCY },
        () => scanWorker()
      )
    );

    if (fatalError) throw fatalError;

    fileEntries.sort((a, b) =>
      a.relativePath.localeCompare(
        b.relativePath,
        undefined,
        { numeric: true, sensitivity: 'base' }
      )
    );

    return { fileEntries, skippedDirectories, scannedDirectories };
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

async function getFileWithRetry(item) {
  try {
    return await item.entry.getFile();
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;

    const freshHandle = await item.parentDirectory.getFileHandle(
      item.fileName
    );

    return await freshHandle.getFile();
  }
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
          const file = await getFileWithRetry(item);
          files[index] = attachRelativePath(file, item.relativePath);
        } catch (error) {
          skippedFiles++;
          console.warn(
            'Play Media skipped a file that could not be read:',
            item.relativePath,
            error
          );
        }

        completed++;
        if (
          onProgress &&
          (
            completed === fileEntries.length ||
            completed % FILE_PROGRESS_INTERVAL === 0
          )
        ) {
          onProgress(completed, fileEntries.length);
        }
      }
    }

    const workerCount = Math.min(
      FILE_READ_CONCURRENCY,
      fileEntries.length
    );

    await Promise.all(
      Array.from({ length: workerCount }, () => fileWorker())
    );

    return {
      files: files.filter(Boolean),
      skippedFiles
    };
  }

  function sendFilesToExistingPlayer(files, automatic = false) {
    const input =
      document.getElementById('dirIn') ||
      document.getElementById('fileIn');

    if (!input) {
      throw new Error('The player file input was not found');
    }

    if (typeof DataTransfer !== 'function') {
      throw new Error(
        'This browser cannot pass the selected folder contents to the player'
      );
    }

    const transfer = new DataTransfer();
    for (const file of files) {
      try {
        transfer.items.add(file);
      } catch (error) {
        throw new Error(
          `The browser could not add all files to the player (${error.message || 'file limit reached'})`
        );
      }
    }

    input.files = transfer.files;
    if (automatic) {
      input.dataset.pmAutoRestore = '1';
    } else {
      delete input.dataset.pmAutoRestore;
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function loadDirectories(records, automatic = false, strict = false) {
    if (busy) {
      notice('Your media library is already loading.', 'info');
      return { loadedFiles: 0, busy: true };
    }

    if (!records.length) {
      return { loadedFiles: 0 };
    }

    busy = true;

    try {
      const allEntries = [];
      let skippedDirectories = 0;
      let skippedFolders = 0;
      let scannedFolders = 0;

      for (const record of records) {
        const { handle, label } = record;
        notice(`Scanning “${label}”…`, 'info', 30000);

        try {
          const scan = await collectFileEntries(
            handle,
            label,
            done => {
              notice(
                `Scanning “${label}”… ${formatNumber(done)} folders checked`,
                'info',
                30000
              );
            }
          );

          allEntries.push(...scan.fileEntries);
          skippedDirectories += scan.skippedDirectories;
          scannedFolders++;
        } catch (error) {
          if (strict) throw error;
          skippedFolders++;
          console.warn(
            'Play Media could not scan a saved folder:',
            label,
            error
          );
        }
      }

      allEntries.sort((a, b) =>
        a.relativePath.localeCompare(
          b.relativePath,
          undefined,
          { numeric: true, sensitivity: 'base' }
        )
      );

      if (!allEntries.length) {
        notice(
          'No supported media or subtitle files were found in the accessible folders.',
          'info',
          6000
        );
        return {
          loadedFiles: 0,
          scannedFolders,
          skippedFolders,
          skippedDirectories
        };
      }

      notice(
        `Found ${formatNumber(allEntries.length)} files. Preparing your library…`,
        'info',
        30000
      );

      const result = await materializeFiles(allEntries, (done, total) => {
        notice(
          `Preparing library… ${formatNumber(done)} / ${formatNumber(total)}`,
          'info',
          30000
        );
      });

      if (!result.files.length) {
        notice(
          'The folders were found, but their files could not be read. Reconnect the folders and try again.',
          'error',
          6500
        );
        return {
          loadedFiles: 0,
          scannedFolders,
          skippedFolders,
          skippedDirectories,
          skippedFiles: result.skippedFiles
        };
      }

      sendFilesToExistingPlayer(result.files, automatic);

      let message = `${formatNumber(result.files.length)} files imported from ${formatNumber(scannedFolders)} folder${scannedFolders === 1 ? '' : 's'}.`;
      const skipped = result.skippedFiles + skippedDirectories + skippedFolders;
      if (skipped) {
        message += ` ${formatNumber(skipped)} item${skipped === 1 ? '' : 's'} skipped.`;
      }

      notice(message, 'success', 5200);
      return {
        loadedFiles: result.files.length,
        scannedFolders,
        skippedFolders,
        skippedDirectories,
        skippedFiles: result.skippedFiles
      };
    } catch (error) {
      console.error('Play Media folder import failed:', error);
      notice(
        error && error.message
          ? `Could not load the folder: ${error.message}`
          : 'Could not read that folder. Choose it again and retry.',
        'error',
        6500
      );
      return { loadedFiles: 0, error };
    } finally {
      busy = false;
    }
  }

  // Re-authorizes existing IndexedDB directory handles using a single user click
  async function reconnectPendingFolders() {
    if (busy || !pendingRecords.length) return;

    const toRestore = [...pendingRecords];
    const granted = [];
    const stillDenied = [];

    for (const record of toRestore) {
      try {
        let perm = typeof record.handle.queryPermission === 'function'
          ? await record.handle.queryPermission({ mode: 'read' })
          : 'prompt';

        if (perm !== 'granted' && typeof record.handle.requestPermission === 'function') {
          perm = await record.handle.requestPermission({ mode: 'read' });
        }

        if (perm === 'granted') {
          granted.push(record);
        } else {
          stillDenied.push(record);
        }
      } catch (error) {
        stillDenied.push(record);
        console.warn('Permission request failed for folder:', record.label, error);
      }
    }

    pendingRecords = stillDenied;

    if (granted.length) {
      await loadDirectories(granted, true, false);
    }

    if (pendingRecords.length) {
      notice(
        `${formatNumber(pendingRecords.length)} folder${pendingRecords.length === 1 ? '' : 's'} still denied access. Tap the folder button to re-select them.`,
        'error',
        6000
      );
    }
  }

  async function chooseAndAddDirectory() {
    let pickerPromise;

    try {
      pickerPromise = window.showDirectoryPicker({
        id: 'play-media-library',
        mode: 'read'
      });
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
        notice(
          'Read access was not granted for that folder. Choose it again and allow access.',
          'error',
          6000
        );
        return;
      }

      const nextDirectories = [...savedDirectories];
      let existingIndex = -1;

      for (let i = 0; i < nextDirectories.length; i++) {
        if (await sameDirectory(handle, nextDirectories[i])) {
          existingIndex = i;
          break;
        }
      }

      if (existingIndex >= 0) {
        nextDirectories[existingIndex] = handle;
      } else {
        nextDirectories.push(handle);
      }

      savedDirectories = nextDirectories;

      // Remove from pendingRecords if it was waiting to be restored
      const remainingPending = [];
      for (const pending of pendingRecords) {
        if (!(await sameDirectory(handle, pending.handle))) {
          remainingPending.push(pending);
        }
      }
      pendingRecords = remainingPending;

      let remembered = true;
      try {
        await saveDirectories(savedDirectories);
      } catch (error) {
        remembered = false;
        console.warn('Play Media could not save the folder collection:', error);
      }

      const record = getFolderRecords(savedDirectories)
        .find(item => item.handle === handle);

      const result = await loadDirectories(
        record ? [record] : [{ handle, label: handle.name || 'Media folder' }],
        false,
        true
      );

      if (!remembered && result.loadedFiles) {
        notice(
          'Folder added for this session, but browser storage could not remember it for next time.',
          'info',
          6500
        );
      } else if (remembered && result.loadedFiles && existingIndex >= 0) {
        notice(
          `“${handle.name}” is already in your saved folders. Its files were checked again.`,
          'success',
          5200
        );
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      console.error('Play Media folder selection failed:', error);
      notice(
        error && error.message
          ? `Folder selection failed: ${error.message}`
          : 'Folder access could not be opened. Try choosing it again.',
        'error',
        6500
      );
    }
  }

  async function folderButtonClick(event) {
    if (!supportsSavedFolders()) {
      markFolderButton();
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (restoring) {
      notice('Checking your saved media folders…', 'info');
      return;
    }

    if (busy) {
      notice('Your media library is still loading.', 'info');
      return;
    }

    // If saved folders are waiting for permission, restore them immediately on click!
    if (pendingRecords.length > 0) {
      await reconnectPendingFolders();
      return;
    }

    void chooseAndAddDirectory();
  }

  document.addEventListener('click', event => {
    const target = event.target;
    const element = target && target.nodeType === 1
      ? target
      : target && target.parentElement;

    const button = element && typeof element.closest === 'function'
      ? element.closest('[data-act="folder"]')
      : null;

    if (button) {
      void folderButtonClick(event);
    }
  }, true);

  async function restoreSavedFolders() {
    markFolderButton();

    if (!supportsSavedFolders()) {
      restoring = false;
      return;
    }

    try {
      savedDirectories = await getSavedDirectories();

      if (!savedDirectories.length) {
        notice(
          'Choose a media folder with the folder button. You can add more folders any time.',
          'info',
          6000
        );
        return;
      }

      const records = getFolderRecords(savedDirectories);
      const accessible = [];
      const needsPrompt = [];

      for (const record of records) {
        try {
          const permission = typeof record.handle.queryPermission === 'function'
            ? await record.handle.queryPermission({ mode: 'read' })
            : 'prompt';

          if (permission === 'granted') {
            accessible.push(record);
          } else {
            needsPrompt.push(record);
          }
        } catch (error) {
          needsPrompt.push(record);
          console.warn(
            'Play Media could not check saved folder permission:',
            record.label,
            error
          );
        }
      }

      pendingRecords = needsPrompt;

      if (accessible.length) {
        await loadDirectories(accessible, true, false);
      }

      if (pendingRecords.length) {
        showReconnectPrompt(pendingRecords.length);
      }
    } catch (error) {
      console.warn('Play Media could not restore saved folders:', error);
      notice(
        'Saved folder information could not be read. You can choose folders again with the folder button.',
        'error',
        6500
      );
    } finally {
      restoring = false;
    }
  }


  // Permanently forget all saved folders so they won't reload next time.
  window.playMediaForgetSavedFolders = async function () {
    await runStoreOperation('readwrite', store => {
      store.delete(MULTI_HANDLE_KEY);
      return store.delete(LEGACY_HANDLE_KEY);
    });

    savedDirectories = [];
    pendingRecords = [];

    const node = document.getElementById('playMediaNotice');
    if (node) {
      node.style.opacity = '0';
      node.style.pointerEvents = 'none';
    }
  };


  // Service-worker registration for the PWA.
  if (
    'serviceWorker' in navigator &&
    (
      location.protocol === 'https:' ||
      location.hostname === 'localhost'
    )
  ) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(error => {
        console.warn('Play Media offline setup failed:', error);
      });
    }, { once: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void restoreSavedFolders();
    }, { once: true });
  } else {
    void restoreSavedFolders();
  }
})();


/*
 * PLAY MEDIA — Floating player switch / reload gesture control
 *
 * Installation:
 *   Append this entire block AFTER the existing media-access.js IIFE.
 *
 * Supported pages:
 *   MediaPlayer1.html and MediaPlayer2.html (case-insensitive filename check).
 *
 * Gestures:
 *   - Tap once: activate the control.
 *   - Tap again while active: move it to the next corner.
 *   - Touch / pen: hold for 450 ms, then drag inward (30 px pre-hold drift tolerance).
 *   - Native long-press context menus and text/drag selection are suppressed on the control.
 *   - Document-level pointer tracking continues the gesture outside the button.
 *   - Mouse: drag immediately; no hold delay.
 *   - Inward vertical drag: switch to the other player.
 *   - Inward horizontal drag: reload the current page.
 *   - Release after the preview appears: perform the selected action.
 *
 * Appearance:
 *   - Monochrome dark / light palette follows the device or browser theme.
 *   - Responsive sizing, safe-area spacing, and reduced-motion support.
 *   - The chosen corner is remembered in localStorage.
 */
(() => {
  'use strict';

  const currentFile = location.pathname.split('/').pop().toLowerCase();
  if (currentFile !== 'mediaplayer1.html' && currentFile !== 'mediaplayer2.html') {
    return;
  }

  // Prevent duplicate controls if this block is accidentally included twice.
  if (document.getElementById('pm-gesture-dock')) return;

  const POSITION_KEY = 'play-media:gesture-position';
  const PAGE_KEY = 'play-media:last-page';

  // Clockwise order, beginning at the bottom-right corner.
  const CORNERS = ['bottom-right', 'bottom-left', 'top-left', 'top-right'];
  const DRAG_THRESHOLD = 52;
  const MOVE_TOLERANCE = 10;
  // Allow normal finger wobble while the long-press timer is running.
  const HOLD_MOVE_TOLERANCE = 30;
  const HOLD_DELAY = 450;
  const ACTIVE_DURATION = 7200;
  const FADE_DURATION = 1050;

  let currentPosition = 'bottom-right';
  let isActive = false;
  let activeTimer = 0;
  let hideTimer = 0;
  let introDimTimer = 0;
  let introHideTimer = 0;
  let pointer = null;

  try {
    const savedPosition = localStorage.getItem(POSITION_KEY);
    if (CORNERS.includes(savedPosition)) currentPosition = savedPosition;
  } catch (_) {
    // Storage may be unavailable in private or restricted browsing contexts.
  }

  const style = document.createElement('style');
  style.id = 'pm-gesture-style';
  style.textContent = `
    #pm-gesture-dock {
      /* Dark monochrome defaults. Light mode overrides these variables below. */
      --pm-text: #f5f5f5;
      --pm-muted: rgba(245,245,245,.68);
      --pm-border: rgba(255,255,255,.22);
      --pm-face-hi: #555555;
      --pm-face: #111111;
      --pm-selected-hi: #777777;
      --pm-selected: #171717;
      --pm-orbit-active: rgba(250,250,250,.96);
      --pm-orbit-rest: rgba(255,255,255,.13);
      --pm-shadow: rgba(0,0,0,.42);
      --pm-focus: #ffffff;

      position: fixed;
      z-index: 2147483000;
      width: clamp(52px, 7vw, 60px);
      height: clamp(52px, 7vw, 60px);
      box-sizing: border-box;
      padding: 0;
      border: 0;
      border-radius: 50%;
      appearance: none;
      -webkit-appearance: none;
      opacity: 0;
      visibility: visible;
      overflow: visible;
      background: transparent;
      color: var(--pm-text);
      line-height: 0;
      cursor: grab;
      touch-action: none;
      -ms-touch-action: none;
      overscroll-behavior: contain;
      user-select: none;
      -webkit-user-select: none;
      -webkit-touch-callout: none;
      -webkit-tap-highlight-color: transparent;
      -webkit-user-drag: none;
      pointer-events: auto;
      transition: opacity .38s ease, transform .24s ease, filter .24s ease;
      filter: drop-shadow(0 7px 22px var(--pm-shadow));
      outline: none;
    }

    #pm-gesture-dock[data-corner="bottom-right"] {
      right: calc(env(safe-area-inset-right, 0px) + 14px);
      bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
    }
    #pm-gesture-dock[data-corner="bottom-left"] {
      left: calc(env(safe-area-inset-left, 0px) + 14px);
      bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
    }
    #pm-gesture-dock[data-corner="top-left"] {
      left: calc(env(safe-area-inset-left, 0px) + 14px);
      top: calc(env(safe-area-inset-top, 0px) + 14px);
    }
    #pm-gesture-dock[data-corner="top-right"] {
      right: calc(env(safe-area-inset-right, 0px) + 14px);
      top: calc(env(safe-area-inset-top, 0px) + 14px);
    }

    #pm-gesture-dock.pm-intro { opacity: .68; }
    #pm-gesture-dock.pm-dimmed { opacity: .20; }
    #pm-gesture-dock.pm-invisible { opacity: 0; }
    #pm-gesture-dock.pm-active,
    #pm-gesture-dock.pm-dragging,
    #pm-gesture-dock.pm-pressed { opacity: 1; }

    @media (hover: hover) and (pointer: fine) {
      #pm-gesture-dock:hover { opacity: 1; }
    }
    #pm-gesture-dock:focus-visible {
      opacity: 1;
      outline: 2px solid var(--pm-focus);
      outline-offset: 5px;
    }
    #pm-gesture-dock:active { cursor: grabbing; }

    #pm-gesture-dock,
    #pm-gesture-dock * {
      -webkit-user-select: none !important;
      user-select: none !important;
      -webkit-touch-callout: none !important;
    }

    #pm-gesture-dock .pm-orbit {
      position: absolute;
      inset: 0;
      border-radius: 50%;
      background: conic-gradient(
        from -90deg,
        var(--pm-orbit-active) var(--pm-progress, 0%),
        var(--pm-orbit-rest) 0
      );
      -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2px), #000 calc(100% - 1px));
      mask: radial-gradient(farthest-side, transparent calc(100% - 2px), #000 calc(100% - 1px));
      pointer-events: none;
    }

    #pm-gesture-dock .pm-face {
      position: absolute;
      inset: 5px;
      display: grid;
      place-items: center;
      border: 1px solid var(--pm-border);
      border-radius: 50%;
      background: radial-gradient(circle at 32% 24%, var(--pm-face-hi), var(--pm-face) 72%);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.16), 0 3px 12px var(--pm-shadow);
      pointer-events: none;
      transition: transform .2s ease, border-color .2s ease, box-shadow .2s ease;
    }

    #pm-gesture-dock .pm-glyph {
      display: block;
      color: var(--pm-text);
      font: 600 23px/1 system-ui, sans-serif;
      transform: translateY(-1px);
      text-shadow: 0 1px 9px rgba(255,255,255,.18);
      pointer-events: none;
    }

    #pm-gesture-dock.pm-hold-ready .pm-face {
      border-color: var(--pm-text);
      box-shadow: 0 0 0 3px rgba(127,127,127,.20), inset 0 1px 0 rgba(255,255,255,.16);
    }
    #pm-gesture-dock.pm-hold-ready .pm-glyph {
      transform: translateY(-1px) scale(1.08);
    }
    #pm-gesture-dock.pm-selected .pm-face {
      background: radial-gradient(circle at 32% 24%, var(--pm-selected-hi), var(--pm-selected) 72%);
      border-color: var(--pm-text);
    }
    #pm-gesture-dock.pm-dragging .pm-face { transform: scale(.94); }

    #pm-gesture-trail {
      position: fixed;
      z-index: 2147482998;
      height: 2px;
      border-radius: 99px;
      transform-origin: 0 50%;
      background: linear-gradient(90deg, rgba(255,255,255,.12), rgba(255,255,255,.92));
      box-shadow: 0 0 12px rgba(127,127,127,.35);
      pointer-events: none;
      display: none;
    }

    #pm-gesture-preview {
      --pm-preview-text: #f5f5f5;
      --pm-preview-muted: rgba(245,245,245,.68);
      --pm-preview-border: rgba(255,255,255,.22);
      --pm-preview-bg: rgba(15,15,15,.96);
      --pm-preview-icon-bg: rgba(255,255,255,.10);
      position: fixed;
      z-index: 2147483001;
      display: flex;
      align-items: center;
      gap: 10px;
      width: max-content;
      max-width: calc(100vw - 16px);
      box-sizing: border-box;
      padding: 10px 12px;
      border: 1px solid var(--pm-preview-border);
      border-radius: 14px;
      color: var(--pm-preview-text);
      background: var(--pm-preview-bg);
      box-shadow: 0 12px 34px rgba(0,0,0,.30), inset 0 1px 0 rgba(255,255,255,.07);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      pointer-events: none;
    }
    #pm-gesture-preview[hidden] { display: none !important; }

    #pm-gesture-preview .pm-preview-icon {
      display: grid;
      place-items: center;
      flex: 0 0 32px;
      width: 32px;
      height: 32px;
      border-radius: 10px;
      color: var(--pm-preview-text);
      background: var(--pm-preview-icon-bg);
      font: 600 19px/1 system-ui, sans-serif;
    }
    #pm-gesture-preview .pm-preview-copy {
      display: grid;
      gap: 3px;
      min-width: 0;
    }
    #pm-gesture-preview strong {
      color: var(--pm-preview-text);
      font: 750 10px/1.2 system-ui, sans-serif;
      letter-spacing: .09em;
      overflow-wrap: anywhere;
    }
    #pm-gesture-preview small {
      color: var(--pm-preview-muted);
      font: 500 10px/1.3 system-ui, sans-serif;
      overflow-wrap: anywhere;
    }

    /* Pure monochrome light theme, following the OS/browser color scheme. */
    @media (prefers-color-scheme: light) {
      #pm-gesture-dock {
        --pm-text: #171717;
        --pm-muted: rgba(23,23,23,.66);
        --pm-border: rgba(0,0,0,.20);
        --pm-face-hi: #ffffff;
        --pm-face: #d9d9d9;
        --pm-selected-hi: #f4f4f4;
        --pm-selected: #bdbdbd;
        --pm-orbit-active: rgba(20,20,20,.92);
        --pm-orbit-rest: rgba(0,0,0,.12);
        --pm-shadow: rgba(0,0,0,.22);
        --pm-focus: #111111;
      }
      #pm-gesture-dock .pm-glyph { text-shadow: 0 1px 7px rgba(0,0,0,.12); }
      #pm-gesture-trail {
        background: linear-gradient(90deg, rgba(0,0,0,.10), rgba(0,0,0,.78));
        box-shadow: 0 0 12px rgba(0,0,0,.18);
      }
      #pm-gesture-preview {
        --pm-preview-text: #171717;
        --pm-preview-muted: rgba(23,23,23,.68);
        --pm-preview-border: rgba(0,0,0,.16);
        --pm-preview-bg: rgba(250,250,250,.97);
        --pm-preview-icon-bg: rgba(0,0,0,.07);
        box-shadow: 0 12px 34px rgba(0,0,0,.16), inset 0 1px 0 rgba(255,255,255,.9);
      }
    }

    /* Keep a barely visible touch target on touch-only screens after fade-out. */
    @media (hover: none) and (pointer: coarse) {
      #pm-gesture-dock.pm-invisible { opacity: .07; }
    }

    @media (max-width: 420px) {
      #pm-gesture-dock {
        width: 54px;
        height: 54px;
      }
      #pm-gesture-preview {
        gap: 8px;
        padding: 9px 10px;
        border-radius: 12px;
      }
      #pm-gesture-preview .pm-preview-icon {
        flex-basis: 29px;
        width: 29px;
        height: 29px;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      #pm-gesture-dock,
      #pm-gesture-dock .pm-face { transition: none; }
    }
  `;
  (document.head || document.documentElement).appendChild(style);

  const dock = document.createElement('button');
  dock.id = 'pm-gesture-dock';
  dock.type = 'button';
  dock.dataset.corner = currentPosition;
  dock.setAttribute(
    'aria-label',
    'Player actions. Tap to activate. Tap again to move. Hold and drag inward to switch player or reload.'
  );
  dock.setAttribute('aria-pressed', 'false');
  dock.title = 'Tap to activate · tap again to move · hold and drag inward for an action';
  dock.draggable = false;

  const orbit = document.createElement('span');
  orbit.className = 'pm-orbit';
  orbit.setAttribute('aria-hidden', 'true');

  const face = document.createElement('span');
  face.className = 'pm-face';

  const glyph = document.createElement('span');
  glyph.className = 'pm-glyph';
  glyph.textContent = '✣';
  glyph.setAttribute('aria-hidden', 'true');

  face.appendChild(glyph);
  dock.append(orbit, face);

  const trail = document.createElement('div');
  trail.id = 'pm-gesture-trail';
  trail.setAttribute('aria-hidden', 'true');

  const preview = document.createElement('div');
  preview.id = 'pm-gesture-preview';
  preview.hidden = true;
  preview.setAttribute('role', 'status');
  preview.setAttribute('aria-live', 'polite');

  const previewIcon = document.createElement('span');
  previewIcon.className = 'pm-preview-icon';
  previewIcon.setAttribute('aria-hidden', 'true');

  const previewCopy = document.createElement('span');
  previewCopy.className = 'pm-preview-copy';

  const previewTitle = document.createElement('strong');
  const previewHint = document.createElement('small');
  previewCopy.append(previewTitle, previewHint);
  preview.append(previewIcon, previewCopy);

  (document.body || document.documentElement).append(trail, preview, dock);

  function clearIntroTimers() {
    clearTimeout(introDimTimer);
    clearTimeout(introHideTimer);
  }

  function scheduleAutoHide() {
    clearTimeout(activeTimer);
    clearTimeout(hideTimer);

    activeTimer = setTimeout(() => {
      isActive = false;
      dock.classList.remove('pm-active');
      dock.classList.add('pm-dimmed');
      dock.setAttribute('aria-pressed', 'false');

      hideTimer = setTimeout(() => {
        if (!isActive) {
          dock.classList.remove('pm-dimmed');
          dock.classList.add('pm-invisible');
        }
      }, FADE_DURATION);
    }, ACTIVE_DURATION);
  }

  function activate() {
    isActive = true;
    clearIntroTimers();
    clearTimeout(hideTimer);
    dock.classList.remove('pm-intro', 'pm-dimmed', 'pm-invisible');
    dock.classList.add('pm-active');
    dock.setAttribute('aria-pressed', 'true');
    scheduleAutoHide();
  }

  function applyPosition() {
    dock.dataset.corner = currentPosition;
    try {
      localStorage.setItem(POSITION_KEY, currentPosition);
    } catch (_) {
      // Position remains usable for this page even if storage is unavailable.
    }
  }

  function cyclePosition() {
    const index = CORNERS.indexOf(currentPosition);
    currentPosition = CORNERS[(index + 1) % CORNERS.length];
    applyPosition();
    activate();
  }

  function handleTap() {
    if (isActive) cyclePosition();
    else activate();
  }

  function getOtherPlayer() {
    return currentFile === 'mediaplayer1.html'
      ? 'MediaPlayer2.html'
      : 'MediaPlayer1.html';
  }

  function executeAction(action) {
    if (action === 'switch') {
      const destination = getOtherPlayer();
      try {
        localStorage.setItem(PAGE_KEY, destination.toLowerCase());
      } catch (_) {
        // Navigation should still work even if storage is unavailable.
      }
      location.assign('./' + destination);
    } else if (action === 'reload') {
      location.reload();
    }
  }

  function setPreview(action, x, y) {
    const switching = action === 'switch';
    const nextPlayer = currentFile === 'mediaplayer1.html' ? 'PLAYER 2' : 'PLAYER 1';

    previewIcon.textContent = switching ? '⇄' : '↻';
    previewTitle.textContent = switching ? 'SWITCH TO ' + nextPlayer : 'RELOAD PAGE';
    previewHint.textContent = switching
      ? 'Release to open the other player'
      : 'Release to reload this page';

    // Reveal first so the actual responsive dimensions can be measured.
    preview.hidden = false;
    const rect = preview.getBoundingClientRect();
    const margin = 8;
    const gap = 18;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;

    let left = x + gap;
    if (left + rect.width > viewportWidth - margin) {
      left = x - rect.width - gap;
    }
    left = Math.max(margin, Math.min(left, viewportWidth - rect.width - margin));

    let top = y - rect.height - gap;
    if (top < margin) top = y + 22;
    top = Math.max(margin, Math.min(top, viewportHeight - rect.height - margin));

    preview.style.left = left + 'px';
    preview.style.top = top + 'px';
  }

  function clearDragVisuals() {
    dock.classList.remove('pm-hold-ready', 'pm-dragging', 'pm-selected', 'pm-pressed');
    dock.removeAttribute('data-action');
    dock.style.setProperty('--pm-progress', '0%');
    glyph.textContent = '✣';
    trail.style.display = 'none';
    preview.hidden = true;
  }

  function onPointerDown(event) {
    // Ignore secondary fingers: one pointer owns the gesture from start to finish.
    if (pointer || event.isPrimary === false) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    if (event.cancelable) event.preventDefault();

    const needsHold = event.pointerType === 'touch' || event.pointerType === 'pen';
    pointer = {
      id: event.pointerId,
      pressX: event.clientX,
      pressY: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      selected: null,
      holdReady: !needsHold,
      holdCancelled: false,
      holdTimer: 0
    };

    dock.classList.add('pm-pressed');

    if (needsHold) {
      const pointerId = event.pointerId;
      pointer.holdTimer = window.setTimeout(() => {
        if (!pointer || pointer.id !== pointerId || pointer.holdCancelled) return;

        // Re-anchor at the finger's current location. Small natural finger drift
        // during the hold will not count as part of the actual drag distance.
        pointer.holdReady = true;
        pointer.startX = pointer.x;
        pointer.startY = pointer.y;
        dock.classList.add('pm-hold-ready');
        dock.style.setProperty('--pm-progress', '20%');
      }, HOLD_DELAY);
    }

    // Pointer capture is preferred, but document-level listeners below also
    // keep the drag working in browsers with incomplete pointer-capture support.
    try {
      dock.setPointerCapture(event.pointerId);
    } catch (_) {
      // Document listeners provide the fallback.
    }
  }

  function onPointerMove(event) {
    if (!pointer || pointer.id !== event.pointerId) return;

    if (event.cancelable) event.preventDefault();

    pointer.x = event.clientX;
    pointer.y = event.clientY;

    const dx = pointer.x - pointer.startX;
    const dy = pointer.y - pointer.startY;
    const distance = Math.hypot(dx, dy);

    // Before the hold completes, tolerate a little finger movement. Larger
    // movement means the user is scrolling/tapping rather than holding here.
    if (!pointer.holdReady) {
      const holdDrift = Math.hypot(
        pointer.x - pointer.pressX,
        pointer.y - pointer.pressY
      );

      if (holdDrift > HOLD_MOVE_TOLERANCE) {
        pointer.holdCancelled = true;
        clearTimeout(pointer.holdTimer);
        dock.classList.remove('pm-hold-ready');
        dock.style.setProperty('--pm-progress', '0%');
      }
      return;
    }

    if (distance > MOVE_TOLERANCE && !pointer.moved) {
      clearTimeout(pointer.holdTimer);
      dock.classList.remove('pm-hold-ready');
      pointer.moved = true;
      activate();
      dock.classList.add('pm-dragging');
    }
    if (!pointer.moved) return;

    const fromRight = currentPosition.endsWith('right');
    const fromBottom = currentPosition.startsWith('bottom');
    const inwardX = fromRight ? -dx : dx;
    const inwardY = fromBottom ? -dy : dy;
    const inwardProgress = Math.max(0, inwardX, inwardY);
    const progress = Math.max(0, Math.min(100, inwardProgress / DRAG_THRESHOLD * 100));
    dock.style.setProperty('--pm-progress', progress + '%');

    let selected = null;
    if (inwardX >= DRAG_THRESHOLD && inwardX >= inwardY) {
      selected = 'reload';
    } else if (inwardY >= DRAG_THRESHOLD) {
      selected = 'switch';
    }

    pointer.selected = selected;
    dock.classList.toggle('pm-selected', !!selected);

    if (selected) {
      dock.dataset.action = selected;
      glyph.textContent = selected === 'switch' ? '⇅' : '↻';
      setPreview(selected, pointer.x, pointer.y);
    } else {
      dock.removeAttribute('data-action');
      glyph.textContent = '✣';
      preview.hidden = true;
    }

    const angle = Math.atan2(dy, dx);
    trail.style.left = pointer.startX + 'px';
    trail.style.top = pointer.startY + 'px';
    trail.style.width = distance + 'px';
    trail.style.transform = 'rotate(' + angle + 'rad)';
    trail.style.display = 'block';
  }

  function onPointerUp(event) {
    if (!pointer || pointer.id !== event.pointerId) return;

    const completed = pointer;
    pointer = null;

    clearTimeout(completed.holdTimer);
    dock.classList.remove('pm-pressed');
    clearDragVisuals();

    if (completed.holdCancelled) return;

    if (completed.moved) {
      if (completed.selected) executeAction(completed.selected);
      else activate();
    } else {
      // A normal tap, or a completed hold without a drag, activates the control.
      handleTap();
    }
  }

  function onPointerCancel(event) {
    if (!pointer || pointer.id !== event.pointerId) return;

    clearTimeout(pointer.holdTimer);
    pointer = null;
    clearDragVisuals();
  }

  function suppressNativeContextMenu(event) {
    // Suppress the Android/Xiaomi long-press menu only for this control or
    // while a gesture that began on this control is in progress.
    if (dock.contains(event.target) || pointer) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
    }
  }

  function suppressNativeDrag(event) {
    if (dock.contains(event.target)) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
    }
  }

  dock.addEventListener('pointerdown', onPointerDown, { passive: false });
  // Listen on document so dragging remains tracked after the finger leaves the
  // 54–60 px button, even where setPointerCapture is unreliable.
  document.addEventListener('pointermove', onPointerMove, { passive: false });
  document.addEventListener('pointerup', onPointerUp, { passive: false });
  document.addEventListener('pointercancel', onPointerCancel, { passive: false });
  // Do not cancel on lostpointercapture: document tracking remains active if a
  // browser releases capture unexpectedly; pointercancel still ends real cancels.

  // Xiaomi/Android browsers can show a native long-press context menu even on
  // custom controls. Cancel it explicitly, rather than relying on CSS alone.
  document.addEventListener('contextmenu', suppressNativeContextMenu, true);
  dock.addEventListener('selectstart', suppressNativeDrag, true);
  dock.addEventListener('dragstart', suppressNativeDrag, true);

  // Native keyboard activation (Enter / Space) remains available.
  dock.addEventListener('click', event => {
    event.preventDefault();
    if (event.detail === 0) handleTap();
  });

  // Intro hint: visible briefly, then dimmed, then nearly invisible.
  dock.classList.add('pm-intro');
  introDimTimer = setTimeout(() => {
    if (!isActive) {
      dock.classList.remove('pm-intro');
      dock.classList.add('pm-dimmed');
    }
  }, 2200);

  introHideTimer = setTimeout(() => {
    if (!isActive) {
      dock.classList.remove('pm-intro', 'pm-dimmed');
      dock.classList.add('pm-invisible');
    }
  }, 4700);

  // Clear pending timers when this page is being discarded or placed in the BFCache.
  window.addEventListener('pagehide', () => {
    clearIntroTimers();
    clearTimeout(activeTimer);
    clearTimeout(hideTimer);
    if (pointer) {
      clearTimeout(pointer.holdTimer);
      pointer = null;
    }
  }, { once: true });
})();


/* ---------- FORCE PITCH PRESERVATION OFF ---------- */
(() => {
    'use strict';

    const processedMedia = new WeakSet();

    function disablePitchPreservation(media) {
        if (!(media instanceof HTMLMediaElement)) return;
        if (processedMedia.has(media)) return;

        processedMedia.add(media);

        const forcePitchOff = () => {
            try {
                if ('preservesPitch' in media)
                    media.preservesPitch = false;

                if ('webkitPreservesPitch' in media)
                    media.webkitPreservesPitch = false;

                if ('mozPreservesPitch' in media)
                    media.mozPreservesPitch = false;
            } catch (error) {
                console.warn('Could not disable pitch preservation:', error);
            }
        };

        // Disable immediately.
        forcePitchOff();

        // Keep it disabled when playback metadata or speed changes.
        media.addEventListener('loadedmetadata', forcePitchOff);
        media.addEventListener('ratechange', forcePitchOff);
    }

    function scanMedia(root) {
        if (root instanceof HTMLMediaElement)
            disablePitchPreservation(root);

        if (root && typeof root.querySelectorAll === 'function') {
            root.querySelectorAll('audio, video')
                .forEach(disablePitchPreservation);
        }
    }

    // Handle media elements already on the page.
    scanMedia(document);

    // Handle media elements added later.
    const observer = new MutationObserver(records => {
        records.forEach(record => {
            record.addedNodes.forEach(scanMedia);
        });
    });

    observer.observe(document.documentElement, {
        childList: true,
        subtree: true
    });

    // Optional manual re-check.
    window.disablePitchPreservation = () => scanMedia(document);

})();
