; Runs the real plug-in through the NSIS ABI with a disposable SEA database.
Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "${TEST_OUTPUT}"
!addplugindir "${TEST_PLUGIN_DIR}"
Section
  System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_MANAGER_DATA", w "$%RDP_BRIDGE_TEST_DATA%") i .r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_MANAGER_ADMIN_PASSWORD", p 0) i .r0'
  rdpsetup::Run "--initial-setup-status" "$%RDP_BRIDGE_TEST_EXE%" ""
  Pop $0
  StrCmp $0 "2" +2
  Goto fail_status_fresh
  rdpsetup::Run "--initial-setup-raw" "$%RDP_BRIDGE_TEST_EXE%" "admin123"
  Pop $0
  StrCmp $0 "3" +2
  Goto fail_weak
  rdpsetup::Run "--initial-setup-raw" "$%RDP_BRIDGE_TEST_EXE%" "Пароль для мастера 123!"
  Pop $0
  StrCmp $0 "0" +2
  Goto fail_create
  rdpsetup::Run "--initial-setup-status" "$%RDP_BRIDGE_TEST_EXE%" ""
  Pop $0
  StrCmp $0 "0" +2
  Goto fail_status_existing
  SetErrorLevel 0
  Goto done
  fail_status_fresh:
  SetErrorLevel 11
  Goto done
  fail_weak:
  SetErrorLevel 12
  Goto done
  fail_create:
  SetErrorLevel 13
  Goto done
  fail_status_existing:
  SetErrorLevel 14
  done:
SectionEnd
