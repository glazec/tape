import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];
const packageRoot = join(process.cwd(), "mac", "LocalRecorder");
const bundlerPath = join(packageRoot, "script", "bundle_node_runtime.sh");

/** The recorder entry point and its window and permission views. */
function readRecorderViewSource() {
  return ["MeetingNoteLocalRecorderApp.swift", "RecorderMenuView.swift", "RecorderPermissionSettings.swift"]
    .map((file) =>
      readFileSync(
        join(packageRoot, "Sources", "MeetingNoteLocalRecorder", file),
        "utf8",
      ),
    )
    .join("\n");
}

describe("local recorder app packaging", () => {
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.each(["", "   ", "not-a-dsn"])("rejects release packaging without a valid Sentry DSN: %j", (dsn) => {
    expect(() => execFileSync("bash", [join(packageRoot, "script", "build_and_run.sh"), "--package"], {
      env: { ...process.env, BUILD_CONFIGURATION: "release", SENTRY_DSN: dsn, NEXT_PUBLIC_SENTRY_DSN: "" },
      stdio: "pipe",
    })).toThrow("Release builds require a valid HTTPS SENTRY_DSN");
  });

  it.each([
    ["debug", "Tape Desktop Dev|tech.inevitable.meeting-note.local-recorder.dev|MeetingNoteLocalRecorderDev|meetingnote-local-recorder-dev|false"],
    ["release", "Tape Desktop|tech.inevitable.meeting-note.local-recorder|MeetingNoteLocalRecorder|meetingnote-local-recorder|true"],
  ])("separates %s app identity before any build side effects", (configuration, expected) => {
    const script = readFileSync(join(packageRoot, "script", "build_and_run.sh"), "utf8");
    const setup = script.slice(0, script.indexOf('SENTRY_DSN='));
    const output = execFileSync("bash", ["-c", setup + '\nprintf "%s|%s|%s|%s|%s" "$APP_DISPLAY_NAME" "$BUNDLE_ID" "$APP_NAME" "$LOGIN_SCHEME" "$AUTOMATIC_UPDATES"'], {
      env: { ...process.env, BUILD_CONFIGURATION: configuration }, encoding: "utf8",
    });
    expect(output).toBe(expected);
  });

  it("bundles a checksum verified official Node runtime", () => {
    const root = makeTemporaryDirectory();
    const version = "v24.18.0";
    const archiveName = `node-${version}-darwin-arm64.tar.gz`;
    const extractedRoot = join(root, `node-${version}-darwin-arm64`);
    const distRoot = join(root, "dist", version);
    const destination = join(root, "app-node");
    const fakeNode = join(extractedRoot, "bin", "node");

    mkdirSync(join(extractedRoot, "bin"), { recursive: true });
    mkdirSync(distRoot, { recursive: true });
    writeFileSync(fakeNode, "#!/bin/sh\necho bundled-node\n");
    writeFileSync(join(extractedRoot, "LICENSE"), "Node.js test license\n");
    chmodSync(fakeNode, 0o755);
    execFileSync("tar", ["-czf", join(distRoot, archiveName), "-C", root, `node-${version}-darwin-arm64`]);
    const checksum = execFileSync("shasum", ["-a", "256", join(distRoot, archiveName)], {
      encoding: "utf8",
    }).split(/\s+/)[0];
    writeFileSync(join(distRoot, "SHASUMS256.txt"), `${checksum}  ${archiveName}\n`);

    execFileSync("bash", [bundlerPath, destination], {
      env: {
        ...process.env,
        MEETING_NOTE_NODE_ARCH: "arm64",
        MEETING_NOTE_NODE_CACHE_DIR: join(root, "cache"),
        MEETING_NOTE_NODE_DIST_BASE_URL: `file://${join(root, "dist")}`,
        MEETING_NOTE_NODE_VERSION: version,
      },
    });

    expect(
      execFileSync(join(destination, "bin", "node"), { encoding: "utf8" }).trim(),
    ).toBe("bundled-node");
  });

  it("invokes the Node runtime bundler from the app build", () => {
    const buildScript = readFileSync(
      join(packageRoot, "script", "build_and_run.sh"),
      "utf8",
    );

    expect(buildScript).toContain(
      '"$ROOT_DIR/script/bundle_node_runtime.sh" "$APP_RESOURCES/node"',
    );
  });

  it("uses the repository release origin for the Sparkle feed", () => {
    const buildScript = readFileSync(
      join(packageRoot, "script", "build_and_run.sh"),
      "utf8",
    );
    const packageJson = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as { repository: { url: string } };
    const repositoryUrl = packageJson.repository.url
      .replace(/^git\+/, "")
      .replace(/\.git$/, "");

    expect(buildScript).toContain(
      `SPARKLE_FEED_URL="${repositoryUrl}/releases/download/macos-appcast/appcast.xml"`,
    );
  });

  it.each([
    ["Release", "tech.inevitable.meeting-note.local-recorder", "e4f95f1c739561ab5e86758f54d9488bc8c1c5c0"],
    ["Development", "tech.inevitable.meeting-note.local-recorder.dev", "32c5927b5df05f13b90001de1c2069a810346524"],
  ])("pins the %s bundle identifier and permission identity", (profile, bundleId, fingerprint) => {
    const buildScript = readFileSync(join(packageRoot, "script", "build_and_run.sh"), "utf8");
    const verifier = readFileSync(join(packageRoot, "script", "verify_app_identity.sh"), "utf8");
    const requirement = readFileSync(join(packageRoot, "Resources", `${profile}.requirement`), "utf8");
    expect(requirement.trim()).toBe(`identifier "${bundleId}" and certificate leaf = H"${fingerprint}"`);
    expect(buildScript).toContain('"$ROOT_DIR/script/verify_app_identity.sh" "$APP_BUNDLE" "$SIGNING_PROFILE"');
    expect(buildScript).not.toContain('CODESIGN_IDENTITY="-"');
    expect(buildScript).toContain('APP_DISPLAY_NAME="Tape Desktop Dev"');
    expect(verifier).toContain('--test-requirement "=$REQUIREMENT"');
    expect(verifier).toContain('"$ACTUAL_REQUIREMENT" != "$REQUIREMENT"');
  });

  it.each(["", "Meeting Note Local Dev", "-", "07E93D4E573498A9626CD41AC95690D4CF619225", "E4F95F1C739561AB5E86758F54D9488BC8C1C5C0"])(
    "refuses an unpinned Dev identity before building, even with a matching name (%s)",
    (identity) => {
      const bin = makeTemporaryDirectory();
      writeFileSync(join(bin, "security"), `#!/bin/sh
echo '  1) 07E93D4E573498A9626CD41AC95690D4CF619225 "Meeting Note Local Dev"'
`, { mode: 0o755 });
      writeFileSync(join(bin, "swift"), "#!/bin/sh\nexit 77\n", { mode: 0o755 });
      const result = spawnSync("bash", [join(packageRoot, "script", "build_and_run.sh"), "--package"], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BUILD_CONFIGURATION: "debug", CODESIGN_IDENTITY: identity },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Refusing a different signing identity|pinned .*certificate and private key/);
    },
  );

  it.each(["-", "Tape Desktop Release", "32C5927B5DF05F13B90001DE1C2069A810346524"])(
    "rejects incompatible signing identity %s before building or launching",
    (identity) => {
      const result = spawnSync("bash", [join(packageRoot, "script", "build_and_run.sh"), "--package"], {
        encoding: "utf8",
        env: { ...process.env, BUILD_CONFIGURATION: "release", SENTRY_DSN: "https://test@example.com/1", CODESIGN_IDENTITY: identity },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Refusing a different signing identity");
      expect(result.stdout).toBe("");
    },
  );

  it("requires the stable certificate for release builds", () => {
    const workflow = readFileSync(
      join(process.cwd(), ".github", "workflows", "release-macos.yml"),
      "utf8",
    );
    const buildScript = readFileSync(
      join(packageRoot, "script", "build_and_run.sh"),
      "utf8",
    );

    expect(workflow).toContain(
      "MACOS_RELEASE_CERTIFICATE: ${{ secrets.MACOS_RELEASE_CERTIFICATE }}",
    );
    expect(workflow).toContain(
      "MACOS_RELEASE_CERTIFICATE_PASSWORD: ${{ secrets.MACOS_RELEASE_CERTIFICATE_PASSWORD }}",
    );
    expect(workflow).toContain('Authority=Tape Desktop Release');
    expect(workflow).toContain(
      '"$HOME/Library/Keychains/login.keychain-db"',
    );
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("Upload release candidate");
    expect(workflow).toContain("if: github.event_name == 'push'");
    expect(workflow).not.toContain('CODESIGN_IDENTITY: "-"');
    expect(workflow).not.toContain(
      "The release app must use an ad hoc signature.",
    );
    expect(workflow).toContain(
      'echo "BUILD_VERSION=$(date -u +%Y%m%d%H%M%S)"',
    );
    expect(workflow).not.toContain("git rev-list --count");
    expect(buildScript).toContain(
      'BUILD_VERSION="${BUILD_VERSION:-$(date -u +%Y%m%d%H%M%S)}"',
    );
    expect(workflow).toContain(
      'grep -q "<sparkle:version>$BUILD_VERSION</sparkle:version>"',
    );
    expect(workflow).toContain(
      'grep -q "<sparkle:shortVersionString>$APP_VERSION</sparkle:shortVersionString>"',
    );
    expect(workflow).toMatch(
      /cd "\$UPDATES_DIR"\s+shasum -a 256 "\$ARCHIVE_NAME"/,
    );
    expect(workflow).not.toContain(
      'shasum -a 256 "$ARCHIVE_PATH"',
    );
    expect(workflow).toContain('ARCHIVE_NAME="Tape-Desktop.zip"');
    expect(workflow).toContain("--latest");
  });

  it("signs the desktop app for microphone access", () => {
    const entitlements = readFileSync(
      join(packageRoot, "Resources", "AdHocApp.entitlements"),
      "utf8",
    );

    expect(entitlements).toContain(
      "<key>com.apple.security.device.audio-input</key>",
    );
    expect(entitlements).toMatch(
      /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/,
    );
  });

  it("identifies the installed app as Tape Desktop", () => {
    const buildScript = readFileSync(
      join(packageRoot, "script", "build_and_run.sh"),
      "utf8",
    );

    expect(buildScript).toContain('APP_DISPLAY_NAME="Tape Desktop"');
    expect(buildScript).toContain(
      'APP_BUNDLE="$DIST_DIR/$APP_DISPLAY_NAME.app"',
    );
    expect(buildScript).toContain("<key>CFBundleDisplayName</key>");
    expect(buildScript).toContain("<string>$APP_DISPLAY_NAME</string>");
    expect(buildScript).toContain(
      "$APP_DISPLAY_NAME records your microphone for local meeting recordings.",
    );
    expect(buildScript).toContain("<key>NSAudioCaptureUsageDescription</key>");
  });

  it("names the recorder Tape in its window", () => {
    const viewSource = readRecorderViewSource();

    expect(viewSource).toContain('eyebrow: "Tape for Mac"');
    expect(viewSource).toContain('window.title = LocalRecorderAppIdentity.name');
    expect(viewSource).not.toContain("Meeting Note");
  });

  it("documents the Tape Desktop build entrypoint", () => {
    const setupGuide = readFileSync(
      join(process.cwd(), "docs", "setup.md"),
      "utf8",
    );

    expect(setupGuide).toContain("./script/build_and_run.sh --verify");
    expect(setupGuide).toContain("dist/Tape Desktop.app");
    expect(setupGuide).not.toContain(
      "swift build --target MeetingNoteLocalRecorder",
    );
  });

  it("preserves permissions when building or launching from a fresh worktree", () => {
    const buildScript = readFileSync(
      join(packageRoot, "script", "build_and_run.sh"),
      "utf8",
    );
    expect(buildScript).not.toContain("tccutil reset");
    expect(buildScript).not.toContain("last-app-signature");
  });

  it("requests operational permissions only after the user presses the button", () => {
    const appSource = readFileSync(
      join(
        packageRoot,
        "Sources",
        "MeetingNoteLocalRecorder",
        "MeetingNoteLocalRecorderApp.swift",
      ),
      "utf8",
    );
    const requestNextStart = appSource.indexOf(
      "func requestNextPermission()",
    );
    const requestNextEnd = appSource.indexOf(
      "func startRecording()",
      requestNextStart,
    );
    const requestNextSource = appSource.slice(requestNextStart, requestNextEnd);

    expect(requestNextStart).toBeGreaterThan(-1);
    expect(requestNextSource).toContain("requestMicrophonePermission()");
    expect(requestNextSource).toContain(
      "await requestScreenCapturePermission()",
    );
    expect(requestNextSource).toContain("requestAccessibilityPermission()");
    expect(requestNextSource).toContain("requestNotificationPermission()");
    expect(appSource).not.toContain("requestAllPermissionsAtStartup");
    expect(appSource).toMatch(
      /await restoreLocalRecorderCredentials[\s\S]*?if isSignedIn \{\s+statusText = "Finish access setup"\s+resumeSavedRecordingWork\(\)\s+\}\s+await refreshPermissionsAndStartIfReady\(\)/,
    );
    expect(appSource).toMatch(
      /func handleLoginCallback[\s\S]*?credentialWrites\.async[\s\S]*?credentialStore\.save\(credentials\)[\s\S]*?self\.statusText = "Finish access setup"\s+self\.resumeSavedRecordingWork\(\)\s+await self\.refreshPermissionsAndStartIfReady\(\)/,
    );
    expect(appSource).toMatch(
      /var nextPermissionStep: RecorderPermissionStep\? \{\s+guard isSignedIn else \{\s+return nil/,
    );
    expect(appSource).toMatch(
      /private func requestScreenCapturePermission\(\) async -> PermissionGrant[\s\S]*?SCShareableContent\.excludingDesktopWindows/,
    );
  });

  it("makes missing required permissions actionable without requiring start at login", () => {
    const appSource = readRecorderViewSource();

    expect(appSource).toContain(
      "requestPermission: model.requestPermission",
    );
    expect(appSource).toContain('Button("Allow", action: action)');
    expect(appSource).toMatch(
      /Text\("Open at login"\)[\s\S]+?get: \{ checklist\.startAtLogin == \.granted \}/,
    );
    expect(appSource).toContain(
      "setStartAtLoginEnabled: model.setStartAtLoginEnabled",
    );
    expect(appSource).toContain("try service.register()");
    expect(appSource).toContain("try service.unregister()");
    expect(appSource).toContain(".toggleStyle(.switch)");
  });
});

function makeTemporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "meeting-note-node-bundle-"));
  temporaryDirectories.push(directory);
  return directory;
}
