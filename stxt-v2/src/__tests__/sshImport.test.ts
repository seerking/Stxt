import { describe, expect, it } from "vitest";
import {
  describeAuthMethod,
  hostDedupKey,
  parseSshImportText,
} from "../sshImport";

describe("sshImport parser", () => {
  it("parses JSON array with password and private_key_b64", () => {
    const sampleKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEY\n-----END OPENSSH PRIVATE KEY-----";
    const keyB64 = Buffer.from(sampleKey, "utf8").toString("base64");
    const raw = JSON.stringify([
      {
        name: "LAN-1",
        group: "内网",
        ip: "192.168.1.10",
        port: 2222,
        user: "admin",
        password: "secret",
      },
      {
        name: "Node-2",
        host: "100.64.0.2",
        username: "ubuntu",
        private_key_b64: keyB64,
        passphrase: "pp",
      },
    ]);

    const res = parseSshImportText(raw);
    expect(res.format).toBe("json");
    expect(res.warnings).toHaveLength(0);
    expect(res.hosts).toHaveLength(2);
    expect(res.hosts[0]).toMatchObject({
      name: "LAN-1",
      group: "内网",
      host: "192.168.1.10",
      port: 2222,
      username: "admin",
      password: "secret",
    });
    expect(res.hosts[1].private_key).toBe(sampleKey);
    expect(res.hosts[1].passphrase).toBe("pp");
    expect(describeAuthMethod(res.hosts[0])).toBe("密码");
    expect(describeAuthMethod(res.hosts[1])).toBe("私钥(+口令)");
  });

  it("parses JSON wrapper object { hosts: [...] }", () => {
    const res = parseSshImportText(
      JSON.stringify({
        hosts: [{ host: "10.0.0.1", username: "root", password: "pw" }],
      }),
    );
    expect(res.format).toBe("json");
    expect(res.hosts).toHaveLength(1);
    expect(res.hosts[0].name).toBe("root@10.0.0.1");
    expect(res.hosts[0].port).toBe(22);
  });

  it("parses OpenSSH config and skips wildcard hosts", () => {
    const cfg = `
Host *
  ServerAliveInterval 60

Host router
  HostName 192.168.1.1
  User root
  Port 22

Host nas
  HostName 192.168.1.20
  User admin
  Port 2200
  IdentityFile ~/.ssh/id_ed25519
`;
    const res = parseSshImportText(cfg);
    expect(res.format).toBe("ssh_config");
    expect(res.hosts).toHaveLength(2);
    expect(res.hosts[0]).toMatchObject({
      name: "router",
      host: "192.168.1.1",
      username: "root",
      port: 22,
    });
    expect(res.hosts[1]).toMatchObject({
      name: "nas",
      host: "192.168.1.20",
      username: "admin",
      port: 2200,
      identity_file_hint: "~/.ssh/id_ed25519",
    });
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  it("parses CSV with Chinese headers and quoted passwords", () => {
    const csv = [
      "名称,分组,主机地址,端口,用户名,密码",
      '网关,内网,192.168.1.1,22,root,"p,w""1"',
    ].join("\n");
    const res = parseSshImportText(csv);
    expect(res.format).toBe("csv");
    expect(res.hosts).toHaveLength(1);
    expect(res.hosts[0]).toMatchObject({
      name: "网关",
      group: "内网",
      host: "192.168.1.1",
      port: 22,
      username: "root",
      password: 'p,w"1',
    });
  });

  it("parses simple line format", () => {
    const raw = `
# comment
root@192.168.1.10:2222 mypass
web-01 ubuntu@192.168.1.11
`;
    const res = parseSshImportText(raw);
    expect(res.format).toBe("lines");
    expect(res.hosts).toHaveLength(2);
    expect(res.hosts[0]).toMatchObject({
      name: "root@192.168.1.10",
      host: "192.168.1.10",
      port: 2222,
      username: "root",
      password: "mypass",
    });
    expect(res.hosts[1]).toMatchObject({
      name: "web-01",
      host: "192.168.1.11",
      port: 22,
      username: "ubuntu",
      password: "",
    });
  });

  it("builds normalized deduplication keys", () => {
    expect(hostDedupKey({ username: "Root", host: "192.168.1.10 ", port: 22 })).toBe(
      "root@192.168.1.10:22",
    );
  });
});
