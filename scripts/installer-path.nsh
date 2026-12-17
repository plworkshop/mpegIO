; ---- the mpegio command line: $INSTDIR\bin on the user's PATH ----
; Included in installer-hooks.nsh by scripts/gen-installer-hooks.mjs.
; PATH is edited as text, entry by entry. A PATH too long to handle safely is left alone
; (NSIS strings have a fixed limit), so nothing is ever cut off. The value stays REG_EXPAND_SZ
; (ReadRegStr returns %VARIABLES% unexpanded). Only $INSTDIR\bin goes on PATH — the bundled
; FFmpeg next to the app stays off it, so it never shadows the user's own.

!define /math MPEGIO_PATH_MAX ${NSIS_MAX_STRLEN} - 300

; $R0 = PATH, $R1 = folder  →  $R2 = PATH without that folder (case-insensitive, with or
; without a trailing backslash).
!macro MPEGIO_PATH_WITHOUT_FUNC UN
Function ${UN}MpegioPathWithout
  StrCpy $R2 ""
  StrCpy $R3 $R0
  next_entry:
    StrCmp $R3 "" done
    StrCpy $R4 0
    StrLen $R5 $R3
    scan:
      IntCmp $R4 $R5 cut 0 cut
      StrCpy $R6 $R3 1 $R4
      StrCmp $R6 ";" cut
      IntOp $R4 $R4 + 1
      Goto scan
    cut:
      StrCpy $R6 $R3 $R4
      IntOp $R4 $R4 + 1
      StrCpy $R3 $R3 "" $R4
      StrCmp $R6 "" next_entry
      StrCmp $R6 $R1 next_entry
      StrCmp $R6 "$R1\" next_entry
      StrCmp $R2 "" 0 append
      StrCpy $R2 $R6
      Goto next_entry
    append:
      StrCpy $R2 "$R2;$R6"
      Goto next_entry
  done:
FunctionEnd
!macroend
!insertmacro MPEGIO_PATH_WITHOUT_FUNC ""
!insertmacro MPEGIO_PATH_WITHOUT_FUNC "un."

!macro MPEGIO_SAVE_REGS
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
!macroend

!macro MPEGIO_RESTORE_REGS
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro MPEGIO_PATH_ADD
  !insertmacro MPEGIO_SAVE_REGS
  IfFileExists "$INSTDIR\bin\mpegio.exe" 0 mpegio_path_done
  ReadRegStr $R0 HKCU "Environment" "Path"
  StrLen $R4 $R0
  IntCmp $R4 ${MPEGIO_PATH_MAX} mpegio_path_done 0 mpegio_path_done
  StrCpy $R1 "$INSTDIR\bin"
  Call MpegioPathWithout
  StrCmp $R2 "" 0 mpegio_path_append
  StrCpy $R2 $R1
  Goto mpegio_path_write
  mpegio_path_append:
  StrCpy $R2 "$R2;$R1"
  mpegio_path_write:
  WriteRegExpandStr HKCU "Environment" "Path" $R2
  ; Tell running programs (Explorer, so new terminals) that the environment changed.
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
  mpegio_path_done:
  !insertmacro MPEGIO_RESTORE_REGS
!macroend

!macro MPEGIO_PATH_REMOVE
  !insertmacro MPEGIO_SAVE_REGS
  ReadRegStr $R0 HKCU "Environment" "Path"
  StrLen $R4 $R0
  IntCmp $R4 ${MPEGIO_PATH_MAX} mpegio_unpath_done 0 mpegio_unpath_done
  StrCpy $R1 "$INSTDIR\bin"
  Call un.MpegioPathWithout
  StrCmp $R2 $R0 mpegio_unpath_done
  StrCmp $R2 "" 0 mpegio_unpath_write
  DeleteRegValue HKCU "Environment" "Path"
  Goto mpegio_unpath_notify
  mpegio_unpath_write:
  WriteRegExpandStr HKCU "Environment" "Path" $R2
  mpegio_unpath_notify:
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
  mpegio_unpath_done:
  !insertmacro MPEGIO_RESTORE_REGS
!macroend
