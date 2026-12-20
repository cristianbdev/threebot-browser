// Both the T3 RPC boundary and the browser can receive an empty or malformed success
// response. Only T3's explicit already-signed-in response can skip the approval page.
const invalid = () => Object.assign(new Error("No sign-in confirmation from T3 Code."), { status: 502 });

export function readSignInComplete(value: unknown) {
  const at = (value as { signedInAt?: unknown } | null)?.signedInAt;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw invalid();
  return { signedInAt: at };
}

export function readSignInStart(value: unknown) {
  const url = (value as { authorizationUrl?: unknown } | null)?.authorizationUrl;
  if (url === null) return { authorizationUrl: null, ...readSignInComplete(value) };
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || !URL.canParse(url)) throw invalid();
  return { authorizationUrl: url, signedInAt: null };
}
