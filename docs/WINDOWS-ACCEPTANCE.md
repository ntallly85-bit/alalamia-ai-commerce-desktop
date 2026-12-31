# Windows Real-Device Acceptance (Phase 4 Task 2)

Status: **checklist prepared — execution requires a real Windows device.**
This sandbox is Linux; no Windows device is available here, so nothing below
is claimed as tested. CI builds the Windows installer on every PR
(`Windows installer` check), which covers packaging, not device behavior.

## Acceptance checklist (run on the owner's Windows machine)

- [ ] Fresh install of the built installer; app data dir created cleanly
- [ ] First launch: tray icon appears; dashboard opens on `127.0.0.1:4711`
- [ ] Login with the initial admin credentials; forced password change works
- [ ] Tray menu: open dashboard / restart backend / quit — quit stops the backend
- [ ] Bridge test from settings (store connection check succeeds)
- [ ] Restart app: data persists, no re-login loop, no duplicate processes
- [ ] SmartScreen state recorded (expected before code signing: "Windows
      protected your PC" → More info → Run anyway)
- [ ] Uninstall leaves no orphan processes; reinstall works

## Code signing — PREPARE ONLY (do not buy/sign without owner approval)

Options, cheapest first:

1. **Self-signed certificate** (free): removes some warnings locally only;
   SmartScreen still warns for other machines. Good for internal testing.
2. **OV code-signing certificate** (~$100–300/yr from a public CA):
   signs the installer + executables; SmartScreen reputation builds over
   downloads. Requires identity verification (business documents).
3. **EV certificate** (more expensive, hardware token): instant SmartScreen
   trust. Usually unnecessary at this stage.

Installer changes needed when signing is approved:

- Sign the Electron app executables and the NSIS installer
  (e.g. `electron-builder` `win.certificateFile` / `certificateSubjectName`,
  or a post-build `signtool sign` step in CI with the cert in GitHub Secrets).
- Timestamp countersignature (`/tr http://timestamp.digicert.com`) so
  signatures survive certificate expiry.
- Never commit the certificate or password; CI secret store only.

**Decision needed from owner:** which option (1/2/3) and budget, if any.
Until then the installer ships unsigned and SmartScreen will warn — expected
and documented, not a defect.
