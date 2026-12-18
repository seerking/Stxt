// 应用信息 / 外部链接 / Windows 集成 command 的类型化封装（lib.rs、win_integration.rs）。
import { invoke } from "./errors";

export function getAppVersion(): Promise<string> {
  return invoke<string>("get_app_version");
}

export function getCliFiles(): Promise<string[]> {
  return invoke<string[]>("get_cli_files");
}

export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
}

export function installWindowsIntegration(): Promise<string> {
  return invoke<string>("install_windows_integration");
}

export function uninstallWindowsIntegration(): Promise<string> {
  return invoke<string>("uninstall_windows_integration");
}

/** 诊断文本（版本/平台/日志尾部），供设置页复制。 */
export function exportDiagnostics(): Promise<string> {
  return invoke<string>("export_diagnostics");
}
