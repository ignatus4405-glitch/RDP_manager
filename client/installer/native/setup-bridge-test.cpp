// Exercise the NSIS plug-in ABI with the actual Windows SEA server.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cwchar>
#include <string>

struct StackEntry { StackEntry* next; wchar_t text[1]; };
using EntryPoint = void (__cdecl *)(HWND, int, wchar_t*, StackEntry**, void*);
static constexpr int size = 1024;
static void push(StackEntry** stack, const wchar_t* text) {
  auto* entry = static_cast<StackEntry*>(GlobalAlloc(GPTR, sizeof(StackEntry) + size * sizeof(wchar_t)));
  if (!entry) ExitProcess(99);
  wcsncpy_s(entry->text, size, text, _TRUNCATE);
  entry->next = *stack; *stack = entry;
}
static bool invoke(EntryPoint run, const wchar_t* exe, const wchar_t* op, const wchar_t* pass, const wchar_t* expected) {
  StackEntry* stack = nullptr;
  push(&stack, pass); push(&stack, exe); push(&stack, op);
  run(nullptr, size, nullptr, &stack, nullptr);
  bool ok = stack && wcscmp(stack->text, expected) == 0 && stack->next == nullptr;
  if (!ok) fwprintf(stderr, L"Unexpected bridge result: %ls for %ls (expected %ls)\n", stack ? stack->text : L"<empty>", op, expected);
  while (stack) { auto* old = stack; stack = stack->next; GlobalFree(old); }
  return ok;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && wcscmp(argv[1], L"--initial-setup-status") == 0) { Sleep(90000); return 0; }
  if (argc != 4) return 90;
  if (!SetEnvironmentVariableW(L"RDP_MANAGER_DATA", argv[3])) return 91;
  SetEnvironmentVariableW(L"RDP_MANAGER_ADMIN_PASSWORD", nullptr);
  HMODULE lib = LoadLibraryW(argv[1]);
  if (!lib) return 92;
  auto run = reinterpret_cast<EntryPoint>(GetProcAddress(lib, "Run"));
  if (!run) return 93;
  bool ok = invoke(run, argv[2], L"--initial-setup-status", L"", L"2") &&
    invoke(run, argv[2], L"--initial-setup-raw", L"admin123", L"3") &&
    invoke(run, argv[2], L"--initial-setup-raw", L"Пароль для мастера 123!", L"0") &&
    invoke(run, argv[2], L"--initial-setup-status", L"", L"0") &&
    invoke(run, argv[2], L"--initial-setup-raw", L"Другой надёжный пароль 456!", L"0") &&
    invoke(run, L"C:\\nonexistent\\server.exe", L"--initial-setup-status", L"", L"error");
  wchar_t self[MAX_PATH] = {};
  if (ok && GetModuleFileNameW(nullptr, self, MAX_PATH)) {
    ULONGLONG start = GetTickCount64();
    ok = invoke(run, self, L"--initial-setup-status", L"", L"timeout");
    ULONGLONG elapsed = GetTickCount64() - start;
    ok = ok && elapsed >= 59000 && elapsed < 75000;
  } else ok = false;
  FreeLibrary(lib);
  return ok ? 0 : 1;
}
