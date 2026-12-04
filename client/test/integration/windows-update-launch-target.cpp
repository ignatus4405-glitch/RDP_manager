#define WIN32_LEAN_AND_MEAN
#include <windows.h>
int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {
  wchar_t file[32768];
  DWORD length = GetEnvironmentVariableW(L"RDP_UPDATE_TEST_MARKER", file, 32768);
  if (!length || length >= 32768) return 1;
  HANDLE h = CreateFileW(file, GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return 2;
  CloseHandle(h);
  return 0;
}
