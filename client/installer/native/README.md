# NSIS setup bridge (work in progress)

This Unicode x86 NSIS plug-in starts the installed SEA process with a private anonymous stdin pipe. It passes only the operation and executable path in the command line; the password is sent as UTF-8 on stdin. Output is discarded, handle inheritance is restricted to the child's standard handles, and waiting for child exit is bounded. It is not integrated into the installer yet: Windows compilation, NSIS ABI, timeout, Unicode, failure cases and full interactive installation must be tested before use.
