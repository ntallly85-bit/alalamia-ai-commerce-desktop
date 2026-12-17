Unicode true
!include "MUI2.nsh"

!define APP_NAME "Alalamia AI Commerce System"
!define APP_ID "AlalamiaAI"
!define APP_EXE "AlalamiaAI.exe"
!define APP_DIR "Alalamia AI"
!define VERSION "1.2.0"
!define INSTALL_KEY "Software\${APP_ID}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

Name "${APP_NAME}"
OutFile "..\release\AlalamiaAI-Setup-${VERSION}.exe"
InstallDir "$PROGRAMFILES64\${APP_DIR}"
InstallDirRegKey HKLM "${INSTALL_KEY}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
SetOverwrite on
BrandingText "${APP_NAME} ${VERSION}"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "تشغيل نظام العالمية الآن"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Arabic"
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  ; Give a running previous version a chance to close, then force it if needed.
  ExecWait '"$SYSDIR\taskkill.exe" /IM "${APP_EXE}"' $0
  Sleep 1500
  ExecWait '"$SYSDIR\taskkill.exe" /F /IM "${APP_EXE}"' $0

  ; Remove the previous installation through its own uninstaller so stale files,
  ; shortcuts and registry entries cannot mix with the new version.
  IfFileExists "$INSTDIR\Uninstall.exe" 0 no_previous
    ExecWait '"$INSTDIR\Uninstall.exe" /S _?=$INSTDIR'
  no_previous:

  SetOutPath "$INSTDIR"
  File /r "..\release\AlalamiaAI-win32-x64\*.*"
  WriteRegStr HKLM "${INSTALL_KEY}" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\${APP_DIR}"
  CreateShortCut "$SMPROGRAMS\${APP_DIR}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
  CreateShortCut "$SMPROGRAMS\${APP_DIR}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "Alalamia"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_DIR}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_DIR}\Uninstall.lnk"
  RMDir "$SMPROGRAMS\${APP_DIR}"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  DeleteRegKey HKLM "${INSTALL_KEY}"
SectionEnd
