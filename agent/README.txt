AV Audit Windows Agent
=======================

1. In AV Audit, go to Computers -> Add Computer (or Edit) and generate a 4-digit Pairing Code.
2. Extract this zip folder on the Windows 11 PC.
3. Double-click AVAuditAgent.exe, confirm the Server URL (pre-filled from server.txt), enter the 4-digit Pairing Code, and click "Pair & Install".

What it does:
- Native Windows Service + lightweight desktop helper (no PowerShell or scripts).
- Starts automatically before Windows login so Sign-In screen PCs stay controllable.
- Reports Locked and Not Logged In states cleanly (never sends black screenshots).
- Sends 5-second low-res screen previews only when someone is viewing Computers.
- Shows a cancelable 1-minute countdown popup in the bottom-right corner on graceful shutdown.

To uninstall: right-click the AV Audit icon in the system tray -> Uninstall Agent (or run AVAuditAgent.exe --uninstall).
