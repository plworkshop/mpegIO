; ---- sharp installer art at any display scale ----
; Included in installer-hooks.nsh by scripts/gen-installer-hooks.mjs.
; Modern UI stretches the sidebar/header bitmaps with LoadImage, which resamples without
; smoothing, so they look torn at 125-175%. The art is drawn at 3x and re-scaled here with
; GDI's HALFTONE filter to each control's exact size. If anything fails, MUI's image stays.

; Stack: control, bitmap file.
Function MpegioSmoothImage
  Exch $1 ; file
  Exch
  Exch $0 ; control
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R0
  Push $R1

  System::Call '*(i,i,i,i)p.r2'
  System::Call 'user32::GetClientRect(p r0, p r2)'
  System::Call '*$2(i,i,i.r3,i.r4)'
  System::Free $2
  IntCmp $3 0 done done
  IntCmp $4 0 done done

  ; IMAGE_BITMAP, LR_LOADFROMFILE, native size
  System::Call 'user32::LoadImageW(p 0, w r1, i 0, i 0, i 0, i 0x10)p.r5'
  StrCmp $5 0 done
  System::Alloc 32 ; BITMAP (24 bytes on x86, 32 on x64)
  Pop $2
  System::Call 'gdi32::GetObjectW(p r5, i 32, p r2)'
  System::Call '*$2(i,i.r6,i.r7)'
  System::Free $2

  System::Call 'user32::GetDC(p 0)p.r8'
  System::Call 'gdi32::CreateCompatibleDC(p r8)p.r2'
  System::Call 'gdi32::CreateCompatibleDC(p r8)p.r9'
  System::Call 'gdi32::CreateCompatibleBitmap(p r8, i r3, i r4)p.R0'
  System::Call 'user32::ReleaseDC(p 0, p r8)'
  System::Call 'gdi32::SelectObject(p r2, p r5)p.r8'
  System::Call 'gdi32::SelectObject(p r9, p R0)p.R1'
  System::Call 'gdi32::SetStretchBltMode(p r9, i 4)' ; HALFTONE
  System::Call 'gdi32::SetBrushOrgEx(p r9, i 0, i 0, p 0)'
  System::Call 'gdi32::StretchBlt(p r9, i 0, i 0, i r3, i r4, p r2, i 0, i 0, i r6, i r7, i 0x00CC0020)' ; SRCCOPY
  System::Call 'gdi32::SelectObject(p r2, p r8)'
  System::Call 'gdi32::SelectObject(p r9, p R1)'
  System::Call 'gdi32::DeleteDC(p r2)'
  System::Call 'gdi32::DeleteDC(p r9)'
  System::Call 'gdi32::DeleteObject(p r5)'

  ; STM_SETIMAGE. The previous bitmap still belongs to MUI, which frees it itself.
  SendMessage $0 0x172 0 $R0

  done:
  Pop $R1
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $0
  Pop $1
FunctionEnd

; Header (control 1046 of the outer window), loaded once when the window opens.
Function MpegioArtGuiInit
  Push $0
  GetDlgItem $0 $HWNDPARENT 1046
  Push $0
  Push "$PLUGINSDIR\modern-header.bmp"
  Call MpegioSmoothImage
  Pop $0
FunctionEnd
!define MUI_CUSTOMFUNCTION_GUIINIT MpegioArtGuiInit

; Sidebar on the welcome and finish pages. Their variables are declared after this file, so
; the image is found on the page itself: the first control nsDialogs creates (id 1200),
; checked to be a bitmap static (SS_BITMAP) before it is touched.
Function MpegioSidebarShow
  Push $0
  Push $1
  FindWindow $0 "#32770" "" $HWNDPARENT
  GetDlgItem $0 $0 1200
  StrCmp $0 0 skip
  System::Call 'user32::GetWindowLongW(p r0, i -16)i.r1' ; GWL_STYLE
  IntOp $1 $1 & 0x1F
  IntCmp $1 0x0E 0 skip skip ; SS_BITMAP
  Push $0
  Push "$PLUGINSDIR\modern-wizard.bmp"
  Call MpegioSmoothImage
  skip:
  Pop $1
  Pop $0
FunctionEnd
; Taken by the first page, which is Welcome.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW MpegioSidebarShow
; Tauri's template calls this macro right before the finish page.
!macro NSIS_HOOK_PREFINISHPAGE
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW MpegioSidebarShow
!macroend
