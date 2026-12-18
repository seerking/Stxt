import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { readTextFileWithEncoding, writeTextFile } from "../ipc/files";
import { sftpApi } from "../ipc/sftp";
import { loadAppStore, saveDraft } from "../ipc/storage";
import { getCliFiles } from "../ipc/system";
import { installUpdate } from "../ipc/updater";
import { AppError, isAppError, normalizeError } from "../ipc/errors";
import { formatError } from "../toast";

describe("typed ipc argument mapping", () => {
  beforeEach(() => invokeMock.mockClear());

  it("maps file commands with camelCase args", async () => {
    await readTextFileWithEncoding("C:\\a.txt", "GBK");
    expect(invokeMock).toHaveBeenLastCalledWith("read_text_file_with_encoding", {
      path: "C:\\a.txt",
      encoding: "GBK",
    });
    await writeTextFile("C:\\a.txt", "hi", "UTF-8", "CRLF");
    expect(invokeMock).toHaveBeenLastCalledWith("write_text_file", {
      path: "C:\\a.txt",
      content: "hi",
      encoding: "UTF-8",
      eol: "CRLF",
    });
  });

  it("keeps Option args as explicit null for sftp read/write", async () => {
    await sftpApi.readTextFile("s1", "/tmp/a.txt");
    expect(invokeMock).toHaveBeenLastCalledWith("sftp_read_text_file", {
      sessionId: "s1",
      path: "/tmp/a.txt",
      encoding: null,
    });
    await sftpApi.writeTextFile("s1", "/tmp/a.txt", "hi", "UTF-8");
    expect(invokeMock).toHaveBeenLastCalledWith("sftp_write_text_file", {
      sessionId: "s1",
      path: "/tmp/a.txt",
      content: "hi",
      encoding: "UTF-8",
      eol: null,
    });
  });

  it("maps storage/system/updater commands", async () => {
    await loadAppStore();
    expect(invokeMock).toHaveBeenLastCalledWith("load_app_store");
    const draft = {
      id: "d1",
      path: null,
      title: "t",
      content: "c",
      encoding: "UTF-8",
      eol: "LF",
      file_type: "text",
      updated_at_ms: 1,
    };
    await saveDraft(draft);
    expect(invokeMock).toHaveBeenLastCalledWith("save_draft", { draft });
    await getCliFiles();
    expect(invokeMock).toHaveBeenLastCalledWith("get_cli_files");
    await installUpdate("https://example.com/a.exe", 0, "auto");
    expect(invokeMock).toHaveBeenLastCalledWith("install_update", {
      downloadUrl: "https://example.com/a.exe",
      expectedSize: 0,
      routeMode: "auto",
    });
  });
  it("unpacks structured AppError from invoke failures", async () => {
    invokeMock.mockRejectedValueOnce({ code: "conflict", message: "目标名称已存在" });
    await expect(saveDraft({
      id: "d1", path: null, title: "t", content: "c",
      encoding: "UTF-8", eol: "LF", file_type: "text", updated_at_ms: 1,
    })).rejects.toMatchObject({ code: "conflict", message: "目标名称已存在" });
    invokeMock.mockRejectedValueOnce("旧字符串错误");
    const err = await getCliFiles().catch((e: unknown) => e);
    expect(isAppError(err)).toBe(true);
    expect((err as AppError).code).toBe("internal");
    expect(formatError(err)).toBe("旧字符串错误");
  });

  it("normalizeError keeps message and defaults code", () => {
    expect(normalizeError({ code: "sftp_auth", message: "认证失败" }).code).toBe("sftp_auth");
    expect(normalizeError(new Error("boom")).message).toBe("boom");
    expect(formatError(new AppError("io", "读取失败"))).toBe("读取失败");
  });
});
