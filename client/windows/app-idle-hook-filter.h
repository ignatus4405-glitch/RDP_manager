#pragma once
#include <windows.h>
// Only actual foreground manager input is attributable; never send key codes,
// mouse coordinates or data from another foreground application to the parent.
inline bool idleKeyAccepted(int code, WPARAM msg, DWORD flags, bool foreground) {
  return code == HC_ACTION && foreground && !(flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
}
inline bool idleMouseAccepted(int code, WPARAM msg, DWORD flags, bool foreground, bool inTarget) {
  if (code != HC_ACTION || !foreground || !inTarget || (flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED))) return false;
  return msg == WM_MOUSEMOVE || msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN || msg == WM_XBUTTONDOWN || msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL;
}
