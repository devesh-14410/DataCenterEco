# EcoVolt Windows Device Installer (preview)

This is a Windows-only preview build. It is not yet a production-certified installer.

## Build

The GitHub Actions workflow **Build EcoVolt Windows Installer** builds EcoVoltAgent.exe on a Windows runner. Download the EcoVolt-Windows-Installer artifact from a successful workflow run.

## Customer setup

1. In the EcoVolt dashboard, create a device credential for the exact Node ID.
2. Download and run EcoVoltAgent.exe on the Windows device. Windows may show its normal publisher/reputation warning because this preview executable is not code-signed. Do not disable Defender or bypass security controls.
3. Enter the exact Node ID and one-time token from the dashboard, then choose **Connect device**.
4. The installer copies itself to %LOCALAPPDATA%\EcoVolt\EcoVoltAgent.exe, protects the token with Windows DPAPI for the current Windows user, and registers a Task Scheduler task that starts at that user's sign-in. It also requests an immediate task start.
5. Confirm that telemetry reaches the EcoVolt dashboard. The dashboard may show OFFLINE after the agent is stopped or the device is signed out.

The agent runs only after the configured Windows user signs in; it is not a Windows service and does not run before sign-in. It monitors only and does not control hardware.

## Disconnect and cleanup

Use **Disconnect** in the setup window to remove the scheduled task and encrypted local token from that Windows user profile. To block the credential at the server, sign in to the EcoVolt dashboard, open **API & Script Hub**, enter the same Node ID, and choose **Revoke Device Token**. Revocation is account-scoped and prevents further authenticated telemetry from that token. It does not remotely remove the local scheduled task; use Disconnect on the device as well. To remove the remaining executable and logs, close the setup window and delete %LOCALAPPDATA%\\EcoVolt.

## Security and limitations

- The device token is encrypted with Windows DPAPI (CurrentUser) and is not written as plaintext to disk or passed on a command line.
- DPAPI data is tied to the Windows user profile that installed it. The scheduled task must run as that same user.
- A token is shown only once by the dashboard credential flow. Keep it private; never paste it into support chats or commit it to Git.
- Preview builds are not code-signed. A production release should be signed and tested on clean Windows 10/11 machines before customer distribution.
- The agent always sends its bearer token to the fixed HTTPS EcoVolt telemetry endpoint; an environment variable cannot redirect the credential to another host.
- Device credentials can be revoked from the authenticated dashboard. Revocation is enforced by the telemetry API through the credential's `revoked_at` state.
- GPU temperature, full GPU utilization, VRAM percentage, and GPU power remain null unless a supported sensor integration is implemented. The agent must not invent readings.
- Network outages are retried on the next telemetry interval. HTTP 400/401/403 errors are recorded in %LOCALAPPDATA%\EcoVolt\agent.log.
