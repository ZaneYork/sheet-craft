; SheetCraft NSIS 覆盖安装钩子
;
; 目的：重复安装新版本时不需要用户先手动卸载旧版本。
; Tauri 的 NSIS 模板本身会在检测到旧版本时静默执行卸载程序，
; 但如果旧版本仍在运行（例如用户刚关闭窗口但进程还没退出），
; 旧 exe 被占用会导致卸载/覆盖失败，用户就不得不“先卸载再安装”。
;
; 这里在覆盖安装前先礼貌请求退出，仍在运行则强制结束，随后再执行安装。

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "正在关闭正在运行的 SheetCraft..."
  nsExec::Exec 'taskkill /IM "${MAINBINARYNAME}.exe"'
  Pop $0
  Sleep 1500
  nsExec::Exec 'taskkill /F /IM "${MAINBINARYNAME}.exe"'
  Pop $0
  Sleep 500
!macroend
