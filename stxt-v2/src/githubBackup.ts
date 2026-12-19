const GIST_FILENAME = "stxt-vault-backup.json";
const GIST_DESCRIPTION = "Stxt Encrypted Site Vault Backup (Argon2id + AES-256-GCM)";
const TOKEN_STORAGE_KEY = "stxt.github.token";
const USER_STORAGE_KEY = "stxt.github.user";

export interface GitHubUserProfile {
  login: string;
  name?: string | null;
  avatar_url?: string;
}

export interface GitHubDeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export function getSavedGitHubToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getSavedGitHubUser(): GitHubUserProfile | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as GitHubUserProfile) : null;
  } catch {
    return null;
  }
}

export function saveGitHubUser(user: GitHubUserProfile | null): void {
  try {
    if (user) {
      localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function saveGitHubToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export async function fetchGitHubUser(token: string): Promise<GitHubUserProfile> {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) {
    throw new Error(`验证 GitHub 账号失败 (${res.status})`);
  }
  const data = (await res.json()) as GitHubUserProfile;
  const profile: GitHubUserProfile = {
    login: data.login,
    name: data.name ?? null,
    avatar_url: data.avatar_url,
  };
  saveGitHubUser(profile);
  return profile;
}

export async function startGitHubDeviceFlow(
  clientId: string,
): Promise<GitHubDeviceCodeResponse> {
  const res = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ client_id: clientId, scope: "gist" }),
  });
  if (!res.ok) {
    throw new Error(`GitHub Device Flow 启动失败 (${res.status})`);
  }
  return (await res.json()) as GitHubDeviceCodeResponse;
}

export async function pollGitHubDeviceToken(
  clientId: string,
  deviceCode: string,
  intervalSec: number,
  signal?: AbortSignal,
): Promise<string> {
  const delayMs = Math.max(5, intervalSec) * 1000;
  while (!signal?.aborted) {
    await new Promise((r) => setTimeout(r, delayMs));
    if (signal?.aborted) throw new Error("已取消 GitHub 登录");
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (data.access_token) {
      saveGitHubToken(data.access_token);
      return data.access_token;
    }
    if (data.error === "authorization_pending" || data.error === "slow_down") {
      continue;
    }
    throw new Error(data.error_description || data.error || "GitHub 授权失败");
  }
  throw new Error("已取消 GitHub 登录");
}

async function findBackupGistId(token: string): Promise<string | null> {
  const res = await fetch("https://api.github.com/gists?per_page=50", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) {
    throw new Error(`获取 Gist 列表失败 (${res.status})`);
  }
  const gists = (await res.json()) as Array<{
    id: string;
    files?: Record<string, unknown>;
  }>;
  const found = gists.find((g) => g.files && GIST_FILENAME in g.files);
  return found ? found.id : null;
}

export async function backupVaultToGist(
  token: string,
  encryptedVaultJson: string,
): Promise<{ gistId: string; updatedAt: string }> {
  const existingId = await findBackupGistId(token);
  const url = existingId
    ? `https://api.github.com/gists/${existingId}`
    : "https://api.github.com/gists";
  const method = existingId ? "PATCH" : "POST";
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      description: GIST_DESCRIPTION,
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: encryptedVaultJson,
        },
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`备份到 GitHub Gist 失败 (${res.status})`);
  }
  const data = (await res.json()) as { id: string; updated_at: string };
  return { gistId: data.id, updatedAt: data.updated_at };
}

export async function restoreVaultFromGist(token: string): Promise<string> {
  const gistId = await findBackupGistId(token);
  if (!gistId) {
    throw new Error("未在当前 GitHub 账号下找到 Stxt 加密备份 Gist");
  }
  const res = await fetch(`https://api.github.com/gists/${gistId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) {
    throw new Error(`拉取 GitHub Gist 备份失败 (${res.status})`);
  }
  const data = (await res.json()) as {
    files?: Record<string, { content?: string }>;
  };
  const content = data.files?.[GIST_FILENAME]?.content;
  if (!content) {
    throw new Error("备份 Gist 中缺少加密数据文件");
  }
  return content;
}
