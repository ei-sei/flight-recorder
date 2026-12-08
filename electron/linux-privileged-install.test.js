import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildRpmInstallCommand,
  buildAptInstallCommand,
  runPrivileged,
  installLinuxPackageAsync,
} from "./linux-privileged-install.js";

function fakeLogger() {
  const lines = [];
  return { lines, info: (m) => lines.push(`info: ${m}`), warn: (m) => lines.push(`warn: ${m}`) };
}

// A stub standing in for the electron-updater instance passed in from
// updater.js - only the bits installLinuxPackageAsync/runPrivileged
// actually touch.
function fakeUpdater(overrides = {}) {
  return {
    _logger: fakeLogger(),
    app: { name: "Flight recorder", relaunch: () => {}, quit: () => {} },
    installerPath: "/tmp/fake-update.rpm",
    isRunningAsRoot: () => false,
    sanitizeEnvPath: (p) => p,
    sudoWithArgs: () => ["pkexec", "--disable-internal-agent"],
    detectPackageManager: () => "dnf",
    hasCommand: () => true,
    constructor: { name: "RpmUpdater" },
    ...overrides,
  };
}

test("buildRpmInstallCommand matches electron-updater's RpmUpdater flags per package manager", () => {
  assert.deepEqual(buildRpmInstallCommand("dnf", "/x.rpm"), ["dnf", "install", "--nogpgcheck", "-y", "/x.rpm"]);
  assert.deepEqual(buildRpmInstallCommand("yum", "/x.rpm"), ["yum", "install", "--nogpgcheck", "-y", "/x.rpm"]);
  assert.deepEqual(buildRpmInstallCommand("zypper", "/x.rpm"), [
    "zypper",
    "--non-interactive",
    "--no-refresh",
    "install",
    "--allow-unsigned-rpm",
    "-f",
    "/x.rpm",
  ]);
  assert.deepEqual(buildRpmInstallCommand("rpm", "/x.rpm"), ["rpm", "-Uvh", "--replacepkgs", "--replacefiles", "--nodeps", "/x.rpm"]);
});

test("buildRpmInstallCommand refuses an unsupported package manager", () => {
  assert.throws(() => buildRpmInstallCommand("snap", "/x.rpm"), /not supported/);
});

test("buildAptInstallCommand matches electron-updater's DebUpdater apt flags", () => {
  assert.deepEqual(buildAptInstallCommand("/x.deb"), [
    "apt",
    "install",
    "-y",
    "--allow-unauthenticated",
    "--allow-downgrades",
    "--allow-change-held-packages",
    "/x.deb",
  ]);
});

test("runPrivileged runs the command directly as root, with no sudo wrapping", async () => {
  const updater = fakeUpdater({ isRunningAsRoot: () => true });
  await runPrivileged(updater, ["true"]);
  assert.ok(updater._logger.lines.some((l) => l.includes("Running as root")));
});

test("runPrivileged rejects when the command exits non-zero", async () => {
  const updater = fakeUpdater({ isRunningAsRoot: () => true });
  await assert.rejects(runPrivileged(updater, ["false"]), /exited with code 1/);
});

test("runPrivileged wraps a non-root command through pkexec, not sudo's quoted form", async () => {
  // echo stands in for pkexec here - asserts the wrapping logic runs and
  // resolves, without this test ever invoking a real privilege-escalation
  // tool or asking for a password.
  const updater = fakeUpdater({ sudoWithArgs: () => ["echo", "--disable-internal-agent"] });
  await runPrivileged(updater, ["true"]);
  assert.ok(updater._logger.lines.some((l) => l.includes("using sudo to install: echo")));
});

// Exercising the full success path (relaunch + quit) would mean actually
// running a real "dnf"/"apt" install, which varies by machine and isn't
// safe to invoke from a unit test. This instead asserts the safety property
// that matters most: a failed install never relaunches or quits the app.
test("installLinuxPackageAsync doesn't relaunch or quit when the install fails", async () => {
  let relaunched = false;
  let quit = false;
  const updater = fakeUpdater({ detectPackageManager: () => "unknown-pm" });
  updater.app.relaunch = () => {
    relaunched = true;
  };
  updater.app.quit = () => {
    quit = true;
  };
  await assert.rejects(installLinuxPackageAsync(updater), /not supported/);
  assert.equal(relaunched, false);
  assert.equal(quit, false);
});

test("installLinuxPackageAsync refuses when there's no installer path", async () => {
  const updater = fakeUpdater({ installerPath: null });
  await assert.rejects(installLinuxPackageAsync(updater), /No update filepath/);
});
