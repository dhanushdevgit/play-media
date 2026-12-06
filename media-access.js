/* Play Media: remembered media-folder access + service-worker registration.
   Read-only File System Access API integration.
   The browser can access only folders the user explicitly selects. */
(() => {
  'use strict';

  const DB_NAME = 'play-media-local-library';
  const DB_VERSION = 1; // Keep version 1 to preserve existing saved handles.
  const STORE_NAME = 'handles';
  const HANDLE_KEY = 'media-folder';

  const MEDIA_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba|mp4|m4v|webm|mov|ogv|mkv|srt|vtt)$/i;

  const DIRECTORY_SCAN_CONCURRENCY = 4;
  const FILE_READ_CONCURRENCY = 8;
  const SCAN_PROGRESS_INTERVAL = 8;
  const FILE_PROGRESS_INTERVAL = 50;

  let savedDirectory = null;
  let busy = false;
  let restoring = true;
  let needsNewFolder = false;

  function supportsSavedFolders() {
    const secure = window.isSecureContext ||
      location.protocol === 'https:' ||
      location.hostname === 'localhost';

    return secure && typeof window.showDirectoryPicker === 'function';
  }

  function formatNumber(value) {
    return Number(value || 0).toLocaleString();
  }

  function notice(message, type = 'info', timeout = 4200) {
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
        pointerEvents: 'none'
      });

      (document.body || document.documentElement).appendChild(node);
    }

    node.textContent = message;
    node.style.background = type === 'error'
      ? '#f3dddd'
      : type === 'success'
        ? '#dff1e5'
        : '#f4f5f6';

    node.style.color = '#111318';
    node.style.opacity = '1';

    clearTimeout(node._hideTimer);

    node._hideTimer = setTimeout(() => {
      node.style.opacity = '0';
    }, timeout);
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

  // All IndexedDB operations close their connection on success or failure.
  async function runStoreOperation(mode, createRequest) {
    const db = await openDb();

    return new Promise((resolve, reject) => {
      let transaction;
      let request;
      let result;
      let settled = false;

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;

        try {
          db.close();
        } catch (_) {}

        callback(value);
      };

      try {
        transaction = db.transaction(STORE_NAME, mode);
        request = createRequest(transaction.objectStore(STORE_NAME));

        if (request) {
          request.onsuccess = () => {
            result = request.result;
          };

          request.onerror = () => {
            finish(
              reject,
              request.error || new Error('Local folder storage request failed')
            );
          };
        }

        transaction.oncomplete = () => finish(resolve, result);

        transaction.onerror = () => {
          finish(
            reject,
            transaction.error || new Error('Local folder storage transaction failed')
          );
        };

        transaction.onabort = () => {
          finish(
            reject,
            transaction.error || new Error('Local folder storage transaction was cancelled')
          );
        };
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  function getSavedDirectory() {
    return runStoreOperation(
      'readonly',
      store => store.get(HANDLE_KEY)
    );
  }

  function saveDirectory(handle) {
    return runStoreOperation(
      'readwrite',
      store => store.put(handle, HANDLE_KEY)
    );
  }

  function markFolderButton() {
    const button = document.querySelector('[data-act="folder"]');
    if (!button) return;

    const supported = supportsSavedFolders();

    button.title = supported
      ? 'Load your remembered media folder or choose another folder'
      : 'Choose a media folder';

    button.setAttribute(
      'aria-label',
      supported
        ? 'Load remembered media folder or choose another folder'
        : 'Choose media folder'
    );
  }

  function wakeWorkers(waitingWorkers) {
    for (const wake of waitingWorkers) {
      wake();
    }

    waitingWorkers.clear();
  }

  // Traverse folders with a shared queue.
  // A cursor avoids repeated Array.shift() work.
  async function collectFileEntries(rootDirectory, onProgress) {
    const directoryQueue = [
      { directory: rootDirectory, path: '' }
    ];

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
              const relativePath = task.path
                ? `${task.path}/${entry.name}`
                : entry.name;

              if (entry.kind === 'directory') {
                directoryQueue.push({
                  directory: entry,
                  path: relativePath
                });

                wakeWorkers(waitingWorkers);
              } else if (
                entry.kind === 'file' &&
                MEDIA_EXT.test(entry.name)
              ) {
                fileEntries.push({
                  entry,
                  relativePath
                });
              }
            }

            scannedDirectories++;

            if (
              onProgress &&
              scannedDirectories % SCAN_PROGRESS_INTERVAL === 0
            ) {
              onProgress(scannedDirectories, directoryQueue.length);
            }
          } catch (error) {
            if (!task.path) {
              // A root-folder failure means the selected library cannot be scanned.
              fatalError = error;
            } else {
              skippedDirectories++;

              console.warn(
                'Play Media skipped an unreadable subfolder:',
                task.path,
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

    // Start the full worker pool; the root queue grows as subfolders are discovered.
    const workerCount = DIRECTORY_SCAN_CONCURRENCY;

    await Promise.all(
      Array.from(
        { length: workerCount },
        () => scanWorker()
      )
    );

    if (fatalError) throw fatalError;

    fileEntries.sort((a, b) =>
      a.relativePath.localeCompare(
        b.relativePath,
        undefined,
        {
          numeric: true,
          sensitivity: 'base'
        }
      )
    );

    return {
      fileEntries,
      skippedDirectories,
      scannedDirectories
    };
  }

  function attachRelativePath(file, relativePath) {
    try {
      Object.defineProperty(file, 'webkitRelativePath', {
        configurable: true,
        value: relativePath
      });
    } catch (_) {
      try {
        file.webkitRelativePath = relativePath;
      } catch (_) {}
    }

    return file;
  }

  // Resolve File objects concurrently while retaining their sorted order.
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

          files[index] = attachRelativePath(
            file,
            item.relativePath
          );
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
      Array.from(
        { length: workerCount },
        () => fileWorker()
      )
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

    input.dispatchEvent(
      new Event('change', { bubbles: true })
    );
  }

  async function loadDirectory(handle, automatic = false) {
    if (busy) {
      notice('Your media folder is already loading.', 'info');
      return false;
    }

    busy = true;

    try {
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

      notice(`Scanning “${handle.name}”…`, 'info', 30000);

      const scan = await collectFileEntries(
        handle,
        (done) => {
          notice(
            `Scanning folders… ${formatNumber(done)} checked`,
            'info',
            30000
          );
        }
      );

      if (!scan.fileEntries.length) {
        notice(
          `No supported media or subtitle files were found in “${handle.name}”.`,
          'error',
          6000
        );

        return false;
      }

      notice(
        `Found ${formatNumber(scan.fileEntries.length)} files. Preparing your library…`,
        'info',
        30000
      );

      const result = await materializeFiles(
        scan.fileEntries,
        (done, total) => {
          notice(
            `Preparing library… ${formatNumber(done)} / ${formatNumber(total)}`,
            'info',
            30000
          );
        }
      );

      if (!result.files.length) {
        notice(
          'The folder was found, but none of its files could be read. Reconnect the folder and try again.',
          'error',
          6500
        );

        return false;
      }

      sendFilesToExistingPlayer(result.files, automatic);

      let message =
        `${formatNumber(result.files.length)} files loaded from “${handle.name}”.`;

      const skipped =
        result.skippedFiles + scan.skippedDirectories;

      if (skipped) {
        message +=
          ` ${formatNumber(skipped)} item${skipped === 1 ? '' : 's'} skipped.`;
      }

      notice(message, 'success', 5200);
      return true;
    } catch (error) {
      console.error('Play Media folder load failed:', error);

      notice(
        error && error.message
          ? `Could not load that folder: ${error.message}`
          : 'Could not read that folder. Choose it again and retry.',
        'error',
        6500
      );

      return false;
    } finally {
      busy = false;
    }
  }

  async function chooseNewDirectory() {
    // Call the picker before the first await so the click's user activation is preserved.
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

      const permission =
        typeof handle.queryPermission === 'function'
          ? await handle.queryPermission({ mode: 'read' })
          : 'granted';

      if (permission !== 'granted') {
        notice(
          'Read access was not granted for that folder.',
          'error'
        );

        return;
      }

      // Keep the previous saved handle until the new handle has been selected.
      savedDirectory = handle;
      needsNewFolder = false;

      let remembered = true;

      try {
        await saveDirectory(handle);
      } catch (error) {
        remembered = false;

        console.warn(
          'Play Media could not remember this folder:',
          error
        );
      }

      const loaded = await loadDirectory(handle, false);

      if (loaded && !remembered) {
        notice(
          'Media loaded, but browser storage could not remember this folder for next time.',
          'info',
          6500
        );
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return;

      console.error('Play Media folder selection failed:', error);

      notice(
        'Folder access could not be opened or saved in this browser. Try choosing it again.',
        'error',
        6500
      );
    }
  }

  async function folderButtonClick(event) {
    // Keep the original webkitdirectory fallback in browsers without this API.
    if (!supportsSavedFolders()) {
      markFolderButton();
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (restoring) {
      notice('Checking your saved media folder…', 'info');
      return;
    }

    if (busy) {
      notice('Your media folder is still loading.', 'info');
      return;
    }

    // After a denied/expired permission, the next deliberate tap opens a fresh picker.
    if (!savedDirectory || needsNewFolder) {
      void chooseNewDirectory();
      return;
    }

    try {
      // This permission request is initiated directly by the folder-button gesture.
      const permissionPromise =
        typeof savedDirectory.requestPermission === 'function'
          ? savedDirectory.requestPermission({ mode: 'read' })
          : typeof savedDirectory.queryPermission === 'function'
            ? savedDirectory.queryPermission({ mode: 'read' })
            : Promise.resolve('prompt');

      const permission = await permissionPromise;

      if (permission === 'granted') {
        await loadDirectory(savedDirectory, false);
        return;
      }

      needsNewFolder = true;

      notice(
        'Folder access was not granted. Tap the folder button again to choose a different folder.',
        'info',
        6500
      );
    } catch (error) {
      if (error && error.name === 'AbortError') return;

      console.warn(
        'Play Media could not reconnect the saved folder:',
        error
      );

      needsNewFolder = true;

      notice(
        'The remembered folder is unavailable. Tap the folder button again to choose another folder.',
        'info',
        6500
      );
    }
  }

  document.addEventListener('click', event => {
    const target = event.target;

    const button =
      target && typeof target.closest === 'function'
        ? target.closest('[data-act="folder"]')
        : null;

    if (button) {
      void folderButtonClick(event);
    }
  }, true);

  async function restoreSavedFolder() {
    markFolderButton();

    if (!supportsSavedFolders()) {
      restoring = false;
      return;
    }

    try {
      savedDirectory = await getSavedDirectory();

      if (!savedDirectory) {
        notice(
          'Use the folder button to choose a media folder. Play Media can remember that folder for next time.',
          'info',
          6000
        );

        return;
      }

      const permission =
        typeof savedDirectory.queryPermission === 'function'
          ? await savedDirectory.queryPermission({ mode: 'read' })
          : 'prompt';

      if (permission === 'granted') {
        await loadDirectory(savedDirectory, true);
      } else {
        notice(
          `Saved folder “${savedDirectory.name}” needs access. Tap the folder button to reconnect or choose another folder.`,
          'info',
          6500
        );
      }
    } catch (error) {
      console.warn(
        'Play Media could not restore the saved folder:',
        error
      );

      savedDirectory = null;
      needsNewFolder = true;

      notice(
        'Saved folder access is unavailable. Tap the folder button to choose a folder again.',
        'error',
        6000
      );
    } finally {
      restoring = false;
    }
  }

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
        console.warn(
          'Play Media offline setup failed:',
          error
        );
      });
    }, { once: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        void restoreSavedFolder();
      },
      { once: true }
    );
  } else {
    void restoreSavedFolder();
  }
})();
