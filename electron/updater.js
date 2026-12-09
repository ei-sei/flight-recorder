// Update checks and installs, through electron-updater and the app's GitHub
// releases - one of the only two things in the app that use the network.
//
// electron-updater trusts whatever the release's latest*.yml says a download
// should hash to. Those files aren't signed, so every release also carries
// update-manifest.json, signed in CI with the key the Tauri builds' updater
// used. An update is only downloaded once its file list matches that signed
// manifest, which is what the download is then checked against.

import { app, shell, BrowserWindow } from "electron";
import updaterPkg from "electron-updater";
import pkg from "../package.json" with { type: "json" };

import { verifyUpdateInfo } from "./update-manifest.js";

const { autoUpdater } = updaterPkg;

const RELEASES_URL = "https://github.com/ei-sei/flight-recorder/releases";

// minisign key AB005F32653B653B - the same public key tauri.conf.json held.
// A test build can carry its own (package.json "updatePublicKey", set at
// build time and sealed in the app archive with everything else).
const PUBLIC_KEY = pkg.updatePublicKey ?? "RWQ7ZTtlMl8Aq8gSomA72oSj54y+bnXqRTQP8bdU823WejVdmues2pfP";

// Where a version's signed manifest lives. Overridable the same way, so a
// test build can point at a local server.
function manifestBase(version) {
  return pkg.updateManifestBase ?? `${RELEASES_URL}/download/v${version}/`;
}

export function createUpdater() {
  autoUpdater.autoDownload = false;
  // Only ever installed when the user says so, from the update dialog.
  autoUpdater.autoInstallOnAppQuit = false;
  let verifiedVersion = null;

  return {
    // Resolves to null when up to date, { version } when there's an update,
    // or { disabled: reason } when this copy doesn't update at all - running
    // from source isn't a failure, and shouldn't be reported as one.
    async check() {
      if (!app.isPackaged) {
        return { disabled: "Updates are checked in the installed app, not when running from source." };
      }
      const result = await autoUpdater.checkForUpdates();
      if (!result?.isUpdateAvailable) return null;
      await verifyUpdateInfo(result.updateInfo, {
        publicKey: PUBLIC_KEY,
        base: manifestBase(result.updateInfo.version),
      });
      verifiedVersion = result.updateInfo.version;
      return { version: verifiedVersion };
    },

    // onProgress, when given, is called with { percent, transferred, total }
    // while the download runs, then once more with { installing: true } right
    // before the window goes away - the same shape downloadModel() uses for
    // the speech model, so the renderer drives both with one progress dialog.
    // Without this the renderer had nothing to show for the whole download,
    // which is most of what made an update "look like it crashed" - a window
    // that's visibly doing nothing, then vanishes outright a while later.
    async install(onProgress) {
      if (!verifiedVersion) throw new Error("Check for updates first.");
      // Installing in place on macOS needs an Apple-signed app, which this
      // isn't yet - so the download page opens instead.
      if (process.platform === "darwin") {
        await shell.openExternal(`${RELEASES_URL}/latest`);
        return;
      }
      const onDownloadProgress = (progress) => {
        onProgress?.({ percent: Math.round(progress.percent), transferred: progress.transferred, total: progress.total });
      };
      autoUpdater.on("download-progress", onDownloadProgress);
      try {
        await autoUpdater.downloadUpdate();
      } finally {
        autoUpdater.removeListener("download-progress", onDownloadProgress);
      }
      // Only an AppImage needs the window gone and the lock released before
      // quitAndInstall() - that updater starts the new process *itself*,
      // before this one has quit, which would otherwise find the single-
      // instance lock still held and quit straight away, leaving no app
      // running at all. A .deb/.rpm install is nothing like that: it shells
      // out to dnf/apt (via pkexec - a real password prompt) and only calls
      // app.relaunch() once that finishes, so there's no pre-quit race to
      // protect against. Destroying the window first there just made an
      // install that can take a while, and can need a password typed into a
      // system dialog, look exactly like the app had crashed - gone, with
      // nothing left on screen explaining why.
      const isAppImage = Boolean(process.env.APPIMAGE);
      onProgress?.({
        installing: true,
        // The pkexec/sudo prompt is a real system dialog - easy to miss if
        // nothing warned it was coming, since the window behind it stops
        // responding (the install itself blocks this process) until it's
        // answered.
        message: isAppImage
          ? undefined
          : "Installing update… you may be asked for your password to finish installing it.",
      });
      if (isAppImage) {
        // main.js's own "window-all-closed" handler normally calls
        // app.quit() once every window is gone - which destroying them here
        // would trigger immediately, racing quitAndInstall()'s own install-
        // then-quit sequence (BaseUpdater.quitAndInstall() replaces the file
        // and spawns the new process *synchronously*, then quits on a later
        // tick). Losing that race meant this app.quit() could tear the
        // process down before the new one was ever spawned - closed, and
        // never reopened. Setting this flag first tells that handler to
        // stand down, so quitAndInstall() is the only thing that quits the
        // app from here on.
        app.isQuittingForUpdate = true;
        setImmediate(() => {
          for (const win of BrowserWindow.getAllWindows()) win.destroy();
          app.releaseSingleInstanceLock();
          autoUpdater.quitAndInstall(true, true);
        });
      } else {
        // Left running (and visible) through the install - see above. Once
        // it's done, quitAndInstall() calls app.relaunch() then app.quit()
        // itself, which closes this window normally.
        autoUpdater.quitAndInstall(true, true);
      }
    },
  };
}
