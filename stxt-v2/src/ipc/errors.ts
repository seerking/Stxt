// 结构化错误解包：Rust command 统一返回 AppError { code, message }，
// Tauri invoke 失败时该对象原样传到前端。此处统一包装 invoke，
// 把失败解包为类型化 AppError，调用点可按 code 分支而非匹配文案。
import { invoke as tauriInvoke } from "@tauri-apps/api/core";

export type AppErrorCode =
  | "host_key"
  | "sftp_auth"
  | "update_verify"
  | "conflict"
  | "not_found"
  | "permission"
  | "encoding"
  | "too_large"
  | "network"
  | "vault"
  | "update"
  | "invalid_input"
  | "io"
  | "internal";

export class AppError extends Error {
  readonly code: AppErrorCode | (string & {});

  constructor(code: string, message: string) {
    super(message);
    this.name = "AppError";
    this.code = code;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/** 把 invoke 抛出的任意值归一化为 AppError；message 保持后端文案不变。 */
export function normalizeError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    "message" in err &&
    typeof (err as { code: unknown }).code === "string" &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    const e = err as { code: string; message: string };
    return new AppError(e.code, e.message);
  }
  if (typeof err === "string") return new AppError("internal", err);
  if (err instanceof Error) return new AppError("internal", err.message);
  try {
    return new AppError("internal", JSON.stringify(err));
  } catch {
    return new AppError("internal", String(err));
  }
}

/** ipc 层统一 invoke：失败时抛出 AppError（替代字符串错误）。 */
export async function invoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  try {
    return args === undefined
      ? await tauriInvoke<T>(cmd)
      : await tauriInvoke<T>(cmd, args);
  } catch (err) {
    throw normalizeError(err);
  }
}
