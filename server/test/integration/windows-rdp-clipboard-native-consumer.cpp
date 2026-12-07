// Disposable Windows CI only: consume the application's native OLE clipboard
// provider in another process and write the first virtual file to disk.
#include <windows.h>
#include <shlobj.h>
#include <fstream>
#include <iostream>
int wmain(int argc, wchar_t** argv) {
    if (argc != 2 || FAILED(OleInitialize(nullptr))) return 2;
    IDataObject* clipboard = nullptr;
    HRESULT hr = OleGetClipboard(&clipboard);
    if (FAILED(hr) || !clipboard) { std::cerr << "OleGetClipboard failed: " << std::hex << hr; OleUninitialize(); return 3; }
    FORMATETC format{static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_FILECONTENTS)), nullptr, DVASPECT_CONTENT, 0, TYMED_ISTREAM};
    STGMEDIUM medium{};
    hr = clipboard->GetData(&format, &medium);
    if (FAILED(hr)) { std::cerr << "GetData failed: " << std::hex << hr; clipboard->Release(); OleUninitialize(); return 4; }
    int result = 0;
    if (medium.tymed != TYMED_ISTREAM || !medium.pstm) result = 5;
    else {
        std::ofstream output(argv[1], std::ios::binary | std::ios::trunc);
        char buffer[65536]; unsigned long long total = 0;
        if (!output) result = 6;
        while (!result) {
            ULONG received = 0;
            hr = medium.pstm->Read(buffer, sizeof(buffer), &received);
            if (FAILED(hr) || received > sizeof(buffer) || total + received > 32ULL * 1024 * 1024) { result = 7; break; }
            if (!received) break;
            output.write(buffer, received);
            if (!output) { result = 8; break; }
            total += received;
        }
    }
    ReleaseStgMedium(&medium); clipboard->Release(); OleUninitialize();
    return result;
}
