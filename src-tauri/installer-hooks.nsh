; Keep the running workbench and its bundled Node service intact until they exit.
; The default Tauri restart manager may forcibly close the shell in silent mode.
!include "${TAURIDIR}\nsis-busy.nsh"
!macro RequireRubricIdle
  !insertmacro RequireIdleFile "${MAINBINARYNAME}.exe"
  !insertmacro RequireIdleFile "runtime\node.exe"
  !insertmacro RequireIdleFile "runtime\dist-server\server\index.js"
!macroend
!macro NSIS_HOOK_PREINSTALL
  !insertmacro RequireRubricIdle
!macroend
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro RequireRubricIdle
!macroend
