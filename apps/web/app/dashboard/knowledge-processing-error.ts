/** Keep stored failure details for diagnostics. Show recovery steps in the workbench. */
export function processingErrorText(message: string, zh = true) {
  if (/OpenViking is disabled; knowledge cannot be marked ready|OpenViking embedding credentials are not configured/.test(message)) {
    return zh
      ? "知识检索服务尚未配置完成，请联系管理员，待服务可用后重试。"
      : "Knowledge search is not configured. Contact your administrator and retry when the service is available.";
  }
  if (message.includes("Client network socket disconnected before secure TLS connection was established")) {
    return zh ? "处理文件时网络连接中断，请重试。" : "The connection was interrupted while processing the file. Please retry.";
  }
  return message;
}
