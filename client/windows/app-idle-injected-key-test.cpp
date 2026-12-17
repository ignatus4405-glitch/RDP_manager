// Disposable Windows CI fixture, not shipped. Independently confirms that
// SendInput reached the low-level hook and carried the injected flag while the
// requested Electron window was foreground. No user data is recorded.
#include <windows.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>

static HWND target = nullptr;
static HHOOK hook = nullptr;
static bool observed = false;
static LRESULT CALLBACK keyboard(int code, WPARAM message, LPARAM data) {
  const auto* key = reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
  if (code == HC_ACTION && message == WM_KEYDOWN && key && key->vkCode == VK_F24 &&
      (key->flags & LLKHF_INJECTED) && GetForegroundWindow() == target) {
    observed = true;
    PostQuitMessage(0);
  }
  return CallNextHookEx(hook, code, message, data);
}
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  char* end = nullptr;
  auto raw = _strtoui64(argv[1], &end, 10);
  if (!raw || !end || *end) return 2;
  target = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw));
  if (!IsWindow(target)) return 3;
  if (GetForegroundWindow() != target) {
    std::fprintf(stderr, "Fixture Electron window is not foreground\n");
    return 4;
  }
  hook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard, GetModuleHandleW(nullptr), 0);
  if (!hook) return 5;
  const UINT_PTR timer = SetTimer(nullptr, 0, 3000, nullptr);
  if (!timer) { UnhookWindowsHookEx(hook); return 6; }
  INPUT inputs[2]{};
  inputs[0].type = inputs[1].type = INPUT_KEYBOARD;
  inputs[0].ki.wVk = inputs[1].ki.wVk = VK_F24;
  inputs[1].ki.dwFlags = KEYEVENTF_KEYUP;
  if (SendInput(2, inputs, sizeof(INPUT)) != 2) {
    std::fprintf(stderr, "SendInput failed: %lu\n", GetLastError());
    KillTimer(nullptr, timer); UnhookWindowsHookEx(hook); return 7;
  }
  MSG msg;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    if (msg.message == WM_TIMER && msg.wParam == timer) break;
    TranslateMessage(&msg); DispatchMessageW(&msg);
  }
  KillTimer(nullptr, timer); UnhookWindowsHookEx(hook);
  if (!observed) { std::fprintf(stderr, "Injected key was not observed in foreground\n"); return 8; }
  std::puts("OBSERVED_INJECTED_KEY");
  return 0;
}
