// NSIS Unicode plug-in: invoke the local SEA setup over an anonymous stdin pipe.
// No user input is placed in argv, environment, a file, or the plug-in result.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>
#include <vector>
#include <algorithm>
#include <cwchar>

struct StackEntry { StackEntry* next; wchar_t text[1]; };
static int capacity;
static StackEntry** stack;
static std::wstring pop() {
  if (!stack || !*stack) return {};
  auto* item = *stack; *stack = item->next;
  std::wstring result(item->text);
  SecureZeroMemory(item->text, capacity * sizeof(wchar_t));
  GlobalFree(item);
  return result;
}
static void push(const wchar_t* text) {
  auto* item = static_cast<StackEntry*>(GlobalAlloc(GPTR, sizeof(StackEntry) + capacity * sizeof(wchar_t)));
  if (!item) return;
  wcsncpy_s(item->text, capacity, text, _TRUNCATE);
  item->next = *stack; *stack = item;
}
static void clear(std::wstring& value) {
  if (!value.empty()) SecureZeroMemory(&value[0], value.size() * sizeof(wchar_t));
  value.clear();
}
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { close(); }
  void close() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); value = nullptr; }
};

extern "C" __declspec(dllexport) void __cdecl Run(HWND, int string_size, wchar_t*, StackEntry** stacktop, void*) {
  capacity = string_size; stack = stacktop;
  // Stack order: operation, path, password. Empty password is valid for status.
  std::wstring operation = pop(), exe = pop(), password = pop();
  const wchar_t* result = L"error";
  if ((operation != L"--initial-setup-status" && operation != L"--initial-setup-raw") || exe.empty()) {
    clear(password); push(result); return;
  }
  SECURITY_ATTRIBUTES sa = { sizeof(sa), nullptr, TRUE };
  Handle input, writer, output;
  HANDLE in = nullptr, out = nullptr;
  if (!CreatePipe(&in, &out, &sa, 8192)) { clear(password); push(result); return; }
  input.value = in; writer.value = out;
  if (!SetHandleInformation(writer.value, HANDLE_FLAG_INHERIT, 0)) { clear(password); push(result); return; }
  output.value = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (output.value == INVALID_HANDLE_VALUE) { clear(password); push(result); return; }
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
  std::vector<unsigned char> attributes(bytes);
  auto* list = reinterpret_cast<PPROC_THREAD_ATTRIBUTE_LIST>(attributes.data());
  if (!InitializeProcThreadAttributeList(list, 1, 0, &bytes)) { clear(password); push(result); return; }
  HANDLE handles[] = { input.value, output.value };
  if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(list); clear(password); push(result); return;
  }
  STARTUPINFOEXW start = {}; start.StartupInfo.cb = sizeof(start);
  start.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  start.StartupInfo.hStdInput = input.value; start.StartupInfo.hStdOutput = output.value; start.StartupInfo.hStdError = output.value;
  start.lpAttributeList = list;
  PROCESS_INFORMATION pi = {};
  std::wstring command = L"\"" + exe + L"\" " + operation;
  bool started = CreateProcessW(exe.c_str(), &command[0], nullptr, nullptr, TRUE,
    CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr, &start.StartupInfo, &pi) != FALSE;
  DeleteProcThreadAttributeList(list);
  input.close(); output.close();
  if (!started) { clear(password); push(result); return; }
  Handle process, thread; process.value = pi.hProcess; thread.value = pi.hThread;
  bool sent = true;
  if (operation == L"--initial-setup-raw") {
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, password.data(), static_cast<int>(password.size()), nullptr, 0, nullptr, nullptr);
    if (n <= 0 || n > 4096) sent = false;
    else {
      std::vector<char> utf8(n);
      if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, password.data(), static_cast<int>(password.size()), utf8.data(), n, nullptr, nullptr) != n) sent = false;
      else { DWORD written = 0; sent = WriteFile(writer.value, utf8.data(), n, &written, nullptr) && written == static_cast<DWORD>(n); }
      SecureZeroMemory(utf8.data(), utf8.size());
    }
  }
  clear(password); writer.close();
  DWORD wait = WaitForSingleObject(process.value, 60000);
  if (wait != WAIT_OBJECT_0) {
    TerminateProcess(process.value, 1); WaitForSingleObject(process.value, 5000);
    result = wait == WAIT_TIMEOUT ? L"timeout" : L"error";
  } else if (sent) {
    DWORD code = 0;
    if (GetExitCodeProcess(process.value, &code)) {
      if (code == 0) result = L"0";
      else if (code == 2) result = L"2";
      else if (code == 3) result = L"3";
    }
  }
  push(result);
}
