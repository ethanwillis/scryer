// Only diagnostics created in the capture controller may cross the stdout
// protocol or disable a broker. Never trust a .code/.message from app playback.
const trusted = new WeakSet();

export function captureError(code, message, line) {
  const error = Object.assign(new Error(message), { code, line });
  trusted.add(error);
  return error;
}

export function captureCode(error) {
  return trusted.has(error) ? error.code : undefined;
}
