import { describe, expect, it } from "vitest";
import {
  clampSftpConcurrency,
  filterAndSortEntries,
  formatOctalMode,
  formatSpeed,
  isLikelyBinaryFile,
  isRemoteVirtualPath,
  joinLocalPath,
  joinRemotePath,
  makeRemoteVirtualPath,
  modeToRwxString,
  normalizeRemotePath,
  parentRemotePath,
  parseOctalMode,
} from "../sftpTypes";

describe("sftpTypes path & virtual URI helpers", () => {
  it("normalizes, joins, and resolves parent POSIX remote paths", () => {
    expect(normalizeRemotePath("")).toBe("/");
    expect(normalizeRemotePath("/")).toBe("/");
    expect(normalizeRemotePath("/var/www//html/")).toBe("/var/www/html");
    expect(normalizeRemotePath("/var/www/../log/./nginx")).toBe("/var/log/nginx");
    expect(normalizeRemotePath("\\etc\\nginx\\")).toBe("/etc/nginx");

    expect(joinRemotePath("/", "etc")).toBe("/etc");
    expect(joinRemotePath("/etc/nginx", "nginx.conf")).toBe("/etc/nginx/nginx.conf");
    expect(parentRemotePath("/")).toBeNull();
    expect(parentRemotePath("/etc")).toBe("/");
    expect(parentRemotePath("/etc/nginx/nginx.conf")).toBe("/etc/nginx");
  });

  it("joins Windows and Unix local paths cleanly", () => {
    expect(joinLocalPath("C:\\Users\\demo\\", "notes.md")).toBe("C:\\Users\\demo\\notes.md");
    expect(joinLocalPath("/home/user", "test.txt")).toBe("/home/user/test.txt");
  });

  it("creates and detects remote virtual paths", () => {
    const vp = makeRemoteVirtualPath("Prod", "/etc/nginx/nginx.conf");
    expect(vp).toBe("sftp://Prod/etc/nginx/nginx.conf");
    expect(isRemoteVirtualPath(vp)).toBe(true);
    expect(isRemoteVirtualPath("C:\\notes.md")).toBe(false);
    expect(isRemoteVirtualPath(null)).toBe(false);
  });
});

describe("sftpTypes chmod, concurrency, speed & binary detection", () => {
  it("converts octal permissions and rwx strings accurately", () => {
    expect(parseOctalMode("755")).toBe(0o755);
    expect(parseOctalMode("0644")).toBe(0o644);
    expect(parseOctalMode("999")).toBeNull();
    expect(parseOctalMode("abc")).toBeNull();

    expect(formatOctalMode(0o100644)).toBe("644");
    expect(formatOctalMode(0o40755)).toBe("755");
    expect(modeToRwxString(0o755)).toBe("rwxr-xr-x");
    expect(modeToRwxString(0o644)).toBe("rw-r--r--");
    expect(modeToRwxString(0o600)).toBe("rw-------");
  });

  it("clamps concurrency and formats transfer speeds", () => {
    expect(clampSftpConcurrency(0)).toBe(1);
    expect(clampSftpConcurrency(3)).toBe(3);
    expect(clampSftpConcurrency(20)).toBe(8);
    expect(clampSftpConcurrency(Number.NaN)).toBe(3);

    expect(formatSpeed(0)).toBe("0 B/s");
    expect(formatSpeed(500)).toBe("500 B/s");
    expect(formatSpeed(2048)).toBe("2.0 KB/s");
    expect(formatSpeed(2.5 * 1024 * 1024)).toBe("2.50 MB/s");
  });

  it("detects binary vs editable text/code files", () => {
    expect(isLikelyBinaryFile("backup.tar.gz")).toBe(true);
    expect(isLikelyBinaryFile("setup.exe")).toBe(true);
    expect(isLikelyBinaryFile("manual.pdf")).toBe(true);
    expect(isLikelyBinaryFile("nginx.conf")).toBe(false);
    expect(isLikelyBinaryFile("README.md")).toBe(false);
    expect(isLikelyBinaryFile("Dockerfile")).toBe(false);
  });

  it("filters and sorts entries keeping directories first", () => {
    const entries = [
      { name: "z.txt", is_dir: false, size_bytes: 100, mtime_ms: 200 },
      { name: "b_dir", is_dir: true, size_bytes: 0, mtime_ms: 100 },
      { name: "a.txt", is_dir: false, size_bytes: 500, mtime_ms: 300 },
      { name: "a_dir", is_dir: true, size_bytes: 0, mtime_ms: 400 },
    ];
    const byName = filterAndSortEntries(entries, "", "name", "asc");
    expect(byName.map((e) => e.name)).toEqual(["a_dir", "b_dir", "a.txt", "z.txt"]);

    const bySizeDesc = filterAndSortEntries(entries, "", "size", "desc");
    expect(bySizeDesc.map((e) => e.name)).toEqual(["b_dir", "a_dir", "a.txt", "z.txt"]);

    const filtered = filterAndSortEntries(entries, "DIR", "name", "asc");
    expect(filtered.map((e) => e.name)).toEqual(["a_dir", "b_dir"]);
  });
});
