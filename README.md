# Play Media — PWA setup

This folder is the complete GitHub Pages-ready app. It includes your two original player pages with the PWA additions, plus the launcher, manifest, offline service worker, remembered-folder helper, and logo files.

## 1. Upload to GitHub

1. Create a repository, for example `play-media`.
2. Upload **the contents of this folder** to the repository's top level (so `index.html`, `MediaPlayer1.html`, and `MediaPlayer2.html` are at the repository root, not inside another nested folder).
3. Open **Settings → Pages**.
4. Under Build and deployment, choose **Deploy from a branch**, select `main` and `/(root)`, then save.
5. Open the GitHub Pages URL over HTTPS once deployment is complete.

`index.html` is the PWA launch entry. On the first launch it opens `MediaPlayer1.html`. Each player page remembers itself, so the next app launch opens whichever page was visited last. The two player pages do not contain links or buttons to switch between one another; enter the other page URL manually.

## 2. Install as an app

Open the GitHub Pages URL in a supported browser and use its **Install app / Add to Home Screen** command. The manifest requests fullscreen display where the browser supports it, with standalone as a fallback.

The browser's URL/navigation controls are hidden in an installed app. Actual immersive fullscreen and hiding operating-system status/navigation bars depend on the browser and device; a web app cannot force every device to hide system UI. The existing in-player fullscreen control can also request fullscreen after a user tap.

## 3. Remember a media folder

Use the existing folder button in either player page once and select a folder containing your music/videos. In browsers that support the File System Access API, Play Media stores the selected **directory handle** in IndexedDB and automatically reloads supported media from that folder on later visits while read permission remains granted.

Important limitations:

- The browser does not grant silent, permanent access to the entire device. The user chooses a folder and grants read access.
- Permission can be revoked or may need confirmation again after a browser/session/device change. When that happens, tap the folder button to reconnect the saved folder.
- Remembered folder access requires a secure context (GitHub Pages HTTPS) and a browser with `showDirectoryPicker()` and IndexedDB support. This is best supported in Chromium-based browsers. Other browsers retain the original manual folder picker but may not auto-restore a folder.
- Choose a dedicated media folder; the app scans its subfolders too.
- This is access to files, not microphone or camera permission. The app does not upload your local media to GitHub or a server.

## 4. Offline behavior

The service worker caches the app shell (both HTML pages, launcher, manifest, logo and helper script). After the first successful online visit, the app shell can open offline. Your selected media files remain on your device and are read locally from the folder handle; they are not copied into the service-worker cache. Online-only extras such as Google Fonts and optional CDN libraries may be unavailable offline, but the player pages include system-font fallbacks and their core player UI is local.

## Files

- `index.html` — launch redirect to the last-used page
- `MediaPlayer1.html`, `MediaPlayer2.html` — your two players
- `manifest.webmanifest` — app name, icons and display mode
- `sw.js` — offline app-shell cache
- `media-access.js` — saved-folder access and service-worker registration
- `logo.svg`, `icons/` — logo and PWA icons
