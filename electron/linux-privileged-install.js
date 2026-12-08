// Installs a downloaded .deb/.rpm without blocking the main process.
//
// electron-updater's own RpmUpdater/DebUpdater.doInstall() runs the whole
// privileged install (pkexec + dnf/apt, including the password prompt) via
// Node's spawnSync - a blocking call. That freezes this process's event
// loop for as long as the install takes, so the window stops answering the
// compositor's pings and the OS shows "Not Responding" - alarming, even
// though the install always finishes correctly once it returns.
//
// This reimplements just the command execution as async spawn instead,
// while reusing electron-updater's own instance methods for every part of
// privilege-escalation detection (isRunningAsRoot, sudoWithArgs,
// detectPackageManager, the sanitised installerPath getter) - those are
// plain public methods on the LinuxUpdater instance electron-updater hands
// us, not reimplemented here. Only the per-package-manager command lists
// below and the sudo-wrapping logic are duplicated, mirroring
// RpmUpdater/DebUpdater/LinuxUpdater in node_modules/electron-updater/out/
// *.js - if those files' install logic ever changes on a dependency bump,
// this needs re-diffing against them.
import { spawn } from "node:child_process";

// Pure command builders - no execution, so these are unit-testable without
// touching a real package manager. Mirrors RpmUpdater.installWithCommandRunner.
export function buildRpmInstallCommand(packageManager, installerPath) {
  if (packageManager === "zypper") {
    return ["zypper", "--non-interactive", "--no-refresh", "install", "--allow-unsigned-rpm", "-f", installerPath];
  }
  if (packageManager === "dnf") return ["dnf", "install", "--nogpgcheck", "-y", installerPath];
  if (packageManager === "yum") return ["yum", "install", "--nogpgcheck", "-y", installerPath];
  if (packageManager === "rpm") return ["rpm", "-Uvh", "--replacepkgs", "--replacefiles", "--nodeps", installerPath];
  throw new Error(`Package manager ${packageManager} not supported`);
}

// Mirrors DebUpdater.installWithCommandRunner's "apt" branch. The "dpkg"
// branch isn't a single command (it falls back to apt-get on failure), so
// installDeb below builds and runs that one inline instead.
export function buildAptInstallCommand(installerPath) {
  return ["apt", "install", "-y", "--allow-unauthenticated", "--allow-downgrades", "--allow-change-held-packages", installerPath];
}

function spawnAsyncLog(logger, cmd, args, env) {
  logger.info(`Executing: ${cmd} with args: ${args}`);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, shell: true });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command ${cmd} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

// Mirrors LinuxUpdater.runCommandWithSudoIfNeeded, async instead of sync.
export function runPrivileged(updater, commandWithArgs) {
  const logger = updater._logger;
  const env = { ...process.env, PATH: updater.sanitizeEnvPath(process.env.PATH ?? "") };
  if (updater.isRunningAsRoot()) {
    logger.info("Running as root, no need to use sudo");
    return spawnAsyncLog(logger, commandWithArgs[0], commandWithArgs.slice(1), env);
  }
  const safeName = updater.app.name.replace(/["`$\\!\n\r;|&<>(){}*?[\]#~]/g, "");
  const installComment = `"${safeName} would like to update"`;
  const sudo = updater.sudoWithArgs(installComment);
  logger.info(`Running as non-root user, using sudo to install: ${sudo}`);
  const wrapper = /pkexec/i.test(sudo[0]) || sudo[0] === "sudo" ? "" : `"`;
  return spawnAsyncLog(
    logger,
    sudo[0],
    [...(sudo.length > 1 ? sudo.slice(1) : []), `${wrapper}/bin/bash`, "-c", `'${commandWithArgs.join(" ")}'${wrapper}`],
    env
  );
}

async function installRpm(updater, installerPath) {
  const packageManager = updater.detectPackageManager(["zypper", "dnf", "yum", "rpm"]);
  if (packageManager === "rpm") updater._logger.warn("Installing with rpm only (no dependency resolution).");
  return runPrivileged(updater, buildRpmInstallCommand(packageManager, installerPath));
}

async function installDeb(updater, installerPath) {
  if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
    throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.");
  }
  const packageManager = updater.detectPackageManager(["dpkg", "apt"]);
  if (packageManager === "dpkg") {
    try {
      await runPrivileged(updater, ["dpkg", "-i", installerPath]);
    } catch (error) {
      updater._logger.warn(error.message ?? error);
      updater._logger.warn("dpkg installation failed, trying to fix broken dependencies with apt-get");
      await runPrivileged(updater, ["apt-get", "install", "-f", "-y"]);
    }
    return;
  }
  if (packageManager === "apt") {
    updater._logger.warn("Using apt to install a local .deb. This may fail for unsigned packages unless properly configured.");
    return runPrivileged(updater, buildAptInstallCommand(installerPath));
  }
  throw new Error(`Package manager ${packageManager} not supported`);
}

// Installs the already-downloaded .deb/.rpm without blocking this process,
// then relaunches and quits - the same end state as electron-updater's own
// quitAndInstall(true, true), just reached without spawnSync freezing the
// window for however long that takes.
export async function installLinuxPackageAsync(updater) {
  const installerPath = updater.installerPath;
  if (installerPath == null) throw new Error("No update filepath provided, can't install");

  if (updater.constructor.name === "DebUpdater") {
    await installDeb(updater, installerPath);
  } else {
    await installRpm(updater, installerPath);
  }
  updater.app.relaunch();
  updater.app.quit();
}
