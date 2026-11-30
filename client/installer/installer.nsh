; Компонентный NSIS-установщик RDP Manager: клиент, Windows-служба или оба.
; Этот файл подключается electron-builder через build.nsis.include.
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "StrFunc.nsh"
!ifndef BUILD_UNINSTALLER
!addplugindir "${BUILD_RESOURCES_DIR}\nsis-plugins"
${StrStr}
!endif

!define RDP_COMPONENTS_KEY "Software\RDP Manager\Components"
!define RDP_SERVICE_ID "RDPManagerServer"
!define RDP_FIREWALL_RULE "RDP Manager Server (TCP 8720)"
!define RDP_SERVER_DATA "$%PROGRAMDATA%\RDP Manager Server"
!define RDP_SERVER_DB "${RDP_SERVER_DATA}\data"
!define RDP_LEGACY_SERVER "$PROGRAMFILES64\RDP Manager Server"
!define RDP_SERVER_PAYLOAD "${BUILD_RESOURCES_DIR}\server-payload"

Var RdpDataDirectory
!ifdef BUILD_UNINSTALLER
Var RdpRemovalSafety
!endif
!ifndef BUILD_UNINSTALLER
Var RdpInstallClient
Var RdpInstallServer
Var RdpRadioClient
Var RdpRadioServer
Var RdpRadioBoth
Var RdpComponentsDialog
Var RdpPreviousDataDirectory
Var RdpHadServer
Var RdpDataDirectoryInput
Var RdpBrowseDataButton
Var RdpAdminPassword
Var RdpPasswordInput
Var RdpPasswordConfirm
!endif

; Silent updates must never block on an invisible error dialog.
!macro RdpInstallError MESSAGE
  ${If} ${Silent}
    SetErrorLevel 1
    DetailPrint "${MESSAGE}"
  ${Else}
    MessageBox MB_ICONSTOP "${MESSAGE}"
  ${EndIf}
!macroend

; Override electron-builder's ShowInstDetails nevershow so the fixed stage
; labels are visible once custom installation begins. No disk log is created.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ShowInstDetails show
  !endif
!macroend

!macro customInit
  ; Сохраняем выбор компонентов. Для обновления со старых отдельных установщиков определяем их по файлам.
  StrCpy $RdpInstallClient "0"
  StrCpy $RdpInstallServer "0"
  ReadRegStr $RdpDataDirectory HKLM "${RDP_COMPONENTS_KEY}" "ServerDataDir"
  ${If} $RdpDataDirectory == ""
    StrCpy $RdpDataDirectory "${RDP_SERVER_DB}"
  ${EndIf}
  StrCpy $RdpPreviousDataDirectory "$RdpDataDirectory"
  ; electron-builder invokes the previous uninstaller before customInstall.
  ; Older uninstallers may recursively delete their install directory, so check
  ; each registered old location before invoking them, including silent upgrades.
  InitPluginsDir
  File /oname=$PLUGINSDIR\check-removal-safety.ps1 "${BUILD_RESOURCES_DIR}\..\installer\check-removal-safety.ps1"
  File /oname=$PLUGINSDIR\upgrade-service-helper.ps1 "${BUILD_RESOURCES_DIR}\..\installer\upgrade-service-helper.ps1"
  File /oname=$PLUGINSDIR\prepare-server-service-legacy.ps1 "${BUILD_RESOURCES_DIR}\..\installer\prepare-server-service-legacy.ps1"
  File /oname=$PLUGINSDIR\prepare-server-service-fixed.ps1 "${BUILD_RESOURCES_DIR}\..\installer\prepare-server-service.ps1"
  System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DATA", w "$RdpPreviousDataDirectory") i .r0'
  ReadRegStr $R3 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $R4 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${ForEach} $R5 0 1 + 1
    ${If} $R5 == 0
      StrCpy $R6 $R3
    ${Else}
      StrCpy $R6 $R4
    ${EndIf}
    ${If} $R6 != ""
      System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$R6") i .r0'
      nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-removal-safety.ps1"'
      Pop $0
      Pop $1
      StrCpy $2 $1 4
      ${If} $0 != 0
      ${OrIf} $2 != "SAFE"
        ${IfNot} ${Silent}
          !insertmacro RdpInstallError "Установка остановлена до удаления старых файлов: данные могут находиться в папке программы или её не удалось проверить. Данные сохранены: $RdpPreviousDataDirectory. Сделайте резервную копию и обратитесь к инструкции."
        ${EndIf}
        SetErrorLevel 1
        Abort
      ${EndIf}
      ; Old v1.4.38 uninstaller calls its installed helper. Replace only the
      ; exact known version so PowerShell can load System.ServiceProcess.
      nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\upgrade-service-helper.ps1"'
      Pop $0
      Pop $1
      ${If} $0 != 0
        ${IfNot} ${Silent}
          !insertmacro RdpInstallError "Не удалось подготовить безопасное обновление старой службы. Данные сохранены."
        ${EndIf}
        SetErrorLevel 1
        Abort
      ${EndIf}
    ${EndIf}
  ${Next}
  ReadRegStr $0 HKLM "${RDP_COMPONENTS_KEY}" "ClientInstalled"
  ReadRegStr $1 HKLM "${RDP_COMPONENTS_KEY}" "ServerInstalled"
  StrCpy $RdpHadServer $1
  ${If} $RdpHadServer != "1"
  ${AndIf} ${FileExists} "$INSTDIR\server\RDPManagerServer.exe"
    StrCpy $RdpHadServer "1"
  ${EndIf}
  ${If} $0 != ""
  ${OrIf} $1 != ""
    StrCpy $RdpInstallClient $0
    StrCpy $RdpInstallServer $1
  ${Else}
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      StrCpy $RdpInstallClient "1"
    ${EndIf}
    ${If} ${FileExists} "${RDP_LEGACY_SERVER}\rdp-manager-server.exe"
      StrCpy $RdpInstallServer "1"
    ${EndIf}
    ${If} $RdpInstallClient == "0"
    ${AndIf} $RdpInstallServer == "0"
      StrCpy $RdpInstallClient "1"
    ${EndIf}
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  ; Экран выбора компонентов и каталога базы должен предшествовать распаковке/установке файлов.
  Page custom RdpComponentsPageCreate RdpComponentsPageLeave
  Page custom RdpPasswordPageCreate RdpPasswordPageLeave
!macroend

!ifndef BUILD_UNINSTALLER
Function RdpComponentsPageCreate
  ${If} ${Silent}
    Abort
  ${EndIf}
  ; Страница наследует MUI-заголовок предыдущего шага; задаём свой текст.
  GetDlgItem $0 $HWNDPARENT 1037
  SendMessage $0 0x000C 0 "STR:Компоненты и данные сервера"
  GetDlgItem $0 $HWNDPARENT 1038
  SendMessage $0 0x000C 0 "STR:Выберите состав установки и папку базы данных."
  nsDialogs::Create 1018
  Pop $RdpComponentsDialog
  ${If} $RdpComponentsDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 16u "Выберите компоненты для установки:"
  Pop $0

  ${NSD_CreateRadioButton} 0 18u 100% 12u "Только десктоп-клиент"
  Pop $RdpRadioClient

  ${NSD_CreateRadioButton} 0 36u 100% 12u "Серверная служба + графическое управление"
  Pop $RdpRadioServer

  ${NSD_CreateRadioButton} 0 54u 100% 12u "Клиент и сервер"
  Pop $RdpRadioBoth

  ${NSD_CreateLabel} 0 76u 100% 12u "Папка базы и ключа сервера:"
  Pop $0
  ${NSD_CreateText} 0 91u 75% 14u ""
  Pop $RdpDataDirectoryInput
  ${NSD_SetText} $RdpDataDirectoryInput "$RdpDataDirectory"
  ${NSD_CreateButton} 77% 91u 23% 14u "Обзор…"
  Pop $RdpBrowseDataButton
  ${NSD_OnClick} $RdpBrowseDataButton RdpBrowseForDataDirectory
  ${NSD_CreateLabel} 0 112u 100% 12u "Журналы сервера остаются в ProgramData."
  Pop $0

  ${If} $RdpInstallClient == "1"
  ${AndIf} $RdpInstallServer == "1"
    ${NSD_SetState} $RdpRadioBoth ${BST_CHECKED}
  ${ElseIf} $RdpInstallServer == "1"
    ${NSD_SetState} $RdpRadioServer ${BST_CHECKED}
  ${Else}
    ${NSD_SetState} $RdpRadioClient ${BST_CHECKED}
  ${EndIf}

  nsDialogs::Show
FunctionEnd

; The page is part of the installer, not a child-process window. Existing
; databases are checked after migration; entering a password never resets them.
Function RdpPasswordPageCreate
  StrCpy $RdpAdminPassword ""
  ${If} $RdpInstallServer != "1"
  ${OrIf} ${Silent}
    Abort
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1037
  SendMessage $0 0x000C 0 "STR:Пароль администратора сервера"
  GetDlgItem $0 $HWNDPARENT 1038
  SendMessage $0 0x000C 0 "STR:Первоначальная настройка учётной записи admin."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 28u "Для новой базы задайте пароль admin (не менее 12 символов). Для существующей базы пароль не меняется."
  Pop $0
  ${NSD_CreateLabel} 0 33u 100% 12u "Пароль:"
  Pop $0
  ${NSD_CreatePassword} 0 46u 100% 14u ""
  Pop $RdpPasswordInput
  ${NSD_CreateLabel} 0 68u 100% 12u "Повторите пароль:"
  Pop $0
  ${NSD_CreatePassword} 0 81u 100% 14u ""
  Pop $RdpPasswordConfirm
  ${NSD_CreateLabel} 0 107u 100% 25u "При обновлении существующей базы можно оставить поля пустыми."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function RdpPasswordPageLeave
  ${NSD_GetText} $RdpPasswordInput $RdpAdminPassword
  ${NSD_GetText} $RdpPasswordConfirm $0
  StrCmpS $RdpAdminPassword $0 rdp_password_match
  StrCpy $RdpAdminPassword ""
  StrCpy $0 ""
  !insertmacro RdpInstallError "Пароли не совпадают."
  Abort
  rdp_password_match:
  StrCpy $0 ""
  ${If} $RdpAdminPassword != ""
    StrLen $0 $RdpAdminPassword
    ${If} $0 < 12
      StrCpy $RdpAdminPassword ""
      !insertmacro RdpInstallError "Пароль должен содержать не менее 12 символов."
      Abort
    ${EndIf}
  ${EndIf}
  ${NSD_SetText} $RdpPasswordInput ""
  ${NSD_SetText} $RdpPasswordConfirm ""
FunctionEnd

Function RdpBrowseForDataDirectory
  ${NSD_GetText} $RdpDataDirectoryInput $RdpDataDirectory
  nsDialogs::SelectFolderDialog "Выберите папку базы данных сервера" "$RdpDataDirectory"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $RdpDataDirectoryInput "$0"
  ${EndIf}
FunctionEnd

Function RdpComponentsPageLeave
  ${NSD_GetState} $RdpRadioClient $0
  ${NSD_GetState} $RdpRadioServer $1
  ${NSD_GetState} $RdpRadioBoth $2
  ${If} $0 == ${BST_CHECKED}
    StrCpy $RdpInstallClient "1"
    StrCpy $RdpInstallServer "0"
  ${ElseIf} $1 == ${BST_CHECKED}
    StrCpy $RdpInstallClient "0"
    StrCpy $RdpInstallServer "1"
  ${ElseIf} $2 == ${BST_CHECKED}
    StrCpy $RdpInstallClient "1"
    StrCpy $RdpInstallServer "1"
  ${EndIf}

  ${NSD_GetText} $RdpDataDirectoryInput $RdpDataDirectory
  ${If} $RdpInstallServer == "1"
    ${If} $RdpDataDirectory == ""
      !insertmacro RdpInstallError "Укажите папку для базы и ключа серверной части."
      Abort
    ${EndIf}
    ; Только абсолютные пути на дисках; корень диска не подходит.
    StrCpy $0 $RdpDataDirectory 1 1
    StrCpy $1 $RdpDataDirectory 1 2
    ${If} $0 != ":"
    ${OrIf} $1 != "\"
      !insertmacro RdpInstallError "Выберите абсолютный путь на локальном диске."
      Abort
    ${EndIf}
    GetFullPathName $RdpDataDirectory "$RdpDataDirectory"
    StrLen $0 $RdpDataDirectory
    ${If} $0 <= 3
      !insertmacro RdpInstallError "Выберите отдельную папку, а не корень диска."
      Abort
    ${EndIf}
    ${StrStr} $0 "$RdpDataDirectory" "%"
    ${If} $0 != ""
      !insertmacro RdpInstallError "Путь не должен содержать знак процента (%). Выберите другую папку."
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

!endif

!macro migrateLegacyServer
  ; Убираем старый установщик сервера даже при выборе «только клиент», чтобы не оставить скрытую службу.
  ${If} ${FileExists} "${RDP_LEGACY_SERVER}\rdp-manager-server.exe"
    DetailPrint "Останавливаю старый сервер и переношу его данные…"
    ${If} $RdpInstallServer == "1"
      StrCpy $1 "$RdpDataDirectory"
    ${Else}
      StrCpy $1 "$RdpPreviousDataDirectory"
    ${EndIf}
    CreateDirectory "$1"
    ExecWait 'schtasks /End /TN "RDP Manager Server"' $0
    ExecWait 'schtasks /Delete /TN "RDP Manager Server" /F' $0
    ExecWait 'taskkill /F /IM rdp-manager-server.exe' $0
    Sleep 1200
    ${IfNot} ${FileExists} "$1\rdp-manager.db"
      ${If} ${FileExists} "${RDP_LEGACY_SERVER}\data\rdp-manager.db"
        ClearErrors
        CopyFiles /SILENT "${RDP_LEGACY_SERVER}\data\*.*" "$1"
        ${If} ${Errors}
          !insertmacro RdpInstallError "Не удалось перенести базу и ключ старого сервера. Старые данные сохранены в Program Files; исправьте доступ и повторите установку."
          Abort
        ${EndIf}
        ${IfNot} ${FileExists} "$1\rdp-manager.db"
          !insertmacro RdpInstallError "После переноса не найдена база старого сервера. Старые данные сохранены; повторите установку."
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Delete "${RDP_LEGACY_SERVER}\rdp-manager-server.exe"
    Delete "${RDP_LEGACY_SERVER}\panel.url"
    Delete "${RDP_LEGACY_SERVER}\Uninstall.exe"
    RMDir /r "${RDP_LEGACY_SERVER}\web"
    RMDir /r "$SMPROGRAMS\RDP Manager Server"
    RMDir "${RDP_LEGACY_SERVER}"
    DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\RDPManagerServer"
  ${EndIf}
!macroend

; electron-builder disables install details by default. Only emit fixed stage
; labels; do not print paths, passwords, command lines or child-process output.
!macro RdpInstallStage LABEL
  SetDetailsPrint both
  DetailPrint "${LABEL}"
  SetDetailsPrint none
!macroend

!macro customInstall
  SetDetailsView show
  !insertmacro RdpInstallStage "Начало настройки компонентов (распаковка приложения завершена)."
  ${If} $RdpInstallServer == "1"
    ; Never rewrite permissions on an existing directory. The helper creates a
    ; new directory with its protected ACL in the same operation.
    InitPluginsDir
    File /oname=$PLUGINSDIR\prepare-data-directory.ps1 "${BUILD_RESOURCES_DIR}\..\installer\prepare-data-directory.ps1"
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DATA", w "$RdpDataDirectory") i .r0'
    !insertmacro RdpInstallStage "Проверка доступа к каталогу данных."
    nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\prepare-data-directory.ps1"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      !insertmacro RdpInstallError "Не удалось безопасно подготовить каталог данных. Существующие файлы не удалялись."
      Abort
    ${EndIf}
    ${If} $1 == ""
      !insertmacro RdpInstallError "Не удалось проверить каталог данных. Существующие файлы не удалялись."
      Abort
    ${EndIf}
    ; For an existing directory no ACL change is made; the administrator must
    ; check that the server data is not accessible to untrusted accounts.
    ${IfNot} ${Silent}
      ${StrStr} $0 "$1" "EXISTING"
      ${If} $0 != ""
        MessageBox MB_ICONEXCLAMATION "Каталог данных уже существует; его права доступа не изменялись.$\r$\nПроверьте, что база и ключи доступны только доверенным администраторам и службе: $RdpDataDirectory"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; Переносим старую самостоятельную Windows-установку перед применением выбора компонентов.
  !insertmacro RdpInstallStage "Проверка и перенос старого сервера."
  ${If} ${FileExists} "${RDP_LEGACY_SERVER}\rdp-manager-server.exe"
    ; Legacy migration removes selected legacy files and its web directory.
    ; Refuse it if either data location might overlap that directory.
    InitPluginsDir
    File /oname=$PLUGINSDIR\check-removal-safety.ps1 "${BUILD_RESOURCES_DIR}\..\installer\check-removal-safety.ps1"
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "${RDP_LEGACY_SERVER}") i .r0'
    ${ForEach} $R5 0 1 + 1
      ${If} $R5 == 0
        StrCpy $R6 $RdpPreviousDataDirectory
      ${Else}
        StrCpy $R6 $RdpDataDirectory
      ${EndIf}
      System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DATA", w "$R6") i .r0'
      nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-removal-safety.ps1"'
      Pop $0
      Pop $1
      StrCpy $2 $1 4
      ${If} $0 != 0
      ${OrIf} $2 != "SAFE"
        !insertmacro RdpInstallError "Перенос старого сервера остановлен: расположение данных невозможно безопасно отделить от старой программы. Файлы сохранены: $R6."
        Abort
      ${EndIf}
    ${Next}
  ${EndIf}
  !insertmacro migrateLegacyServer
  !insertmacro RdpInstallStage "Проверка старого сервера завершена."
  ; electron-builder уже распаковал приложение. Добавляем серверный комплект только по выбору пользователя.
  ${If} $RdpInstallServer == "1"
    ; The previous uninstaller may have left the service registered. Stop it
    ; before replacing the wrapper/server and refuse an unrelated service name.
    InitPluginsDir
    File /oname=$PLUGINSDIR\prepare-server-service.ps1 "${BUILD_RESOURCES_DIR}\..\installer\prepare-server-service.ps1"
    File /oname=$PLUGINSDIR\register-server-service.ps1 "${BUILD_RESOURCES_DIR}\..\installer\register-server-service.ps1"
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$INSTDIR") i .r0'
    !insertmacro RdpInstallStage "Проверка и остановка службы сервера."
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\prepare-server-service.ps1"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      !insertmacro RdpInstallError "Не удалось безопасно остановить службу RDP Manager Server (код $0). Закройте консоль служб и повторите установку.$\r$\n$\r$\nПодробности: $1"
      Abort
    ${EndIf}
    !insertmacro RdpInstallStage "Копирование файлов серверного компонента."
    SetOutPath "$INSTDIR\server"
    File "${RDP_SERVER_PAYLOAD}\rdp-manager-server.exe"
    File "${RDP_SERVER_PAYLOAD}\RDPManagerServer.exe"
    File "${RDP_SERVER_PAYLOAD}\RDPManagerServer.xml"
    File "${BUILD_RESOURCES_DIR}\..\installer\prepare-server-service.ps1"
    File "${BUILD_RESOURCES_DIR}\..\installer\configure-server-data.ps1"
    File "${RDP_SERVER_PAYLOAD}\WinSW-LICENSE.txt"
    File "${RDP_SERVER_PAYLOAD}\server-version.txt"
    SetOutPath "$INSTDIR\server\web"
    File /r "${RDP_SERVER_PAYLOAD}\web\*.*"

    !insertmacro RdpInstallStage "Проверка и перенос данных сервера."
    ; Данные старой установки сохраняются независимо от регистрации службы.
    ; Копируем, но не удаляем исходные данные, чтобы восстановление было возможным.
    ${If} $RdpPreviousDataDirectory != $RdpDataDirectory
    ${AndIf} ${FileExists} "$RdpPreviousDataDirectory\rdp-manager.db"
      ${If} ${FileExists} "$RdpDataDirectory\rdp-manager.db"
        !insertmacro RdpInstallError "В выбранной папке уже есть база. Выберите пустую папку, чтобы не потерять существующие данные."
        Abort
      ${EndIf}
      CreateDirectory "$RdpDataDirectory"
      ClearErrors
      CopyFiles /SILENT "$RdpPreviousDataDirectory\*.*" "$RdpDataDirectory"
      ${If} ${Errors}
        !insertmacro RdpInstallError "Не удалось скопировать данные сервера. Исходные файлы сохранены."
        Abort
      ${EndIf}
      ${IfNot} ${FileExists} "$RdpDataDirectory\rdp-manager.db"
        !insertmacro RdpInstallError "Не удалось проверить копию базы. Исходные файлы сохранены."
        Abort
      ${EndIf}
    ${EndIf}
    CreateDirectory "$RdpDataDirectory"
    ${IfNot} ${FileExists} "$RdpDataDirectory\."
      !insertmacro RdpInstallError "Не удалось создать папку базы данных."
      Abort
    ${EndIf}
    CreateDirectory "${RDP_SERVER_DATA}\logs"

    ; Передаём путь через переменные процесса, а XML сериализует PowerShell (без подстановки в командную строку).
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DATA", w "$RdpDataDirectory") i .r0'
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_XML", w "$INSTDIR\server\RDPManagerServer.xml") i .r0'
    !insertmacro RdpInstallStage "Настройка каталога базы данных."
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\server\configure-server-data.ps1"'
    Pop $0
    ${If} $0 != 0
      !insertmacro RdpInstallError "Не удалось настроить путь базы для службы (код $0)."
      Abort
    ${EndIf}

    ; Check after migration so existing users are never reset. The native bridge
    ; passes the password only through an anonymous stdin pipe, not argv/files.
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_MANAGER_DATA", w "$RdpDataDirectory") i .r0'
    !insertmacro RdpInstallStage "Проверка первоначальной настройки базы."
    rdpsetup::Run "--initial-setup-status" "$INSTDIR\server\rdp-manager-server.exe" ""
    Pop $0
    ${If} $0 == "2"
      ${If} $RdpAdminPassword == ""
        !insertmacro RdpInstallError "Для новой базы требуется пароль admin. Запустите установщик с интерфейсом и задайте пароль на странице настройки."
        Abort
      ${EndIf}
      !insertmacro RdpInstallStage "Первоначальная настройка администратора."
      rdpsetup::Run "--initial-setup-raw" "$INSTDIR\server\rdp-manager-server.exe" "$RdpAdminPassword"
      Pop $0
      StrCpy $RdpAdminPassword ""
      ${If} $0 == "3"
        !insertmacro RdpInstallError "Пароль не соответствует политике безопасности. Выберите другой пароль и повторите установку; база и ключи сохраняются."
        Abort
      ${EndIf}
    ${Else}
      StrCpy $RdpAdminPassword ""
    ${EndIf}
    ${If} $0 != "0"
      !insertmacro RdpInstallError "Не удалось завершить первоначальную настройку (результат $0). Служба не запущена; данные сохранены."
      Abort
    ${EndIf}

    ; Стандартные пользователи могут просматривать логи в GUI. Права папки базы наследуются.
    ExecWait '"$SYSDIR\icacls.exe" "${RDP_SERVER_DATA}\logs" /grant "*S-1-5-32-545:(OI)(CI)RX" /T /C' $0

    ; WinSW регистрирует настоящий Windows Service. Приложение пишет server.log, WinSW ротирует stdout/stderr.
    !insertmacro RdpInstallStage "Регистрация службы сервера."
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\register-server-service.ps1"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      !insertmacro RdpInstallError "Не удалось зарегистрировать службу RDP Manager Server (код $0). Закройте консоль служб и повторите установку.$\r$\n$\r$\nПодробности: $1"
      Abort
    ${EndIf}
    !insertmacro RdpInstallStage "Настройка брандмауэра и запуск службы."
    ExecWait 'netsh advfirewall firewall delete rule name="${RDP_FIREWALL_RULE}"' $0
    ExecWait 'netsh advfirewall firewall add rule name="${RDP_FIREWALL_RULE}" dir=in action=allow protocol=TCP localport=8720' $0
    ExecWait '"$INSTDIR\server\RDPManagerServer.exe" start' $0
    ${If} $0 != 0
      ${IfNot} ${Silent}
        MessageBox MB_ICONEXCLAMATION "Служба установлена, но не запустилась (код $0). Откройте управление сервером и проверьте журнал."
      ${EndIf}
    ${EndIf}
  ${Else}
    ; Новые версии сохраняют регистрацию службы при обновлении. Если пользователь
    ; явно снял серверный компонент, удаляем только проверенную службу.
    ${If} $RdpHadServer == "1"
      InitPluginsDir
      File /oname=$PLUGINSDIR\remove-server-service.ps1 "${BUILD_RESOURCES_DIR}\..\installer\remove-server-service.ps1"
      System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$INSTDIR") i .r0'
      nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\remove-server-service.ps1"'
      Pop $0
      Pop $1
      ${If} $0 != 0
        !insertmacro RdpInstallError "Не удалось удалить службу сервера (код $0).$\r$\n$\r$\nПодробности: $1"
        Abort
      ${EndIf}
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONINFORMATION "Серверный компонент удалён. База и ключи сохранены: $RdpPreviousDataDirectory$\r$\nЖурналы сохранены в ${RDP_SERVER_DATA}\logs."
      ${EndIf}
    ${EndIf}
    ExecWait 'netsh advfirewall firewall delete rule name="${RDP_FIREWALL_RULE}"' $0
  ${EndIf}

  !insertmacro RdpInstallStage "Запись настроек компонентов."
  WriteRegStr HKLM "${RDP_COMPONENTS_KEY}" "ClientInstalled" "$RdpInstallClient"
  WriteRegStr HKLM "${RDP_COMPONENTS_KEY}" "ServerInstalled" "$RdpInstallServer"
  ${If} $RdpInstallServer == "1"
    WriteRegStr HKLM "${RDP_COMPONENTS_KEY}" "ServerDataDir" "$RdpDataDirectory"
  ${Else}
    WriteRegStr HKLM "${RDP_COMPONENTS_KEY}" "ServerDataDir" "$RdpPreviousDataDirectory"
  ${EndIf}
  ${If} $RdpInstallServer == "1"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "RDPManagerServerManager" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" --server-manager --server-manager-tray"
  ${Else}
    DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "RDPManagerServerManager"
  ${EndIf}

  ; Собственные ярлыки условны: серверный ярлык запускает отдельное окно управления.
  SetShellVarContext all
  Delete "$SMPROGRAMS\RDP Manager.lnk"
  Delete "$SMPROGRAMS\RDP Manager\RDP Manager.lnk"
  CreateDirectory "$SMPROGRAMS\RDP Manager"
  ${If} $RdpInstallClient == "1"
    CreateShortCut "$SMPROGRAMS\RDP Manager\RDP Manager.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0
  ${Else}
    Delete "$SMPROGRAMS\RDP Manager\RDP Manager.lnk"
  ${EndIf}
  ${If} $RdpInstallServer == "1"
    CreateShortCut "$SMPROGRAMS\RDP Manager\Управление сервером.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--server-manager" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0
  ${Else}
    Delete "$SMPROGRAMS\RDP Manager\Управление сервером.lnk"
  ${EndIf}
  CreateShortCut "$SMPROGRAMS\RDP Manager\Удалить RDP Manager.lnk" "$INSTDIR\${UNINSTALL_FILENAME}"
!macroend

!macro customUnInstall
  ; electron-builder also supports --delete-app-data even when disabled in the
  ; build config. A chosen server data path can be inside that tree; refuse the
  ; flag before touching the service or allowing any recursive deletion.
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    !insertmacro RdpInstallError "Удаление с параметром --delete-app-data отключено для защиты базы и ключей. Данные не изменены."
    Abort
  ${EndIf}
  ; Decide before stopping/removing anything. Fail closed on unknown paths,
  ; junctions, inaccessible trees, or data anywhere inside the install tree.
  ReadRegStr $RdpDataDirectory HKLM "${RDP_COMPONENTS_KEY}" "ServerDataDir"
  ${If} $RdpDataDirectory == ""
    StrCpy $RdpDataDirectory "${RDP_SERVER_DB}"
  ${EndIf}
  InitPluginsDir
  File /oname=$PLUGINSDIR\check-removal-safety.ps1 "${BUILD_RESOURCES_DIR}\..\installer\check-removal-safety.ps1"
  System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$INSTDIR") i .r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DATA", w "$RdpDataDirectory") i .r0'
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-removal-safety.ps1"'
  Pop $0
  Pop $1
  StrCpy $RdpRemovalSafety "KEEP"
  ${If} $0 == 0
    ; Match the whole fixed result, allowing PowerShell's trailing CR/LF.
    StrCpy $2 $1 4
    ${If} $2 == "SAFE"
      StrCpy $RdpRemovalSafety "SAFE"
    ${EndIf}
  ${EndIf}
  ${If} $RdpRemovalSafety != "SAFE"
  ${AndIf} ${isUpdated}
    !insertmacro RdpInstallError "Обновление остановлено до удаления файлов: каталог данных может находиться внутри папки программы или путь невозможно безопасно проверить. Данные сохранены: $RdpDataDirectory. Создайте резервную копию и обратитесь к инструкции."
    Abort
  ${EndIf}
  ; При обновлении останавливаем службу, но не удаляем её регистрацию: открытая
  ; консоль служб иначе удерживает её в состоянии «помечена для удаления».
  ; Новая версия установщика при снятии серверного компонента удалит службу отдельно.
  ${If} ${isUpdated}
  ${AndIf} ${FileExists} "$INSTDIR\server\RDPManagerServer.exe"
    System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$INSTDIR") i .r0'
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\server\prepare-server-service.ps1"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      !insertmacro RdpInstallError "Не удалось остановить службу перед обновлением (код $0).$\r$\n$\r$\nПодробности: $1"
      Abort
    ${EndIf}
  ${ElseIfNot} ${isUpdated}
    ${If} ${FileExists} "$INSTDIR\server\RDPManagerServer.exe"
      ; Verify the registered executable before stopping/removing the service.
      File /oname=$PLUGINSDIR\remove-server-service.ps1 "${BUILD_RESOURCES_DIR}\..\installer\remove-server-service.ps1"
      System::Call 'kernel32::SetEnvironmentVariableW(w "RDP_INSTALL_DIR", w "$INSTDIR") i .r0'
      nsExec::ExecToStack /TIMEOUT=120000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\remove-server-service.ps1"'
      Pop $0
      Pop $1
      ${If} $0 != 0
        !insertmacro RdpInstallError "Не удалось безопасно удалить службу RDP Manager Server (код $0). Данные сохранены."
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ExecWait 'netsh advfirewall firewall delete rule name="${RDP_FIREWALL_RULE}"' $0

  SetShellVarContext all
  Delete "$SMPROGRAMS\RDP Manager.lnk"
  RMDir /r "$SMPROGRAMS\RDP Manager"
  ReadRegStr $RdpDataDirectory HKLM "${RDP_COMPONENTS_KEY}" "ServerDataDir"
  ${If} $RdpDataDirectory == ""
    StrCpy $RdpDataDirectory "${RDP_SERVER_DB}"
  ${EndIf}
  ${IfNot} ${isUpdated}
    DeleteRegValue HKLM "${RDP_COMPONENTS_KEY}" "ClientInstalled"
    DeleteRegValue HKLM "${RDP_COMPONENTS_KEY}" "ServerInstalled"
  ${EndIf}
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "RDPManagerServerManager"

  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    ${If} $RdpRemovalSafety == "SAFE"
      MessageBox MB_OK|MB_ICONINFORMATION "База данных и ключи сохраняются: $RdpDataDirectory$\r$\nЖурналы сохраняются в ${RDP_SERVER_DATA}\logs."
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Для защиты базы и ключей папка программы также будет сохранена: $INSTDIR$\r$\nКаталог данных: $RdpDataDirectory$\r$\nПуть невозможно безопасно отделить от файлов программы."
    ${EndIf}
  ${EndIf}
!macroend

; Override electron-builder's recursive deletion to protect an overlapping or
; unverifiable data path. On upgrade retain its atomic rollback behaviour.
!macro customRemoveFiles
  ; The service is stopped now. Recheck immediately before recursive deletion;
  ; if anything changed or verification fails, preserve the entire tree.
  ${If} $RdpRemovalSafety == "SAFE"
    nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-removal-safety.ps1"'
    Pop $0
    Pop $1
    StrCpy $2 $1 4
    ${If} $0 != 0
    ${OrIf} $2 != "SAFE"
      StrCpy $RdpRemovalSafety "KEEP"
    ${EndIf}
  ${EndIf}
  ${If} $RdpRemovalSafety != "SAFE"
  ${AndIf} ${isUpdated}
    SetErrorLevel 1
    Abort "Не удалось безопасно проверить каталог данных; обновление остановлено."
  ${EndIf}
  ${If} $RdpRemovalSafety == "SAFE"
    ${If} ${isUpdated}
      CreateDirectory "$PLUGINSDIR\old-install"
      Push ""
      Call un.atomicRMDir
      Pop $R0
      ${If} $R0 != 0
        Push ""
        Call un.restoreFiles
        Pop $R0
        Abort "Не удалось безопасно заменить файлы программы."
      ${EndIf}
    ${EndIf}
    SetOutPath $TEMP
    RMDir /r "$INSTDIR"
  ${Else}
    ; Leave the entire tree intact rather than guessing which files are data.
    SetOutPath $TEMP
  ${EndIf}
!macroend
