// Experimental Windows CI fixture, not shipped or enabled. Protect/unprotect
// opaque bytes with current-user DPAPI; secrets are carried only through pipes.
#include <windows.h>
#include <wincrypt.h>
#include <cstring>
#include <vector>

static constexpr DWORD maxInput = 65536;
static bool writeAll(HANDLE handle, const BYTE* data, DWORD size) {
  while (size) {
    DWORD written = 0;
    if (!WriteFile(handle, data, size, &written, nullptr) || !written) return false;
    data += written; size -= written;
  }
  return true;
}
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  const bool protect = std::strcmp(argv[1], "protect") == 0;
  if (!protect && std::strcmp(argv[1], "unprotect") != 0) return 2;
  const HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
  std::vector<BYTE> bytes; bytes.reserve(maxInput + 1);
  BYTE block[4096]; DWORD count = 0;
  for (;;) {
    if (!ReadFile(input, block, sizeof(block), &count, nullptr)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) { SecureZeroMemory(bytes.data(), bytes.size()); SecureZeroMemory(block, sizeof(block)); return 3; }
      break;
    }
    if (!count) break;
    if (bytes.size() + count > maxInput) { SecureZeroMemory(bytes.data(), bytes.size()); SecureZeroMemory(block, sizeof(block)); return 3; }
    bytes.insert(bytes.end(), block, block + count);
  }
  SecureZeroMemory(block, sizeof(block));
  if (bytes.empty()) return 3;
  DATA_BLOB source{static_cast<DWORD>(bytes.size()), bytes.data()}, result{};
  // Public, fixed domain separator, not a secret and not a substitute for DPAPI.
  BYTE entropyBytes[] = "RDP Manager remembered session v1";
  DATA_BLOB entropy{static_cast<DWORD>(sizeof(entropyBytes) - 1), entropyBytes};
  const BOOL ok = protect
    ? CryptProtectData(&source, L"RDP Manager session", &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &result)
    : CryptUnprotectData(&source, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &result);
  SecureZeroMemory(bytes.data(), bytes.size());
  if (!ok) return 4;
  const bool written = result.cbData > 0 && result.cbData <= maxInput && writeAll(output, result.pbData, result.cbData);
  SecureZeroMemory(result.pbData, result.cbData); LocalFree(result.pbData);
  return written ? 0 : 5;
}
