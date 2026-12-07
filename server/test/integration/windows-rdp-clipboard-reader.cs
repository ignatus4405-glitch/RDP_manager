// Disposable Windows CI only. Consume the Windows virtual-file clipboard via
// the same OLE IDataObject/FileContents IStream contract used by shell targets.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class RdpClipboardTestReader {
    [DllImport("ole32.dll")] private static extern int OleInitialize(IntPtr reserved);
    [DllImport("ole32.dll")] private static extern void OleUninitialize();
    [DllImport("ole32.dll")] private static extern int OleGetClipboard(out IDataObject data);
    [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref STGMEDIUM medium);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern ushort RegisterClipboardFormat(string name);

    public static void CopyFirstFile(string destination) {
        Marshal.ThrowExceptionForHR(OleInitialize(IntPtr.Zero));
        try { CopyFirstFileInitialized(destination); } finally { OleUninitialize(); }
    }
    private static void CopyFirstFileInitialized(string destination) {
        IDataObject data;
        Marshal.ThrowExceptionForHR(OleGetClipboard(out data));
        var format = new FORMATETC {
            cfFormat = unchecked((short)RegisterClipboardFormat("FileContents")),
            dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = 0, ptd = IntPtr.Zero,
            tymed = TYMED.TYMED_ISTREAM
        };
        STGMEDIUM medium = new STGMEDIUM();
        try {
            data.GetData(ref format, out medium);
            if (medium.tymed != TYMED.TYMED_ISTREAM || medium.unionmember == IntPtr.Zero)
                throw new InvalidOperationException("Clipboard did not provide a file stream");
            var stream = (IStream)Marshal.GetObjectForIUnknown(medium.unionmember);
            IntPtr readCount = Marshal.AllocCoTaskMem(sizeof(int));
            try {
                using (var output = new FileStream(destination, FileMode.Create, FileAccess.Write)) {
                    var buffer = new byte[65536];
                    int count;
                    long total = 0;
                    do {
                        Marshal.WriteInt32(readCount, 0);
                        stream.Read(buffer, buffer.Length, readCount);
                        count = Marshal.ReadInt32(readCount);
                        if (count < 0 || count > buffer.Length || total + count > 32 * 1024 * 1024)
                            throw new InvalidOperationException("Unexpected clipboard stream length");
                        output.Write(buffer, 0, count);
                        total += count;
                    } while (count != 0);
                }
            } finally { Marshal.FreeCoTaskMem(readCount); Marshal.ReleaseComObject(stream); }
        } finally {
            if (medium.tymed != TYMED.TYMED_NULL) ReleaseStgMedium(ref medium);
            Marshal.ReleaseComObject(data);
        }
    }
}
