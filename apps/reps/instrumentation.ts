export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  // Load the payment adapter only in Node. The Edge bundle has no Node APIs.
  const { preflightWeChatPayRuntime } = await import("@delegate/web-data");
  const preflight = preflightWeChatPayRuntime();
  if (!preflight.ready) {
    const errorCode =
      preflight.errorCode
      ?? "wechat_pay_configuration_invalid";
    console.error(
      "reps startup preflight failed:",
      errorCode,
    );
    throw new Error(errorCode);
  }
}
