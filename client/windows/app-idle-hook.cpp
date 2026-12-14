// Experimental Windows-only process, never enabled in packaged builds.
// Low-level hooks observe only whether qualifying input occurred; they do not
// transmit key codes, coordinates or input from other foreground windows.
#include "app-idle-hook-filter.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <thread>

static HWND target = nullptr;
static HHOOK keyHook = nullptr, mouseHook = nullptr;
static DWORD mainThread = 0;
static std::atomic<bool> alive{true}, pendingActivity{false}, pendingHeartbeat{false};
static std::mutex guard;
static std::condition_variable wake;
static void notifyActivity() { pendingActivity = true; wake.notify_one(); }
static LRESULT CALLBACK keyboard(int code, WPARAM message, LPARAM info) {
  const auto* key = reinterpret_cast<const KBDLLHOOKSTRUCT*>(info);
  if (code == HC_ACTION && key && idleKeyAccepted(code, message, key->flags, GetForegroundWindow() == target)) notifyActivity();
  return CallNextHookEx(keyHook, code, message, info);
}
static LRESULT CALLBACK mouse(int code, WPARAM message, LPARAM info) {
  const auto* input = reinterpret_cast<const MSLLHOOKSTRUCT*>(info);
  if (code == HC_ACTION && input && GetForegroundWindow() == target) {
    const HWND hovered = WindowFromPoint(input->pt);
    if (idleMouseAccepted(code, message, input->flags, true, hovered && GetAncestor(hovered, GA_ROOT) == target)) notifyActivity();
  }
  return CallNextHookEx(mouseHook, code, message, info);
}
static bool writeLine(const char* value, DWORD length) {
  DWORD written = 0; return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), value, length, &written, nullptr) && written == length;
}
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  char* end = nullptr; const auto raw = _strtoui64(argv[1], &end, 10);
  if (!raw || !end || *end) return 2;
  target = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw));
  if (!IsWindow(target)) return 2;
  mainThread = GetCurrentThreadId();
  MSG message; PeekMessage(&message, nullptr, 0, 0, PM_NOREMOVE);
  keyHook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard, GetModuleHandleW(nullptr), 0);
  mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouse, GetModuleHandleW(nullptr), 0);
  if (!keyHook || !mouseHook) { if (keyHook) UnhookWindowsHookEx(keyHook); if (mouseHook) UnhookWindowsHookEx(mouseHook); return 3; }
  const UINT_PTR timerId = SetTimer(nullptr, 0, 1000, nullptr);
  if (!timerId) { UnhookWindowsHookEx(keyHook); UnhookWindowsHookEx(mouseHook); return 4; }
  if (!writeLine("READY\n", 6)) { KillTimer(nullptr, timerId); UnhookWindowsHookEx(keyHook); UnhookWindowsHookEx(mouseHook); return 5; }
  std::thread writer([] {
    while (alive) {
      std::unique_lock<std::mutex> lock(guard);
      // Timed wait bounds shutdown even if a notification races the wait.
      wake.wait_for(lock, std::chrono::milliseconds(250), [] { return !alive || pendingActivity || pendingHeartbeat; });
      lock.unlock(); if (!alive) break;
      const bool activity = pendingActivity.exchange(false), heartbeat = pendingHeartbeat.exchange(false);
      if ((activity && !writeLine("ACTIVITY\n", 9)) || (heartbeat && !writeLine("ALIVE\n", 6))) {
        alive = false; PostThreadMessage(mainThread, WM_QUIT, 0, 0);
      }
    }
  });
  std::thread reader([] {
    char buf[16]; DWORD count;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), buf, sizeof(buf), &count, nullptr) && count) {}
    alive = false; wake.notify_one(); PostThreadMessage(mainThread, WM_QUIT, 0, 0);
  });
  reader.detach();
  while (alive && GetMessage(&message, nullptr, 0, 0) > 0) {
    if (message.message == WM_TIMER && message.wParam == timerId) {
      if (!IsWindow(target)) break;
      pendingHeartbeat = true; wake.notify_one();
    } else { TranslateMessage(&message); DispatchMessage(&message); }
  }
  KillTimer(nullptr, timerId); UnhookWindowsHookEx(keyHook); UnhookWindowsHookEx(mouseHook);
  alive = false; wake.notify_one(); writer.join(); return 0;
}
