// 兼容入口：SFTP 类型化 IPC 已迁至 ipc/sftp.ts，现有 import 路径保持不变。
export { sftpApi } from "./ipc/sftp";
export type {
  RemoteFileReadResult,
  RemoteFileWriteMeta,
  RemoteImageMediaResult,
} from "./ipc/sftp";
